# RustStor (SDS) — Master Technical Presentation & Architecture Syllabus
### Complete Technical Presentation Deck for High-Performance Distributed Storage (4 Sessions)

---

> **COURSE OVERVIEW:**
> This syllabus is designed for systems engineers, software architects, and operations engineers (SRE/DevOps) to provide comprehensive technical training and knowledge transfer for the **RustStor** (Software-Defined Storage) platform.
> 
> * **Session 1:** Foundations, Overall Architecture & Core Technology Choices (Rust, io_uring, RoCEv2/QUIC, CRUSH, Thread-per-Core).
> * **Session 2:** Detailed Data Path, OpenStack Integration Analysis (4 Options & Trade-offs) & Deep Performance Tuning.
> * **Session 3:** Production Incident Post-Mortems (Root Cause Analysis), P99 Tail Latency Optimization & Resilient Bug Fixing.
> * **Session 4:** Software Latency Comparison Against Hyperscalers (AWS Nitro, Google Snap) & Sub-50µs OpenStack Virtualization Roadmap.

---

```mermaid
graph TD
    subgraph S1 ["SESSION 1: FOUNDATIONS & CORE ARCHITECTURE"]
        A1["Sub-millisecond SLA Target<br/>Next-Gen Rust SDS Architecture"]
        A2["Decentralized Architecture<br/>CRUSH Algorithm & Placement Groups"]
        A3["Tech Stack Trade-offs<br/>Rust, io_uring O_DIRECT, RoCEv2/QUIC, rkyv"]
        A1 --> A2 --> A3
    end

    subgraph S2 ["SESSION 2: DATA PATH, OPENSTACK & TUNING"]
        B1["Data Path: Inline Parallel Replication<br/>WAL Group Commit & Direct Cache Reads"]
        B2["Analysis of 4 OpenStack Integration Options<br/>Kernel nvmet vs SPDK vs vhost-user vs QEMU"]
        B3["Hardware & Kernel Tuning Techniques<br/>Sysctl, io_uring SQPOLL, RoCEv2 PFC/ECN"]
        B1 --> B2 --> B3
    end

    subgraph S3 ["SESSION 3: PRODUCTION INCIDENTS, P99 & RESILIENCE"]
        C1["RCA of 6 Core Production Incidents<br/>Silent Data Loss 018, uring Shard Wedge 019"]
        C2["Microsecond P99 Tail Latency Breakdown<br/>Crushing latency from 137ms down to <600µs"]
        C3["Safe Operations & Future Roadmap<br/>5-Step Graceful Shutdown, Chaos Testing"]
        C1 --> C2 --> C3
    end

    subgraph S4 ["SESSION 4: HYPERSCALERS & SUB-50µs OPENSTACK"]
        D1["8-Technique Comparison vs Hyperscalers<br/>AWS EBS Nitro, Google Snap, Azure Ultra"]
        D2["OpenStack Virtualization Latency Breakdown<br/>Eliminating 250µs of VM & Gateway overhead"]
        D3["Phase XXX Optimization Roadmap<br/>SPDK, VDUSE Adaptive Polling, One-sided RDMA"]
        D1 --> D2 --> D3
    end

    S1 ==> S2 ==> S3 ==> S4
```

---

# PART I — SESSION 1: FOUNDATIONS, OVERALL ARCHITECTURE & CORE TECHNOLOGY CHOICES

## 1.1 Technical Context & Project Objectives

### Challenges of Next-Generation Hardware
As spinning disks (HDDs) are replaced by **NVMe SSDs** (10–20µs hardware latency, hundreds of thousands of IOPS) and **100GbE RoCEv2** fabrics, traditional SDS software stacks have become the primary data-center bottleneck:
* **Ceph (BlueStore)**: Oversized thread pools spawn thousands of threads competing for CPU cycles. Context switching and RocksDB lock contention saturate CPU at 100% before NVMe drives reach 30% utilization. Tail latencies (P99/P99.9) frequently spike to hundreds of milliseconds.
* **Vitastor**: Pioneers ultra-low-latency SDS with C++ (`io_uring`, async TCP, and native RDMA), built-in Prometheus metrics (v1.7+), and online `etcd` configuration, but relies on a multi-runtime architecture (C++ Data Plane, Node.js Monitor, external `etcd` cluster) and manual multi-socket NUMA/RSS tuning for RDMA deployments.

### RustStor Technical Targets (Target SLA)
1. **Sub-millisecond Latency**: 4KB random writes (3-way replicated) targeting **P50 ~200–250 µs** and **P99 < 1.0 ms**.
2. **Peak Throughput**: Exceeding **60,000 IOPS/node** on shared-resource VM environments and **> 350,000 IOPS/node** on bare-metal NVMe servers.
3. **Strict Durability (Zero Data Loss)**: Data protected by hardware FUA barriers and Raft-like Quorum consensus.
4. **Bottleneck-Free Architecture (Decentralized & Zero-Metadata)**: Unbounded linear horizontal scaling.

---

## 1.2 Overall System Architecture

RustStor strictly decouples the **Control Plane** from the **Data Plane**:

```mermaid
graph TD
    subgraph ClientLayer ["Client Layer"]
        Client["Smart Client (libruststor)"]
        CRUSH["CRUSH Algorithm & Epoch Map"]
        Client --> CRUSH
    end

    subgraph ControlPlane ["Control Plane (Raft Quorum)"]
        M1["Monitor 1 (Leader)"]
        M2["Monitor 2"]
        M3["Monitor 3"]
        M1 <--> M2
        M1 <--> M3
    end

    subgraph DataPlane ["Data Plane (Decentralized Fast Path)"]
        OSD1["OSD 1 (Primary)"]
        OSD2["OSD 2 (Secondary)"]
        OSD3["OSD 3 (Secondary)"]
    end

    CRUSH -.->|"Get Cluster Map"| M1
    M1 -.->|"Heartbeats"| OSD1
    Client ===>|"Direct I/O Communication (QUIC/RDMA)"| OSD1
    OSD1 ===>|"Parallel Replication"| OSD2
    OSD1 ===>|"Parallel Replication"| OSD3
    OSD1 -->|"io_uring O_DIRECT"| D1[("NVMe SSD 1")]
    OSD2 -->|"io_uring O_DIRECT"| D2[("NVMe SSD 2")]
    OSD3 -->|"io_uring O_DIRECT"| D3[("NVMe SSD 3")]

    style Client fill:#3b82f6,color:#fff;
    style M1 fill:#8b5cf6,color:#fff;
    style OSD1 fill:#10b981,color:#fff;
```

* **Monitor Cluster (MON)**: Manages cluster-wide state (Epoch, OSD membership, CRUSH map) via Raft consensus. Completely absent from the data read/write path.
* **OSD (DataNode)**: Manages NVMe devices, serves direct client I/O, maintains the WAL Ring Buffer, and executes parallel replication.
* **Smart Client**: No Metadata Server! The client hashes each Object ID with **FNV1a** to determine its **Placement Group (PG)**, then runs **CRUSH** in microseconds to compute the target OSD and connect directly.
* **Thread-per-Core (Shared-Nothing)**: Pins dedicated physical CPU cores to each I/O Worker. Every worker owns private memory and its own `io_uring` ring, eliminating context switches and mutex contention.

---

## 1.3 Core Language & Technology Choices

| Technical Area | RustStor Selection | Scientific Rationale & Advantages Over Alternatives |
| :--- | :--- | :--- |
| **Programming Language** | **Rust** | Guarantees compile-time memory safety (no memory leaks, no data races). **No Garbage Collection (Zero GC pauses)**, keeping tail latency flat compared to Java/Go. |
| **Storage Engine** | **io_uring + O_DIRECT** | Shares Ring Buffers (SQ/CQ) between user space and kernel via `mmap`. Zero syscalls (with `SQPOLL`). Approaches SPDK performance without burning 100% CPU spinning while idle, with full Linux block device compatibility. |
| **Network Transport** | **Dual-Stack RoCEv2 & QUIC** | Auto-negotiated: activates RoCEv2 (kernel-bypass zero-copy DMA) on PFC/ECN-capable fabrics; automatically falls back to QUIC (HTTP/3 over UDP) to eliminate Head-of-Line Blocking with hardware-accelerated TLS 1.3 and 0-RTT connections. |
| **Serialization** | **rkyv** | Zero-copy deserialization: wire representation matches native CPU memory layout. Requires only pointer validation and direct casting into the socket buffer. Zero-byte allocation overhead, processing tens of GB/s compared to Protobuf/JSON. |
| **Memory Management** | **2-Tier Arena Allocator** | Pre-allocates HugePages (2MB/1GB) at boot. Workers operate on thread-local memory ring buffers using lock-free atomic pointer increments, eliminating memory fragmentation. |

---

# PART II — SESSION 2: DETAILED DATA PATH, OPENSTACK INTEGRATION & TUNING STRATEGY

## 2.1 Detailed Data Path (Read/Write Flows)

### High-Speed Asymmetric Write Flow (Inline Parallel Replication & Group Commit)
1. Smart Client sends `WriteRequest` to the Primary OSD.
2. Primary OSD appends payload into the WAL **Memory Ring Buffer** in ~10–13 µs.
3. Dispatches two parallel branches:
   - **Network Branch (Network Replication):** Sends QUIC streams concurrently to Secondary OSDs.
   - **Local Disk Branch (WAL Group Commit):** The `Background Flusher` thread batches dozens of writes via `io_uring` into a single contiguous payload flushed to NVMe with the **FUA Barrier (Hardware Cache Flush)** flag.
4. **Quorum ACK:** Returns success to the client as soon as the Primary write is durable on NVMe and at least one Secondary confirmation is received—guaranteeing **Zero Data Loss** even on sudden power loss.

### Fast Read Path (Direct Cache Read on QUIC Thread)
* Read packets are intercepted directly on the Network Thread without being enqueued onto Worker Queues.
* On a **`moka` W-TinyLFU `ReadCache`** hit (per-pool quota-bounded, bypassed by background scrubbers in `v1.2.149`), data is returned directly within **25–45 µs P50** on bare-metal RoCEv2 RDMA.
* Only on a cache miss is the request dispatched to a core-pinned `io_uring` worker for direct DMA read from the physical NVMe drive.

---

## 2.2 Comprehensive Analysis of 4 OpenStack Integration Approaches

```mermaid
graph TD
    subgraph Option1 ["1. NVMe-oF (Kernel nvmet + VDUSE) — RECOMMENDED"]
        O1["Compute Node (nvme-tcp) -> Gateway Node (nvmet + vduse-server) -> RustStor OSDs"]
    end
    subgraph Option2 ["2. NVMe-oF (SPDK Target) — ENTERPRISE ROADMAP"]
        O2["Compute Node (nvme-tcp) -> Gateway Node (SPDK bdev User-space) -> RustStor OSDs"]
    end
    subgraph Option3 ["3. Local Protocol (vhost-user-blk) — HCI ONLY"]
        O3["Compute Node (Guest VM -> Local Agent via Unix Socket) -> RustStor OSDs"]
    end
    subgraph Option4 ["4. Native QEMU Block Driver — NOT VIABLE FOR STANDARD OS"]
        O4["Compute Node (QEMU with block/ruststor.c) -> RustStor OSDs"]
    end
```

### Comparison Matrix of the 4 Integration Options:

| Technical Criterion | 1. NVMe-oF (Kernel nvmet) | 2. NVMe-oF (SPDK Target) | 3. vhost-user-blk (Local Agent) | 4. Native QEMU Driver |
| :--- | :--- | :--- | :--- | :--- |
| **In-VM I/O Latency** | Low (~320–380µs) | **Very Low (~190–220µs)** | **Lowest (~110–130µs)** | Very Low (~150–200µs) |
| **Compute Node Maintenance** | **Zero-Agent (Standard OS)** | **Zero-Agent (Standard OS)** | Painful (managing hundreds of agents) | Very complex (patching QEMU/OS) |
| **Reliability & Fault Isolation** | **Highest (Kernel-managed)** | Very high | Poor (agent crash kills VMs) | Very high |
| **OpenStack Compatibility** | **100% Native via os-brick** | **100% Native via os-brick** | Complex (requires custom Nova XML)| Extremely difficult (Libvirt rejects XML) |
| **Live Migration Support** | **Seamless (Linux MPIO)** | **Seamless (Linux MPIO)** | Very difficult (dirty-page tracking)| Seamless |
| **Verdict & Recommendation** | **Current Production Standard** | **Enterprise Upgrade Roadmap** | Private HCI deployments only | Unsuitable for multi-tenant clouds |

#### 4-Step OpenStack Latency Reduction Roadmap (Cutting ~250µs of Virtualization Overhead):
1. **Current Baseline (Kernel nvmet + TCP)**: In-VM latency **~320–380µs** (Zero-Agent, 100% stable).
2. **Step 1 — NVMe-RDMA Initiator**: Migrate `nvme-tcp` to `nvme-rdma` on Compute nodes ➔ Saves ~30µs; in-VM latency drops to **~260–290µs**.
3. **Step 2 — SPDK NVMe Target**: Replace kernel `nvmet` with SPDK user-space polling ➔ Saves ~40µs; in-VM latency drops to **~190–220µs**.
4. **Step 3 — VDUSE Adaptive Polling & Zero-Copy IOTLB**: Spin-poll `avail.idx` to eliminate KVM VM-Exits ➔ Saves ~25µs; in-VM latency drops to **~140–160µs**!
5. **Hardware Future — DPU Offload (NVIDIA BlueField)**: Architectural parity with AWS Nitro ➔ In-VM latency drops to **~60–80µs**!

* **Gateway High Availability (HA) Architecture**: Active-Active Gateway cluster combining Keepalived VRRP, gRPC state synchronization, and Linux Multipath I/O (MPIO), ensuring millisecond-scale path failover when a gateway fails.

---

## 2.3 Deep Performance Tuning Strategy

### 1. Host & Linux Kernel Tuning
* Disable CPU C-States & P-States completely (`intel_idle.max_cstate=0 idle=poll cpupower frequency-set -g performance`) to eliminate 20–100µs CPU wake-up latency.
* Network Sysctl tuning: `rmem_max=128MB`, `wmem_max=128MB`, `somaxconn=65535`, `busy_read=50`, `busy_poll=50`.
* Set the I/O scheduler to `none` on all NVMe block devices.

### 2. io_uring Engine Tuning
* Enable `IORING_SETUP_SQPOLL` (kernel submission poller thread) and `IORING_SETUP_IOPOLL` for NVMe devices.
* Use `io_uring_register_buffers` to pre-pin RAM pages, eliminating page-mapping overhead on the Data Path.
* Tune spin window `SDS_URING_SPIN_US=100`: lowered P99 from 662µs to **600µs** while adding **+3,100 IOPS**.

### 3. RoCEv2 Network Fabric: Mandatory PFC & ECN Requirements
* **Field Failure Warning:** Running RoCEv2 over standard switches without flow control triggers:
  `RDMA work completion failed with status 12 vendor_err 10 (IBV_WC_RETRY_EXC_ERR)`.
  This occurs because RoCEv2 RC connections exhaust their `retry_count` when switches drop packets!
* **Mandatory Standard:** Configure **PFC (Priority Flow Control 802.1Qbb)** on CoS 3 for Lossless Ethernet, enable **ECN (802.1Qau)** for congestion avoidance, and set **Jumbo Frames MTU 9000**.

### 4. Storage Cache: 64KB Chunked Read Cache
* Slice objects into hot 64KB chunks rather than caching entire large objects.
* Built on the concurrent **moka** crate using lock-free **TinyLFU**, saving tens of gigabytes of RAM while dramatically raising cache hit ratios for database workloads.

---

# PART III — SESSION 3: PRODUCTION INCIDENTS, P99 TAIL LATENCY & RESILIENT FIXES

## 3.1 Post-Mortems of 6 Critical Production Incidents (Root Cause Analysis)

### 1. Incident 018 — Silent Data Loss (All-Zero Blocks Read Back Despite ACKed Writes)
* **Symptom:** Verification soak testing detected ~0.5% of blocks returning all zeros (`0x00`).
* **Root Cause:** 1 test harness bug + 26 independent system bugs. Most critical: `PgManager` TRIM garbage collection released free-space bits in the Allocator **BEFORE** the `fallocate PUNCH_HOLE` command submitted via `io_uring` completed. A new write allocated and wrote to that exact block, after which the delayed `PUNCH_HOLE` hit the NVMe drive and wiped the newly written data!
* **Fix:** Reversed commit ordering (release allocator bits only upon CQE completion), added Defensive Zero-Run Detection, and enforced per-block CRC32 checksum validation on reads.

### 2. Incident 019 — Silent `io_uring` Worker Hang (Shard Wedge & Permanent I/O Stall)
* **Symptom:** Write-cache froze, flusher heartbeat stopped, and `shard_0` worker hung inside `io_cqring_wait` even though kernel rings were completely empty (`SqHead=SqTail=CqHead=CqTail`).
* **Root Cause:** All background tasks (Flusher, GC, Compaction) used a default shard ID targeting `shard_0`. `process_request` indexed `slot = token % capacity` and overwrote an occupied slot without collision checks. The overwritten CQE lost its slot reference, desynchronizing `pending_count`. Seeing `pending_count > 0`, the worker called `submit_and_wait(1)` with no timeout on an empty ring!
* **Fix:** Round-Robin shard ID distribution for background tasks, explicit slot-collision guards, and watchdog timeouts on `submit_and_wait`.

### 3. Incidents 001/003/009 — Deadlocks in OSD Peering & Replication
* **Root Cause:** Lock inversion between `PgManager::lock` and `PeerChannel::lock`.
* **Fix:** Enforced strict Hierarchical Lock Ordering (always acquire `PgManager` before `PeerChannel`) and migrated peer channels to lock-free bounded channels with backpressure.

### 4. Incidents 015/016 — Degraded PG Recovery Stuck & False Degraded After Restart
* **Root Cause:** WAL ID and Epoch skew across rapid consecutive restarts caused Backfill to read stale wrapped-around log entries.
* **Fix:** Introduced Monotonic Term0 Ordering and strict separation between Incremental Catch-up and Full Backfill.

### 5. Incidents 028/029 — Spurious Raft Wake Elections & Worker Wedge
* **Root Cause:** Network jitter triggered spurious elections while idle; client timeout retries reused duplicate request tokens, colliding inside workers.
* **Fix:** Added a Raft Election Quiet Period and Idempotent Client Request Tokens.

---

## 3.2 Microsecond Breakdown & Crushing P99 Tail Latency

Under heavy load: 16 Workers, 400,000 random 4KB writes (completed in ~7 seconds), instrumented via `SDS_LATENCY_TRACE=1`:

| Measurement Stage | P50 Percentile | P90 Percentile | P99 Percentile | Underlying Operation |
| :--- | :--- | :--- | :--- | :--- |
| **Leader `wal_flush`** | **13 µs** | 24 µs | 95 µs | Local WAL write, 8KB `O_DIRECT` via `io_uring` |
| **Leader `repl_send_delay`**| **15 µs** | 34 µs | 99 µs | Sender thread wakeup + rkyv serialization + QUIC stream dispatch |
| **Follower `replica_append`**| **13 µs** | 23 µs | 47 µs | Network packet receipt + WAL RAM Ring Buffer append |
| **Follower `replica_flush`** | **18 µs** | 43 µs | 95 µs | Durability wait on Follower NVMe drive |
| **Follower `replica_total`** | **38 µs** | 56 µs | 138 µs | Total end-to-end processing time on Follower |
| **Leader `quorum_wait`** | **108 µs** | 274 µs | **476 µs** | **Network quorum wait (accounts for 80% of P99 latency!)** |
| **Leader `write` (Handler)** | **146 µs** | 284 µs | **546 µs** | Full Leader write handler lifecycle |
| **Client Steady (End-to-End)** | **218 µs** | 386 µs | **600 µs** | **Client-observed latency (Sub-millisecond SLA!)** |

---

## 3.3 Resilient Operations & Future Roadmap

### Background Task Control & 5-Step Graceful Shutdown:
1. **Block New I/O:** Reject incoming requests and redirect clients to healthy peer OSDs.
2. **Notify Monitor:** Send a `Stopping` state message so the cluster does not mistake shutdown for disk failure (preventing false recovery).
3. **Drain I/O:** Wait for all in-flight requests to reach Quorum.
4. **Final Flush:** Force-flush all Write-Cache and WAL buffers to NVMe with FUA.
5. **Close Devices:** Unregister Registered Buffers and terminate cleanly.

### Chaos Testing Verification (`v1.2.139` – `v1.2.149`):
* Self-healing recovery after random `kill -9` in 1–3 seconds.
* Seamless handling of network partitions (Split-Brain: `20/20` Linux `netns` runs, `0%` corruption) and Deterministic Simulation Testing (DST) regression coverage (`RCA-050` / `RCA-051`).
* **72-Hour Continuous Burn-In Soak Field Validation on 3-Node / 6-OSD Dell PS1010 RDMA RoCEv2 Cluster**: Passed **2,355+ consecutive Chaos cycles** (`38.74h` continuous burn-in, killing & restarting OSDs under mixed write + read/write/TRIM workloads), achieving **100% bit-for-bit verification (`0` mismatches, `0` panics)**, `256/256 PGs active+clean` convergence at **`p50 = 5s`, `p95 = 10s`, `p99 = 13s`**, and bounded RSS memory stability (`~1.35 – 2.30 GB / 15 TB OSD` with zero FD leaks).

### Capabilities Delivered in `v1.2.149` & Next Forward Milestones:
* **Delivered & Verified (`v1.2.149`, 244/244 Feature Matrix)**:
  1. **Redo-Model Snapshots, Clones & Atomic Multi-Volume Group Snapshots**: Complete with $O(1)$ `AncestorLineageCache`, lease-fenced rollback, flattening, and Snapshot Guard.
  2. **SIMD Reed-Solomon Erasure Coding (`2+1`, `4+2`, `8+4`) & `RS64` Compression**: Live full-stripe `RS(4+2)` (`2.69 GB/s` read, `560–635 µs` write P50) and 64 KiB sub-block LZ4/Zstd compression (`14.0x–20.5x` RMW speedup).
  3. **Enterprise Encryption & DR**: Per-Volume Envelope Encryption (`ChaCha20-256 + HMAC-SHA256`, $O(1)$ KEK rotation), Whole-Disk `LUKS2` + Vault Transit KMS, and Async Volume Mirroring DR (`rs-mirror`).
  4. **Storage & Transport Accelerators**: RDMA One-Sided (`IBV_WR_RDMA_WRITE_WITH_IMM`), runtime-toggleable Symmetric Fast-Commit, Lease-Backed Follower & Hedged Reads, ZNS Zone Allocator, and `io_uring_cmd` NVMe Passthrough.
* **Forward Milestones**:
  1. **Native SPDK NVMe-oF Target & VDUSE Adaptive Polling**: Drive host virtualization gateway overhead below 10–15 µs.
  2. **SmartNIC / DPU Offload**: Evaluate hardware DPU offload for bare-metal virtualization parity.

---

# PART IV — SESSION 4: SOFTWARE LATENCY COMPARISON WITH HYPERSCALERS & OPENSTACK VIRTUALIZATION

## 4.1 Comparison Context: Hardware vs. Software Latency Budget

Custom offload hardware (AWS Nitro, FPGAs) addresses only the virtualization overhead (~20–50µs). **The software stack governs 70–90% of the total latency budget** in any distributed storage system.

| Latency Metric (4K Replicated Write) | AWS EBS io2 (Published) | Google PD-SSD (Published) | Azure Ultra (Published) | RustStor Bare-Metal (`v1.2.138` RDMA, Measured) | RustStor Inside OpenStack VM (Native QEMU / Projected Polling) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **P50 Latency** | ~250 µs | ~200 µs | ~250 µs | **157 – 199 µs** *(Read: `25–45 µs`)* | **~220 – 265 µs** *(~160–180 µs with VDUSE Poll)* |
| **P99 Tail Latency** | < 1,000 µs | < 1,000 µs | < 1,000 µs | **279 – 389 µs** *(Read: `66–155 µs`)* | **~350 – 480 µs** |
| **P99.9 Tail Latency** | ~2,000–5,000 µs | ~2,000–5,000 µs | ~2,000–5,000 µs | **459 – 504 µs** *(Read: `87 µs`)* | **< 1,500 µs** |

---

## 4.2 Eight Core Hyperscaler Software Techniques & RustStor's Position (`v1.2.149`)

1. **Kernel Bypass**: AWS uses SPDK; Google uses Colossus bypass. RustStor uses `io_uring` Registered Fixed Buffers + `O_DIRECT` + `io_uring_cmd` NVMe passthrough (`S33`) for storage and native RoCEv2 RDMA for networking (**Implemented**).
2. **High-Efficiency Transport Protocol**: AWS uses SRD; Google uses Snap. RustStor implements Dual-Stack RoCEv2 (Two-Sided & One-Sided `IBV_WR_RDMA_WRITE_WITH_IMM`) and encrypted QUIC mTLS (**Implemented**).
3. **Zero-Copy Data Path**: `rkyv` zero-copy wire validation, pre-registered DMA buffer pools, and zero-alloc `range_readv/writev` across VDUSE/NBD/QEMU gateways (**Implemented**).
4. **Thread-per-Core (Shared-Nothing)**: Core-pinned I/O workers and NUMA-local NVMe/NIC affinity with isolated Tokio runtimes (**Implemented**).
5. **Parallel Replication Fan-out**: Inline parallel replication plus runtime-toggleable **Client Symmetric Fast-Commit** (`rsadmin config set fast_commit true/false`) (**Implemented**).
6. **Tail Latency Mitigation**: **Lease-Backed Follower Reads** (`R16`) and **Client Hedged Reads** (`R17`) (**Implemented**).
7. **Intelligent Client**: Client-side direct CRUSH routing, $O(1)$ `AncestorLineageCache`, adaptive flow control, and per-pool `moka` W-TinyLFU `ReadCache` with scrubber bypass (**Implemented**).
8. **Complete Data & Metadata Separation**: 100% decentralized data path (local CRUSH computation) + decoupled `MON` (OpenRaft) and `MGR` (`rs-mgr`) (**Implemented**).

---

## 4.3 Eliminating Virtualization Overhead for OpenStack

For workloads running inside OpenStack VMs, RustStor already provides a **Native QEMU Block Driver (`ruststor://` via `libclient.so` async coroutine AIO)** adding only **~20–35 µs** of KVM/QEMU virtualization overhead, and continues advancing gateway optimization via:
* **NVMe-RDMA Initiator**: Migrating `nvme-tcp` to `nvme-rdma` on Compute Nodes.
* **SPDK NVMe Target**: User-space polling for NVMe-oF gateway paths.
* **VDUSE Adaptive Polling**: Spin-polling `avail.idx` to eliminate KVM VM-Exits.

---

## RUSTSTOR TECHNICAL SPECIFICATION SUMMARY (`v1.2.149`)

```
+-------------------------------------------------------------------------------+
|                        RUSTSTOR v1.2.149 SYSTEM SUMMARY                       |
+-------------------------------------------------------------------------------+
| Architecture:   100% Rust (17 Crates), Decentralized Thread-per-Core + MGR    |
| Control Plane:  Built-in OpenRaft Quorum (MON) + Out-of-Quorum MGR (rsorch)   |
| Routing:        FNV1a -> PG -> CRUSH (+ Device Class & pg_upmap) + O(1) Cache |
| Storage Engine: io_uring Fixed Buffers + RSDISK01 Raw NVMe + ZNS/Passthrough  |
| Network Stack:  Dual-Stack RoCEv2 (2-Sided/1-Sided) & QUIC (mTLS, 0-RTT off)  |
| Data Services:  SIMD EC (2+1/4+2/8+4), RS64 LZ4/Zstd, ChaCha20-256/LUKS2, DR  |
| Virtualization: Native QEMU, FIO, NVMe-oF ANA, VDUSE, NBD, CSI v1.5+, Cinder  |
| Bare-Metal IOPS: 326k–394k 4K Read | 95k–182k 4K RF=3 Write | 5.73 GB/s Read  |
| Latency (RDMA): 4K Read P50 25–45 µs (P99 66–155 µs) | Write P50 157–199 µs   |
| Durability:     Two-Phase Stage-Commit WAL, CRC32C Auto-Heal, 15/15 Gates     |
+-------------------------------------------------------------------------------+
```
