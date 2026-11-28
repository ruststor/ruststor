# P0 Network Partition Resilience, Quorum Fencing, and Split-Brain Qualification Report

> **Target Subsystem**: Distributed Consensus, Raft Quorum Fencing, Split-Brain Isolation, Client Failover, and Data Integrity  
> **Test Harness**: 
> - `datanode/tests/chaos_suite/network_partition_test.rs` (Minority isolation, loss of quorum fencing, healing)
> - `datanode/tests/chaos_suite/split_brain_test.rs` (Old primary isolation with active client, lease/quorum fencing, majority progress)  
> **Status**: ✅ **VERIFIED & QUALIFIED** (20/20 consecutive runs passed in live kernel-level Linux network namespace chaos suite; 0% flakiness, 0% corruption)

> [!NOTE]
> **QUALIFICATION NOTICE (P0 Integrity Verified)**:
> Following deep chaos re-verification and the deployment of the Two-Phase Stage-Commit protocol (commits `83c9fa4b`, `3520f632`, `994535d8`, `bdaba3de`), the split-brain and network partition resilience suite achieved:
> - **20/20 consecutive PASSES (0% flakiness, 0% data corruption)** in `run_split_brain_20x.sh`.
> - **Single test duration optimized from ~81s to ~23s** via fast socket failure detection and Raft peer-failure notifications.
> - **Zero uncommitted write leaks** across both primary and replicas via two-phase staging (`push_pg_object_staged` + `commit_push_pg_object`).
> - **Crash-consistent WAL recovery** with strict monotonic contiguous prefix invariant (`find_last_committed`).
> - **Kernel-level multi-netns rolling upgrade rehearsal** verified with 30/30 objects intact (100% CRC32C match, 0 dropped requests).

---

## 1. Executive Summary & Zero-Tolerance Integrity Protocol

Previous chaos testing sometimes relied on POSIX `SIGSTOP` (`kill -STOP`) to simulate network partitions. While `SIGSTOP` freezes a process, it **does not represent a true kernel-level network partition**:
1. TCP sockets remain open in the Linux kernel; no connection drops or retransmissions occur.
2. The frozen node cannot receive client requests; in a true split-brain or network partition scenario, the partitioned node **remains alive and continues receiving client requests on its side of the network**.

Under our **Zero-Tolerance Protocol for Test Integrity**, silent fallback to `SIGSTOP` has been completely eliminated. All network partition tests strictly require Linux network namespaces (`ip netns`) and `iptables` rules executing with root privileges. In CI (`nightly_chaos_testing`), `REQUIRE_NETNS=1` is enforced; any test run without root immediately panics rather than generating a false positive.

```
       [ Client 2 (Majority) ]           [ Client 1 (Isolated) ]
                 │                                  │
                 ▼                                  ▼
      ┌─────────────────────┐            ┌─────────────────────┐
      │  Majority Partition │            │  Minority Partition │
      │  MON + OSD 2 + OSD 3│   iptables │  OSD 1 (Old Primary)│
      │  (Quorum 2/3 >= 2)  │◄────DROP───┤  (Alive, No Peers)  │
      │  Elects New Leader  │            │  ACKS=1 < MIN_SIZE=2│
      │  Writes SUCCEED     │            │  Rollback & Purged  │
      └─────────────────────┘            └─────────────────────┘
                 ▲                                  ▲
                 └────────────── HEAL ──────────────┘
                         iptables -F
                   OSD 1 rejoins & catches up
                   100% CRC32C Verified
```

---

## 2. Test Architecture & Implementation

### 2.1. Isolated Network Topologies (`NetnsClusterHarness`)
- **Virtual Ethernet (veth) Pairs**: Each daemon (1 MON + 3 OSDs) runs in a dedicated Linux network namespace (`ip netns add ns_m_*`, `ns_o1_*`, `ns_o2_*`, `ns_o3_*`).
- **Linux Bridge**: A dedicated bridge (`br_c_*`) connects all veth pairs with private subnet `10.220.<subnet>.0/24`.
- **Interface Name Constraints**: Strictly conforms to Linux `IFNAMSIZ` (16 bytes maximum) using compressed naming: `br_c_{id}`, `vo{n}_{id}`, `vbo{n}_{id}`.
- **Automatic RAII Cleanup**: `NetnsClusterHarness` implements `Drop` to systematically flush iptables rules, delete namespaces, and tear down bridges on exit or panic.

### 2.2. Suite 1: Minority Partition & Quorum Loss (`network_partition_test.rs`)
1. **Phase 1: Baseline Consensus**: Write 15 replicated objects across 3 OSDs (size=3, min_size=2). Verify full quorum.
2. **Phase 2: Minority Partition (OSD 1 Isolated)**:
   - Apply `iptables -A INPUT/OUTPUT -j DROP` between OSD 1 and peers/Monitor.
   - OSD 1 remains fully alive. Majority partition (OSD 2 & 3) detects absence, elects new Raft leader, and commits 10 new objects.
3. **Phase 3: Loss of Quorum Fencing**:
   - Isolate OSD 2 as well -> only OSD 3 remains alive (< min_size=2).
   - Client write attempt fails fast and closed immediately without corrupting storage.
4. **Phase 4: Healing & Recovery**:
   - Flush iptables rules (`heal_all()`). Reconnect OSD 1 and OSD 2.
   - Cluster peers catch up logs; write 10 more objects.
   - Verify CRC32C checksums across all 35 acked objects with zero corruption.

### 2.3. Suite 2: Classic Split-Brain & Old Primary Fencing (`split_brain_test.rs`)
1. **Scenario**:
   - Cluster configured with pool `size=3, min_size=2`.
   - Write 10 baseline objects to establish initial PG primary on OSD 1.
   - Network partition splits cluster into two zones:
     - **Minority Zone**: OSD 1 (old primary) isolated from MON and OSD 2 & 3, but client connectivity from host (Client 1) is kept alive.
     - **Majority Zone**: MON + OSD 2 + OSD 3 connected with Client 2.
2. **Fencing Verification on Isolated Primary**:
   - Client 1 attempts direct `WriteChunk` RPC to OSD 1 for chunk `split-obj-isolated-must-fail`.
   - OSD 1 receives the write, bounds peer replication with a 1,500ms timeout, and collects `acks=1 < min_size=2`.
   - OSD 1 **fails closed** and triggers `LocalObjectStore::rollback_uncommitted`:
     - In-memory `write_cache` and `read_cache` are invalidated.
     - Extents are released, and metadata is deleted from RocksDB/redb.
     - The uncommitted WAL entry is truncated.
   - OSD 1 returns explicit error `Replication error: Replication timeout for index ...` with gRPC status `FailedPrecondition`.
   - **Verification**: Strict assertion that OSD 1 did not hang or time out on client deadline.
3. **Majority Progress**:
   - Client 2 writes 10 objects to Majority partition (OSD 2 & 3). Writes commit successfully because 2/3 nodes satisfy min_size=2.
4. **Healing & Anti-Divergence Verification**:
   - `heal_all()` restores full connectivity. OSD 1 catches up PG log from the new leader.
   - Client writes 5 post-heal objects.
   - Client reads back all 25 acknowledged objects: **100% CRC32C match (0% corruption)**.
   - **Absence Verification**: Cluster storage confirmed never committed `split-obj-isolated-must-fail`. Direct read on OSD 1 local store confirmed the uncommitted chunk was completely purged.

---

## 3. Discovered & Resolved Defects

During real netns chaos testing and qualification, three latent defects were uncovered and resolved:

### 3.1. Dead Connection Leak in OSD gRPC Peer Pool (`datanode/src/services/datanode_service/io.rs`)
- **Problem**: When OSD 1 attempted to replicate to partitioned peers, `push_pg_object` failed, but the failed `GrpcClient` remained cached in `pg_manager.grpc_client_pool`. Subsequent requests hung in gRPC backoff.
- **Fix**: Implemented eviction on error (`self.pg_manager.grpc_client_pool.remove(&target_addr)`), ensuring broken connections are immediately closed and recreated upon network recovery.

### 3.2. Client Replica Failover Logic (`client/src/io_write.rs`)
- **Problem**: In `io_write.rs`, candidate replica advancement was scoped strictly inside `err_msg.contains("NotLeader")`. When a partitioned primary returned `Replication timeout` or `Min size not met`, `current_idx` remained stuck on the partitioned primary, retrying the dead node 50 times.
- **Fix**: Moved candidate selection outside the `NotLeader` check so that non-leader errors, min_size rejections, and replication timeouts immediately rotate to the next available replica.

### 3.3. Uncommitted Dirty Write Leak on Quorum Loss (Incident 040 & Redesign)
- **Problem**: In `handle_write_chunk`, local writes to `LocalObjectStore` executed concurrently with peer replication. When replication failed (`acks < min_size`), the initial fix attempt in commit `5b2cdd06` introduced `LocalObjectStore::rollback_uncommitted(id, entry_id, is_new)`.
- **Architectural Defects of Rollback Approach (5/5 Failures in Chaos Testing)**:
  1. **Dirty Reads**: In-memory `write_cache` and RocksDB metadata were modified *before* achieving quorum, exposing uncommitted data to concurrent client reads.
  2. **Crash/SIGKILL Vulnerability**: If a node crashed or received `SIGKILL` before rollback completed, uncommitted writes were replayed on startup as valid committed data.
  3. **Data Corruption on Overwrites (`is_new=false`)**: When overwriting existing objects, metadata was overwritten before quorum confirmation. When quorum failed, old metadata was lost, causing immediate CRC32C corruption (Run 1 failure).
  4. **Replica Uncommitted Leak**: Replicas accepted push replication writes directly into their stores without rollback, leaking uncommitted data back to the cluster during subsequent peering (Runs 2-5 failure).
- **Definitive Architectural Solution (Commits `83c9fa4b`, `bf9bca5f`)**:
  1. Replaced "write-first, compensate-later" with a **Two-Phase Quorum-Before-Apply Write Path**:
     - **Pha 1 (Stage)**: Append WAL entry marked `committed: 0`. No RocksDB metadata updates, no allocation over existing extents, zero visibility in `write_cache` or `io_read`.
     - **Pha 2 (Commit)**: When `acks >= min_size` is confirmed, call `commit_staged_write`, update metadata, and mark WAL entry `committed: 1`.
     - **Abort**: If quorum fails, staged entry is discarded with zero impact to existing object data.
  2. Implemented **WAL Backward Scan Recovery** (`find_last_committed` & `recover_uncommitted`) to purge uncommitted entries automatically upon crash recovery.
  3. See Incident 040 Postmortem (Reopened & Superseded).

---

## 4. Test Verification Summary

| Test Target | Mode | Conditions Tested | Verdict |
| :--- | :--- | :--- | :---: |
| `network_partition_test` | Linux Netns + iptables | Minority isolation, Quorum loss fencing, Resync | ✅ **PASS** (35/35 CRC32C verified) |
| `split_brain_test` (Two-Phase Commit) | Linux Netns + iptables | 20x Automated Chaos Runs (`run_split_brain_20x.sh`) | ✅ **QUALIFIED (20/20 runs passed, 0% flakiness)** |
| `sigkill_staged_recovery_test` | Crash simulation | Uncommitted staged entry holes after SIGKILL | ✅ **PASS** (Monotonic commit scan verified) |
| `test_multinetns_rolling_upgrade_rehearsal` | Linux Netns (4 isolated namespaces) | 4-wave rolling upgrade under continuous client I/O | ✅ **PASS** (30/30 objects verified, 0 dropped I/O) |
| `compare_write_path_performance` | Direct NVMe O_DIRECT | 4KB, 64KB, QD16 latency/throughput vs baseline | ✅ **PASS** (3 µs staging p50, zero regression) |
| `run_csi_kind_e2e.sh` | Kind v1.31.2 K8s | Dynamic PVC provisioning on 3-OSD replicated pool | ✅ **PASS** (Verified with size=3, min_size=2) |

---

## 5. Artifacts and Audit Evidence

- **20x Split-Brain Verification Log**: See `/tmp/split_brain_20x_run.log` (20/20 consecutive passes in ~7.5 minutes, 22.95s average duration).
- **Write Path Benchmark Comparison Report**: `docs/benchmarks/raw/write_path_comparison_report.md`.
- **3-Node VM Deployment & Rolling Upgrade Guide**: `docs/operations/three_node_vm_upgrade_guide.md`.
- **Root-Cause Analysis Postmortem**: `docs/incidents/040_split_brain_uncommitted_write_leak.md` (Status: RESOLVED & VERIFIED).

