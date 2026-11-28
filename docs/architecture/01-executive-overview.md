# RustStor: High-Performance Software-Defined Storage (SDS)
**Executive Architecture & Features Overview (`v1.2.149`)**

---

## 1. Introduction
**RustStor** (`v1.2.149`) is a distributed, sharded Software-Defined Storage (SDS) platform engineered from the ground up in **Rust** across 17 modular crates. Its primary objective is to deliver ultra-high I/O performance (high IOPS, sub-millisecond tail latency) while maintaining strict crash-consistency, enterprise data protection, and linear horizontal scalability.

Inspired by modern storage architectures such as Ceph and Vitastor, RustStor eliminates traditional bottlenecks by combining a thread-per-core `io_uring` storage engine, zero-copy `rkyv` serialization, single-disk raw NVMe layout (`RSDISK01`), and a **Dual-Stack RDMA RoCEv2 / QUIC (mTLS)** data plane.

---

## 2. Overall Architecture

RustStor operates on a decentralized Data Path strictly separated from both its Consensus Control Plane (`MON`) and its Out-of-Quorum Management Plane (`MGR`).

### Core Architecture Diagram

```mermaid
graph TD
    subgraph ClientLayer ["Client & Gateway Layer"]
        C["Smart Client / Native QEMU / FIO / VDUSE / NBD / NVMe-oF ANA / CSI / Cinder"]
        CRUSH["CRUSH Map, FNV1a Hash & O(1) AncestorLineageCache"]
        C -->|"Compute Location"| CRUSH
    end

    subgraph ControlPlane ["Control Plane (MON — OpenRaft Quorum)"]
        MON1["Monitor 1 (Leader)"]
        MON2["Monitor 2"]
        MON3["Monitor 3"]
        MON1 <-->|"OpenRaft Consensus"| MON2
        MON1 <-->|"OpenRaft Consensus"| MON3
    end

    subgraph ManagementPlane ["Management Plane (MGR — Out-of-Quorum)"]
        MGR["rs-mgr (Smart Balancer, Scrubber Coordinator,<br/>Orchestrator, Mirror/Backup Scheduler, Prometheus)"]
    end

    subgraph DataPlane ["Data Plane (OSDs — Thread-per-Core)"]
        OSD1["OSD 1 / DataNode"]
        OSD2["OSD 2 / DataNode"]
        OSD3["OSD 3 / DataNode"]
    end

    subgraph StorageLayer ["Storage Layer (RSDISK01 Raw NVMe)"]
        NVMe1[("NVMe Raw META/WAL/DATA")]
        NVMe2[("NVMe Raw META/WAL/DATA")]
        NVMe3[("NVMe Raw META/WAL/DATA")]
    end

    CRUSH -.->|"SubscribeClusterMap (gRPC)"| MON1
    MGR -.->|"Propose / Telemetry (gRPC)"| MON1
    MON1 -.->|"Heartbeat & Epoch Push"| OSD1
    MON1 -.->|"Heartbeat"| OSD2

    C ===>|"Data Read/Write (RDMA RoCEv2 / QUIC mTLS)"| OSD1
    OSD1 ===>|"Quorum Replication (RDMA / QUIC)"| OSD2
    OSD1 ===>|"Quorum Replication (RDMA / QUIC)"| OSD3

    OSD1 -->|"io_uring O_DIRECT / Registered Buffers"| NVMe1
    OSD2 -->|"io_uring O_DIRECT / Registered Buffers"| NVMe2
    OSD3 -->|"io_uring O_DIRECT / Registered Buffers"| NVMe3

    style C fill:#f9f,stroke:#333,stroke-width:2px
    style MON1 fill:#bbf,stroke:#333,stroke-width:2px
    style MGR fill:#ffd,stroke:#333,stroke-width:2px
    style OSD1 fill:#bfb,stroke:#333,stroke-width:2px
    style NVMe1 fill:#fbb,stroke:#333,stroke-width:2px
```

### Core Components
1. **Monitor (`MON` — Control Plane)**:
   - Maintains authoritative cluster state (`ClusterMap`, Epoch, OSD/Pool/Volume/Snapshot/Lease metadata) via **OpenRaft** consensus.
   - Monitors storage node (OSD) liveness with slow-disk detection and flap dampening, pushing live `ClusterMap` updates over `SubscribeClusterMap` gRPC streams.
2. **Manager (`MGR` / `rs-mgr` — Management Plane)**:
   - Operates completely out-of-quorum (Active/Standby via Monitor leases) to execute the Smart PG Upmap Balancer, Centralized Auto-Healing Scrubber Coordinator, Native Cluster Orchestrator (`rsorch`), Async Mirror DR & Backup Schedulers, Dynamic QoS Adjuster, GC Coordinator, and Prometheus Exporter.
3. **Object Storage Daemon (`OSD` / DataNode — Data Plane)**:
   - Manages raw NVMe devices (`RSDISK01` zero-partition/zero-filesystem layout, optional whole-disk `LUKS2` + Vault Transit KMS, ZNS zone allocator, and NVMe passthrough).
   - Serves direct client reads/writes, Two-Phase Stage-Commit WAL durability, synchronous quorum replication (or shard-local SIMD Erasure Coding), `RS64` inline compression, per-block CRC32C checksumming, and incremental recovery/backfill.
4. **Smart Client & Storage Gateways**:
   - Computes exact data placement locally via CRUSH + device-class rules and connects directly over **RDMA RoCEv2** (Two-Sided or One-Sided `IBV_WR_RDMA_WRITE_WITH_IMM`) or **QUIC (mTLS, 0-RTT disabled)** with optional **Symmetric Fast-Commit** and **Hedged Reads**.
   - Exposes block storage via **Native QEMU (`ruststor://`)**, **FIO (`fio_ruststor.so`)**, **VDUSE**, **NBD**, **NVMe-oF/TCP (ANA Multipathing)**, **Kubernetes CSI v1.5+**, **OpenStack Cinder**, and **REST API Gateway**.

---

## 3. Detailed Read/Write Architecture (Data Path Flows)

RustStor eliminates traditional storage bottlenecks by combining **Kernel Bypass (`io_uring` Registered Buffers)**, **Dual-Stack Zero-Copy Networking (RDMA RoCEv2 / QUIC + `rkyv`)**, and **Lock-Free Data Structures**.

### 3.1 ⚡ Fast Read Path (Direct Cache & Follower-Lease / Hedged Reads)

**Context:** On bare-metal Dual-Plane RoCEv2 clusters (`v1.2.138`), RustStor sustains **`21,861 IOPS` at `Q1T1` (`P50 25 µs`, `P99 155 µs`)** and **`326,461 – 394,390 IOPS`** under concurrent workloads (`P50 45–63 µs`, `P99 66–205 µs`).
**Design:** Hot read payloads are served directly from a per-pool quota-bounded **`moka` W-TinyLFU `ReadCache`** (with background scrubber `ReadCache` bypass in `v1.2.149` to prevent cache pollution). Cache misses dispatch asynchronously to core-pinned `io_uring` workers with sequential prefetching and inline CRC32C verification. Clients can additionally enable **Lease-Backed Follower Reads** and **Hedged Reads** to bound tail latency.

```mermaid
sequenceDiagram
    autonumber
    participant C as Smart Client
    participant Net as RDMA / QUIC Handler
    participant Cache as ReadCache<br/>(moka W-TinyLFU)
    participant Store as LocalObjectStore<br/>(Core-Pinned Worker)
    participant Disk as Raw NVMe RSDISK01<br/>(io_uring Fixed)

    C->>Net: ReadRequest(pool_id, object_id)
    Net->>Cache: lookup(cache_key)

    alt Cache Hit (Warm Read)
        Cache-->>Net: Return Cached Bytes
        Net-->>C: ReadResponse(Data)
        Note over Net, C: ⚡ Fast Path (25–45 µs P50 on RDMA)
    else Cache Miss (Cold Read)
        Net->>Store: enqueue_read_task(object_id)
        Store->>Disk: io_uring ReadFixed (O_DIRECT DMA)
        Disk-->>Store: CQE + CRC32C Verified Payload
        Store->>Cache: populate_cache(Data) (bypassed by scrubbers)
        Store-->>C: ReadResponse(Data)
    end
```

### 3.2 🛡️ Parallel Write Path (Two-Phase Stage-Commit & Quorum Replication)

**Context:** To guarantee strict crash-consistency and prevent uncommitted write leaks under split-brain, RustStor combines a **Two-Phase Stage-Commit WAL** with **Inline Parallel Replication** (or runtime-toggleable **Client Symmetric Fast-Commit** via `rsadmin config set fast_commit true/false`) and **Small-Journal / Big-Redirect** (bypassing WAL double-write for large aligned writes).
**Design:** Entries are staged into a lock-free `mem_ring` and coalesced by `SyncCoalescer` into `io_uring` Registered Buffer writes with hardware `fdatasync`/FUA barriers while replicating concurrently to peer OSDs. Once a durable quorum ($\lfloor RF/2 \rfloor + 1$) acknowledges persistence, the write is committed and acknowledged to the client.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant P as Primary OSD<br/>(Worker)
    participant WAL as WAL<br/>(Memory Ring)
    participant Flush as Background Flusher
    participant Disk as NVMe Disk<br/>(io_uring)
    participant S as Secondary OSD
    
    C->>P: WriteRequest(Data)
    P->>WAL: append(Data) (Memory Only)
    Note over WAL: Extremely fast,<br/>Lock-free thread-local buffer
    
    par Inline Parallel Replication (Network)
        P->>S: QUIC Stream (AppendEntries)
        S->>S: WAL Append (Memory Ring)
        S-->>P: Replication ACK
    and WAL Group Commit (Disk I/O)
        Flush->>WAL: Wakeup (every 100µs or dirty threshold)
        Flush->>Flush: Coalesce multiple writes into 1 payload
        Flush->>Disk: io_uring write_at()
        Flush->>Disk: Hardware Cache Flush (FUA barrier)
        Disk-->>Flush: CQE Completed
        Flush->>P: Notify durability
    end
    
    Note over P: Wait for Quorum<br/>(Primary + Secondary ACK)
    P-->>C: WriteResponse(Success)
```

---

## 4. Cutting-Edge Applied Technologies

RustStor is more than a conventional storage engine—it integrates modern systems technologies to extract maximum performance from underlying hardware:

1. **Rust Language (Safety & Speed)**: Written entirely in Rust, preventing memory leaks and eliminating garbage-collection pauses (Zero GC Pauses). This keeps tail latency consistently sub-millisecond—something difficult to sustain in Java or Go runtimes.
2. **`io_uring` & `O_DIRECT` (100% Kernel-Bypass I/O)**: RustStor abandons legacy I/O interfaces (such as POSIX AIO and `epoll`). Data transfers directly between user space and NVMe drives via `io_uring` ring buffers and `O_DIRECT`, achieving **Zero-Copy DMA** and saving millions of CPU cycles by bypassing the OS page cache.
3. **Dual-Stack RDMA/QUIC Networking**: Rather than relying solely on legacy TCP, RustStor supports automatic transport negotiation. On capable hardware, it activates **RDMA (RoCEv2) Zero-Copy**, bypassing the CPU for minimal latency. In standard environments, it falls back seamlessly to multiplexed **QUIC (HTTP/3)**, eliminating Head-of-Line Blocking with built-in TLS 1.3 encryption.
4. **Thread-per-Core (Shared-Nothing) Architecture**: Instead of spawning thousands of contending threads, RustStor pins one I/O worker per physical CPU core (CPU Pinning). Each core owns dedicated memory and storage partitions, eliminating context switches and maximizing L1/L2 CPU cache hit rates.
5. **CRUSH Algorithm (Controlled Replication Under Scalable Hashing)**: Eliminates centralized metadata lookup servers. Smart Clients compute exact target disk locations locally and connect directly to the responsible OSDs.

---

## 5. Performance & Feature Highlights

Through these architectural choices, RustStor achieves strong benchmark performance alongside enterprise-grade operational capabilities:

### 🚀 Verified Bare-Metal Performance (`v1.2.138` – `v1.2.149`)
* **Single-Disk Raw NVMe Layout (`RSDISK01`) & Coalesced WAL**: Eliminates partition and filesystem overhead completely; local staged-write + flush + commit reaches **`P50 21.6 µs` / `P99 38.5 µs`** (`QD=1`).
* **Per-Pool `moka` W-TinyLFU `ReadCache` + Scrubber Bypass**: Bypasses the OS Page Cache via `O_DIRECT` and manages bounded user-space read caching (`pool.<id>.read_cache_quota_mb`), while background scrubbers bypass `ReadCache` (`v1.2.149`) so hot client data is never evicted.
* **4-Tier Lock-Free `BitmapAllocator` + ZNS / NVMe Passthrough**: Handles tens of thousands of concurrent allocations with $O(1)$ steady-state overhead as drives fill, plus optional ZNS zone-append (`SDS_ZNS_ENABLED=1`) and `io_uring_cmd` NVMe passthrough (`SDS_NVME_PASSTHROUGH=1`).

**📈 Verified Bare-Metal Cluster Highlights (Dual-Plane RoCEv2 RDMA, `RF=3`):**

| Workload | Cluster Topology | Throughput | P50 Latency | P99 Latency |
| :--- | :--- | :---: | :---: | :---: |
| **4K Rand-Read (`Q1T1`)** | 3-Node / 6-OSD NVMe Gen5 | **21,861 IOPS** | **25 µs** | **155 µs** |
| **4K Rand-Write `RF=3` (`Q1T1`)** | 3-Node / 6-OSD NVMe Gen5 | **4,667 IOPS** | **199 µs** | **389 µs** |
| **4K Rand-Read (`16W`, `v1.2.138`)** | 3-Node / 6-OSD NVMe Gen5 | **326,461 IOPS** (`1.25 GB/s`) | **45 µs** | **66 µs** |
| **4K Seq-Write `RF=3` (`16W`, `v1.2.138`)** | 3-Node / 6-OSD NVMe Gen5 | **99,048 IOPS** (`387 MB/s`) | **157 µs** | **279 µs** |
| **4K Rand-Read (`48W` Aggregate)** | 4-Node / 8-OSD NVMe Gen5 | **394,390 IOPS** (`1.50 GB/s`) | **63 µs** | **205 µs** |
| **1M Seq-Write `RF=3` (`32W` Aggregate)** | 4-Node / 8-OSD NVMe Gen5 | **5.29 GB/s logical** (`16.24 GB/s` raw) | 3.67 ms | 23.8 ms |
| **64K Full-Stripe Read `EC RS(4+2)`** | 4-Node / 8-OSD NVMe Gen5 | **2.69 GB/s** (`1.5×` overhead) | **353 µs** | **667 µs** |

*(Detailed reports are published under `docs/benchmarks/` and `docs/qualification/`.)*

### 🛡️ Reliability, Data Protection & Self-Healing
* **Two-Phase Stage-Commit Quorum Replication & SIMD Erasure Coding**: Replicated pools (`RF=2/3`) and SIMD Reed-Solomon EC pools (`2+1`, `4+2`, `8+4`) with automatic read-repair and zero uncommitted write leaks under split-brain (`20/20` Linux `netns` chaos runs, `0%` corruption; Deterministic Simulation Testing regression suite for `RCA-050`/`051`).
* **Smart PG Upmap Balancer & Centralized Auto-Healing Scrubber (`MGR`)**: Balances PG count and primary affinity with token-bucket throttling and repairs silent bit-rot via per-block 4 KiB CRC32C checksums.
* **Enterprise Data Services**: `RS64` 64 KiB sub-block inline compression (LZ4/Zstd), Per-Volume Envelope Encryption (`ChaCha20-256 + HMAC-SHA256`, $O(1)$ KEK rotation & crypto-shredding), Whole-Disk `LUKS2 / dm-crypt` + Vault Transit KMS, Redo-Model Snapshots/Clones/Group Snapshots with $O(1)$ `AncestorLineageCache`, and Async Volume Mirroring DR (`rs-mirror`).

### 📊 High-Resolution Observability
* **Native Prometheus Metrics (`rs-mgr` `:8081/metrics`) & OpenTelemetry**: Exports fine-grained microsecond latency histograms, RDMA/QUIC transport counters, scrubber health, and mirror RPO lag, plus TUI dashboards (`rsadmin top` / `rsadmin dashboard`) and local daemon admin sockets.

---

## 6. Background Process Management

Within RustStor's asynchronous, event-driven `tokio` runtime, background processes are cleanly isolated between `MON`, `MGR`, and `OSD` so control-plane consensus and data-plane hot paths remain protected:

### Primary Background Processes
* **On Monitor Nodes (`MON` — Pure OpenRaft Quorum)**:
  * **Failure Detector**: Continuously monitors OSD heartbeats (`1s` loop) to detect down OSDs, slow disks, and flapping drives (`dampened`).
  * **Epoch & Map Broadcaster**: Pushes live `ClusterMap` mutations over `SubscribeClusterMap` gRPC streams.
* **On Manager Nodes (`MGR` / `rs-mgr` — Out-of-Quorum Active/Standby)**:
  * **Smart Placement Balancer**: Computes total & primary PG imbalance scores and proposes failure-domain-aware `pg_upmap` plans to `MON`.
  * **Centralized Scrubber Coordinator**: Ranks candidate PGs (`P0`–`P3`), enforces per-OSD/cluster concurrency limits and off-peak windows, and respects global `osd_noscrub`.
  * **Native Cluster Orchestrator (`rsorch`)**: Reconciles cluster host/device/daemon specs via mTLS `rs-agent` and coordinates 4-wave zero-downtime rolling upgrades.
  * **GC Coordinator, Backup Scheduler, Async Mirror DR Scheduler, Tiering Scheduler & Dynamic QoS Adjuster**: Handles deterministic $O(1)$ space reclamation, scheduled snapshots/backups, RPO-driven DR replication, and Prometheus metrics export.
* **On DataNodes / OSDs (`OSD` — Data Plane)**:
  * **WAL SyncCoalescer & Metadata Adaptive Batch Flusher**: Coalesces WAL durability barriers and flushes `HybridMetadataStore` + `BitmapAllocator` dirty batches atomically.
  * **PG Manager Tick, Quiet Raft & Incremental Backfill Governor**: Manages PG peering, coalesced heartbeats, and priority-governed recovery/backfill.
  * **Background Scrubber & MVCC Compactor**: Verifies per-block CRC32C checksums (bypassing `ReadCache` in `v1.2.149`) and compacts obsolete MVCC metadata versions.

### Safe Lifecycle & Operational Controls
1. **Tracing & Observability (OpenTelemetry)**: Every spawned background task is instrumented with structured tracing spans (`tracing::info_span!`). All logs, errors, and latency measurements carry Trace ID / Span ID context, allowing operators to pinpoint bottlenecks via Jaeger, Zipkin, or Chrome Trace.
2. **Graceful Shutdown Architecture**: Upon receiving termination signals (`SIGTERM` / `Ctrl+C`), an OSD never terminates abruptly. Using `tokio::select!`, it notifies the Monitor of its orderly departure, rejects new I/O, drains in-flight tasks, forces the Device Flusher to flush RAM cache to disk, and cleanly closes the Write-Ahead Log—ensuring **Zero Data Corruption**.
3. **CPU Core Affinity**: Latency-critical I/O tasks (QUIC networking, block device I/O) are pinned to dedicated CPU cores to preserve cache locality (Shared-Nothing), while lower-priority background tasks (Scrubber, Stats Reporter) run on separate cores so they never contend with the hot path.
4. **Dynamic Configuration**: Operational parameters (GC scan interval, disk flush interval, I/O worker count) can be updated live from the Monitor and pushed to OSDs via `DynamicConfigStore` without restarting services.

---

## 7. Competitive Advantages

To highlight RustStor's strengths, below is a comparison against established SDS solutions:

### 🥊 RustStor vs. Ceph
* **Ceph's Limitations**: Although Ceph is the incumbent SDS platform, its storage engine (BlueStore) and networking stack (TCP/C++) are heavyweight, spawning large numbers of threads that incur heavy context-switching overhead. As a result, Ceph on NVMe frequently becomes CPU-bound well before saturating drive bandwidth, leading to elevated P99 latency spikes.
* **RustStor's Advantage**: Written 100% in Rust (memory-safe, zero memory leaks, zero garbage-collection overhead), RustStor's **Thread-per-Core** and **`io_uring`** architecture eliminates context-switching bottlenecks, delivering multiples of Ceph's IOPS on identical hardware with substantially lower and more predictable latency.

### 🥊 RustStor vs. Vitastor
* **Vitastor's Architectural Trade-offs**: Vitastor is a high-performance SDS leveraging `io_uring` and supporting both async TCP and native RDMA (`libibverbs` / `RDMA-CM`). Its operational stack is split across multiple runtimes—a C++ data plane/client, a Node.js monitor, and an external `etcd` cluster for metadata and configuration—and its multi-socket RDMA deployments require manual NUMA/RSS/RFS tuning.
* **RustStor's Advantage**: Unified 100% in memory-safe **Rust** with a **built-in OpenRaft** control plane (no external `etcd` dependency), a decoupled Management Plane (`MGR`), automated NUMA/PCIe pinning, and a **Dual-Stack RDMA RoCEv2 / QUIC (mTLS)** transport that provides multiplexed, encrypted Ethernet transport out of the box when RDMA fabrics are unavailable.

### 🥊 RustStor vs. Proxy-Based SDS Solutions (e.g., Linstor/DRBD, SPDK-Based Gateways)
* **Proxy SDS Limitations**: Many designs route data traffic through an intermediate gateway or proxy node before reaching storage media. That gateway becomes both a throughput bottleneck and a Single Point of Failure.
* **RustStor's Advantage**: Decentralized **CRUSH-based Map** placement lets RustStor's Smart Client compute the exact target OSD and stream data *directly* to disk. Cluster aggregate bandwidth scales linearly with the number of attached drives, with no intermediate choke points.

---

## 8. Current Release Status (`v1.2.149`) & Forward Direction

**Production Capabilities Implemented & Verified (`v1.2.149` — 244/244 Feature Matrix):**
- **Storage & Reliability**: `RSDISK01` single-disk raw NVMe layout, Two-Phase Stage-Commit WAL, `HybridMetadataStore`, SIMD Reed-Solomon Erasure Coding (`2+1`, `4+2`, `8+4`), `RS64` 64 KiB sub-block compression (LZ4/Zstd), ZNS zone allocator, NVMe passthrough, online FSCK, and Deterministic Simulation Testing (DST).
- **Volumes, Snapshots & DR**: Redo-model snapshots & clones, atomic Multi-Volume Group Snapshots, $O(1)$ `AncestorLineageCache`, snapshot flattening & guard, monotonic OSD lease fencing, per-volume `ChaCha20-256` envelope encryption ($O(1)$ KEK rotation & crypto-shredding), whole-disk `LUKS2` + Vault Transit KMS, and Async Volume Mirroring DR (`rs-mirror`).
- **Transport, Gateways & Operations**: Dual-Stack RDMA RoCEv2 (Two-Sided & One-Sided) + QUIC (mTLS, 0-RTT disabled), Symmetric Fast-Commit, Hedged Reads, Native QEMU (`ruststor://`) & FIO engines, NVMe-oF/TCP (ANA multipathing), VDUSE, NBD, Kubernetes CSI v1.5+, OpenStack Cinder, REST API Gateway, Smart Balancer, Centralized Auto-Healing Scrubber, and Native Cluster Orchestrator (`rsorch`).
- **Qualification**: 15/15 Production Quality Gates passed, `2,355+` consecutive 72h Chaos Soak cycles (`0%` corruption), and 20/20 Linux `netns` split-brain chaos runs passed.

**Forward Engineering Focus:**
- **User-Space SPDK NVMe-oF Target & VDUSE Adaptive Polling**: Further reducing host-side virtualization gateway overhead for OpenStack/KVM VMs.
- **SmartNIC / DPU Offload**: Evaluating hardware DPU acceleration for zero-CPU host virtualization data paths.
