# OSD Replication Subsystem Architecture

This document details the design, data flow, concurrency model, and fault-tolerance mechanisms of the replica synchronization subsystem (`ReplicationManager`) in **RustStor**.

---

## 1. Overview & System Role

In the **RustStor** distributed storage system, each Placement Group (PG) operates as a replica consensus group driven by Raft-like pipelining. When a Client submits a write operation (`WriteOp`), the Primary OSD appends the entry to its local WAL and replicates it to the Secondary OSDs in the acting set before acknowledging completion to the Client (once Quorum $Q = \lfloor \frac{RF}{2} \rfloor + 1$ is reached).

The `ReplicationManager` module owns the entire replication Data Path between the Primary OSD and its Peer OSDs, providing:
- **Zero-Copy & Direct Memory Fast Path**: Bypasses disk re-reads by dispatching entries directly from in-memory buffers into the replication pipeline (`dispatch_inline`, `dispatch_fast_commit`).
- **Pipelined Sliding Window**: Transmits up to $W$ batches concurrently (default $W=64$) without waiting for sequential per-packet ACKs (Stop-and-Wait).
- **Process-Wide In-Flight Memory Budget**: Caps total bytes in flight across the network (`repl_budget`), eliminating out-of-memory (OOM) kills caused by QUIC send buffer buildup.
- **Straggler Mitigation**: Flexible quorum acknowledgment isolates tail latency from the slowest replica (for example, during SSD garbage collection).
- **Stale-Reject & Regression Resiliency**: Intelligent rejection fencing prevents infinite snapshot resync storms and automatically recovers replicas that lose un-fsynced log tails across crashes.

---

## 2. Domain Submodule Decomposition

To comply with engineering maintainability guidelines (< 600 lines/file for optimal testability and clarity), the original monolithic `replication_manager.rs` (2,247 lines) was decomposed into 5 focused domain submodules:

```
sds_project/datanode/src/replication_manager/
├── mod.rs                # Coordinator, Lifecycle, RDMA/QUIC Stream Setup, Re-exports
├── peer_tracker.rs       # PeerState Management, Acting Set Reconciliation, Cached Peers ArcSwap
├── pipeline_sender.rs    # Outbound Pipeline, repl_budget, BudgetReclaim, Inline Drain
├── catchup_receiver.rs   # Inbound ACK/Reject, reject_next_index, Zombie Connection Guard
├── fast_ack.rs           # wait_for_quorum, quorum_spin_us, Straggler Mitigation, mono_ms
└── tests.rs              # Unit test suite ensuring invariants (20 regression tests)
```

### 2.1. `peer_tracker.rs` (Peer State Management & Membership Reconciliation)
- **`PeerState` Struct**:
  - `match_index`: Highest WAL log index durably acknowledged by the peer.
  - `next_index`: Next WAL log index the Primary intends to transmit to the peer.
  - `reported_head` & `reported_head_ms`: Actual WAL head index reported by the peer via `HeartbeatResponse` along with its arrival timestamp (used for timeout-now leadership handover).
  - `needs_backfill`: Flag indicating the peer's object store lags behind the WAL and requires synchronization via the recovery engine.
  - `reconnected`: Flag marking a newly reconnected peer (used to wake the Leader out of Quiet Raft).
  - `inline_tx` & `inline_fast_commit_tx`: Bounded MPSC channels receiving newly appended entries for immediate wire transmission.
- **`cached_peers` Cache (`ArcSwap<Vec<Arc<PeerState>>>`)**:
  - Provides a completely lock-free, zero-allocation snapshot of active peers on the high-frequency write Data Path.
  - On membership transitions (`add_peer`, `remove_peer`), the updated peer list is swapped atomically, eliminating lock contention between writers and the replication manager.
- **`peer_reconcile_plan` Algorithm**:
  - Diffs currently connected peers against the acting set of the latest ClusterMap epoch.
  - Computes the exact sets of peers to disconnect (`remove`) and connect (`add`), eliminating repeated stream teardown loops caused by "OSD not in placement set" errors.

### 2.2. `pipeline_sender.rs` (Outbound Pipeline & Memory Budget Control)
- **Process-Wide Budget (`repl_budget`)**:
  - Counting only batch slots ($W=64$) allows multi-megabyte recovery batches to accumulate tens of gigabytes inside kernel/Quinn socket send buffers, leading to OOM kills.
  - `repl_budget::reserve(bytes)` forces senders to wait whenever total in-flight bytes exceed the configured threshold (`SDS_REP_MAX_INFLIGHT_MB`, default 512MB).
- **RAII Guard `BudgetReclaim`**:
  - If a transport stream drops abruptly (network partition or peer crash), the `inflight_sizes` queue is automatically drained on drop and its reserved bytes are returned to the global budget, preventing permanent budget starvation.
- **`drain_consecutive_inline`**:
  - Drains all contiguous entries queued in the in-memory channel and coalesces them into a single `AppendEntries` packet (up to 64 entries or 4MB), reducing framing and syscall overhead from $N$ calls down to 1.
- **Worker Loop `run_pipeline_sender`**:
  1. Prioritizes dispatching `FastCommitOrder` (2-Phase Fast Commit).
  2. Checks if the peer has fallen behind the truncated WAL (`next_idx < first_idx`) and immediately triggers `InstallSnapshot`.
  3. Enforces sliding-window backpressure.
  4. Dispatches inline entries directly when the peer is caught up (`entry.index == next_idx`).
  5. Falls back to batched WAL reads (catch-up mode) when the peer is lagging.
  6. Detects WAL head gaps (`WAL head gap`) and automatically resets the peer with a snapshot marker.
  7. Sends periodic heartbeats to maintain term authority and liveness.

### 2.3. `catchup_receiver.rs` (Response Handling & Synchronization Recovery)
- **Zombie-Connection Guard (Incident 015)**:
  - When a peer restarts, stale entries in the connection pool can turn into silent "black holes" that swallow packets without surfacing a socket error.
  - `run_catchup_receiver` enforces a 15s timeout (`SDS_REPL_ACK_TIMEOUT_S`) whenever messages are in flight. If no ACK arrives before the deadline, the connection is forcibly closed to trigger a clean reconnect.
- **Conflict Fence `reject_next_index` (Incident 030 §11b & Stale-Reject Fence)**:
  - Pipelined reject storms: When a burst of 64 in-flight batches is rejected simultaneously, later responses can carry stale `conflict >= prev_next` indices.
  - Invariant: A rejection may only DECREASE `next_index`. Any stale rejection with `conflict >= prev_next` is ignored, preventing $1 \leftrightarrow N$ index oscillation that triggers infinite snapshot resync storms.
- **Log Regression Handling `regressed_match`**:
  - If a peer restarts and reports `last_log_index < match_index` (having lost an un-fsynced log tail during a crash), the Leader automatically lowers `match_index` to the peer's actual index to avoid an infinite Term/Log Mismatch loop.

### 2.4. `fast_ack.rs` (Ultra-Low-Latency Quorum ACK & P99 Tail Latency)
- **User-Space Spin-Polling (`quorum_spin_us`)**:
  - Under heavy load, RDMA peer ACK latency typically sits at P50 ~100µs.
  - Before parking the coroutine on `Notify` (which incurs ~200µs in context switching and cross-runtime wakeups), `wait_for_quorum` performs a short busy-poll (default 80µs, or 0µs depending on port routing mode) to capture arriving ACKs immediately.
- **Straggler Mitigation**:
  - `wait_for_quorum` succeeds the instant the durable replica count reaches $\ge \text{quorum}$.
  - A slow third replica (straggler) does not inflate Client tail latency.
- **Fast Commit Advancement (`fast_commit_next_index`)**:
  - Advances `next_index` only for peers tracking the exact current entry (`order_index == current_next`), preventing corruption of catch-up positions on lagging replicas.

### 2.5. `mod.rs` (Coordinator & Backward Compatibility)
- Declares `ReplicationManager` with 64-byte alignment (`#[repr(align(64))]`) to optimize CPU cache-line placement and avoid false sharing.
- Establishes tiered transport channels: prefers RDMA RoCEv2 (`TransportManager::connect_rdma`), automatically falling back to QUIC (`QuicSendStream` / `QuicRecvStream`) if RDMA setup fails.
- Re-exports the complete public API, preserving 100% compatibility with downstream subsystems (`pg_manager`, `peering`, `recovery`, `services`).

---

## 3. Detailed Data Flow Sequences

### 3.1. Direct Inline Fast Path Write Flow (Hot Path)

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant Primary as Primary PG Manager
    participant WAL as Primary WAL
    participant Tracker as PeerTracker
    participant Sender as PipelineSender
    participant Receiver as CatchupReceiver
    participant Peer as Secondary OSD

    Client->>Primary: Write Request (OpType::Write)
    Primary->>WAL: Append Entry to WAL Ring
    WAL-->>Primary: Log Index Assigned (e.g. Index=100)
    Primary->>Tracker: dispatch_inline(ReplicatedEntry)
    Tracker->>Sender: try_send to inline_rx channel
    
    par Async Primary Flush
        Primary->>WAL: Trigger Flusher
    and Async Transport Send
        Sender->>Sender: drain_consecutive_inline()
        Sender->>Peer: AppendEntries (Index=100, Payload)
    end

    Peer-->>Receiver: AppendEntriesResponse (success=true, last_log_index=100)
    Receiver->>Tracker: match_index.fetch_max(100)
    Receiver->>Primary: peer_updated_notify.notify_waiters()

    Primary->>Primary: wait_for_quorum(Index=100, Quorum=2)
    Note over Primary: Primary appended + 1 Peer ACKed => Quorum Reached!
    Primary-->>Client: Write Complete (Success)
```

### 3.2. WAL Catch-Up & Snapshot Recovery Flow

```mermaid
sequenceDiagram
    autonumber
    participant Sender as PipelineSender
    participant WAL as Primary WAL
    participant Peer as Lagging Secondary OSD
    participant Receiver as CatchupReceiver

    Note over Sender,Peer: Secondary just restarted (next_index=10, first_index=100)
    Sender->>Sender: Check next_index < first_index()
    Note over Sender: Secondary fell behind the truncated WAL segment
    Sender->>Peer: InstallSnapshot (last_included_index=99)
    Peer-->>Receiver: InstallSnapshotResponse (success=true)
    Receiver->>Sender: match_index=99, next_index=100

    loop WAL Catch-Up Reading
        Sender->>WAL: read_entries_uncommitted(next_index, batch_limit=64)
        WAL-->>Sender: Raw WAL Entries
        Sender->>Sender: repl_budget::reserve(batch_bytes)
        Sender->>Peer: AppendEntries (Index=100..163)
        Peer-->>Receiver: AppendEntriesResponse (last_log_index=163)
        Receiver->>Receiver: repl_budget::sub(freed_bytes)
        Receiver->>Sender: match_index=163, next_index=164
    end
    Note over Sender,Peer: Secondary caught up to Head — switching to Inline Fast Path
```

---

## 4. Production Incidents & Mitigations Reference

| Incident ID | Initial Symptom | Root Cause | Current Mitigation | Responsible Submodule |
| :--- | :--- | :--- | :--- | :--- |
| **Incident 030 §7** | P99 latency spikes under concurrent multi-PG workloads | Sender/Receiver tasks ran on arbitrary workers, causing cross-runtime handoffs | PG-affine placement: sender/receiver pinned to `worker_of(pg_id)` | `peer_tracker.rs`, `mod.rs` |
| **Incident 030 §11b** | 25,000 forced resyncs within 2 minutes after restart | Burst of 64 pipelined rejects carrying `conflict == prev_next` was misinterpreted as no-progress | Equality fence: ignore any reject where `conflict >= prev_next` | `catchup_receiver.rs` |
| **Quinn OOM Bug** | OSD consumed > 400GB RSS before being OOM-killed | Pipeline window counted batches only, allowing large recovery objects to queue gigabytes in send buffers | Process-wide in-flight byte cap enforced via `repl_budget` | `pipeline_sender.rs` |
| **Budget Leak** | All senders stalled on 10s budget timeout during packet-loss storms | Abrupt stream cancellation leaked byte reservations for in-flight batches | RAII guard `BudgetReclaim` automatically subtracts un-ACKed bytes on drop | `pipeline_sender.rs` |
| **Log Regression** | Leader looped indefinitely on `"Log Mismatch (prev=1025 > my_last=979)"` | Follower crashed prior to fsync and lost its log tail, while Leader retained the stale `match_index` | `regressed_match`: lowers `match_index` to the peer's reported index | `catchup_receiver.rs` |
| **Zombie Connection** | Reads/writes hung indefinitely after an OSD restart | Stale QUIC socket hung silently without surfacing a socket error | Zombie-Connection Guard: 15s ACK timeout while packets are in flight | `catchup_receiver.rs` |

---

## 5. Verification & Acceptance Runbook

Run the following checks to verify subsystem stability and guard against regressions:

```bash
# 1. Run strict Clippy lints with zero warnings allowed
cargo clippy -p datanode --all-targets -- -D warnings

# 2. Verify code formatting
cargo fmt -p datanode -- --check

# 3. Verify file size budget (< 600 lines per file)
wc -l sds_project/datanode/src/replication_manager/*.rs

# 4. Run all 20 unit tests for replication_manager
cargo test -p datanode --lib replication_manager::tests

# 5. Run distributed replication integration tests
cargo test -p datanode --test distributed_replication_test
```
