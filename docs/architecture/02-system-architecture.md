# RustStor System Overview (`v1.2.149`)

RustStor (`v1.2.149`) is a high-performance distributed block storage system written 100% in **Rust** across 17 modular workspace crates, inspired by the decentralized architecture of Vitastor and Ceph. It is engineered for sub-millisecond tail latency, high IOPS density, strict crash-consistency, and enterprise data services over **Dual-Stack RDMA RoCEv2 & QUIC (mTLS)** networks and **`io_uring`** NVMe storage engines.

---

## High-Level Architecture

RustStor separates responsibilities across five clearly bounded planes:

1. **Monitor Cluster (`MON` — Control Plane, `monitor` crate)**
   - **Role**: Maintains authoritative cluster state (`ClusterMap`, monotonic `epoch`, OSD/Pool/Volume/Snapshot/Group-Snapshot metadata, quotas, device classes, and volume leases).
   - **Consensus**: Uses **OpenRaft v0.9** backed by embedded `redb` log/state-machine stores for strict linearizability and high availability (no external `etcd` required).
   - **Interface**: Tonic gRPC control plane with fail-closed mTLS & HMAC-SHA256 RBAC, plus live `SubscribeClusterMap` push streams.

2. **Manager Plane (`MGR` — Out-of-Quorum Operations, `mgr` crate)**
   - **Role**: Offloads compute-heavy operational tasks from `MON` with Active/Standby lease failover (`mgr/src/lease.rs`).
   - **Subsystems**: Smart PG Upmap Balancer (`balancer.rs`), Centralized Auto-Healing Scrubber Coordinator (`scrubber.rs`), Native Cluster Orchestrator (`orch/`), Async Volume Mirroring DR Scheduler (`mirror_scheduler.rs`), Automated Backup Scheduler (`backup_scheduler.rs`), Tiering Scheduler (`tiering_scheduler.rs`), Snapshot Guard (`snapshot_guard.rs`), Dynamic QoS Adjuster (`qos_adjuster.rs`), GC Coordinator (`gc.rs`), and Prometheus Exporter (`exporter.rs`).

3. **DataNode / OSD (`OSD` — Data Plane, `datanode` & `storage` crates)**
   - **Role**: Persists object data on physical NVMe devices and serves direct client I/O and peer replication.
   - **I/O Engine**: Sharded thread-per-core `io_uring` (`O_DIRECT`, `IOPOLL`, `SQPOLL`, Registered Fixed Buffers) with optional ZNS zone allocation (`storage/src/zns/`) and `io_uring_cmd` NVMe passthrough (`storage/src/nvme.rs`).
   - **Raw Disk Layout (`RSDISK01`)**: One whole NVMe namespace per OSD with zero partitions and zero filesystems (`META`, `WAL`, `DATA` bounded regions), optionally wrapped in whole-disk `LUKS2 / dm-crypt` + HashiCorp Vault Transit KMS.
   - **Durability & Data Services**: Two-Phase Stage-Commit WAL with `SyncCoalescer` and Small-Journal / Big-Redirect, `HybridMetadataStore` (sharded `redb` + two-tier cache + MVCC compaction), per-pool `moka` W-TinyLFU `ReadCache` (bypassed by background scrubbers in `v1.2.149`), sequential prefetcher, per-block 4 KiB CRC32C checksums, `RS64` 64 KiB sub-block inline compression (LZ4/Zstd), and SIMD Reed-Solomon Erasure Coding (`2+1`, `4+2`, `8+4`).

4. **Smart Client & Storage Gateways (`client`, `vduse-server`, `nbd-server`, `tools/nvme-gateway`, `gateway-controller`, `csi-driver`, `openstack-cinder-driver`, `tools/qemu`, `tools/fio`, `api-gateway`)**
   - **Role**: Stateless client library and zero-alloc gateways translating block protocols directly into cluster object I/O.
   - **Placement & Caching**: Deterministic CRUSH placement with failure-domain (host/rack/zone) and device-class filtering, `pg_upmap` overrides, and $O(1)$ `AncestorLineageCache` (`client/src/lineage_cache.rs`) for deep snapshot/clone chains.
   - **Client Data Features**: Direct Primary I/O, optional **Symmetric Fast-Commit** (`client/src/fast_commit.rs`), **Lease-Backed Follower & Hedged Reads** (`client/src/io_read.rs`), client-side EC stripe I/O (`client/src/ec_io/`), CoW copy-up (`client/src/copy_up.rs`), and transparent **Per-Volume Envelope Encryption (`ChaCha20-256 + HMAC-SHA256`)** with $O(1)$ KEK rotation.

5. **Native Cluster Orchestrator & Tooling (`rsadmin`, `rs-agent`, `rs-device`, `rs-maptool`, `ruststor-bench`)**
   - **Role**: Day-1/Day-2 bare-metal deployment, device inventory & foreign-disk guarding (`rs-device`), mTLS host agents (`rs-agent`), 4-wave zero-downtime rolling upgrades, interactive TUI dashboards (`rsadmin top`/`dashboard`), offline WAL/metadata inspection, and benchmarking (`ruststor-bench`).

---

## Key Design Principles

1. **Deterministic Placement & Linear Scalability**: Clients compute object-to-PG-to-OSD mappings locally from the cached `ClusterMap` (FNV1a → PG → CRUSH + `pg_upmap`), eliminating metadata proxy bottlenecks.
2. **Zero-Copy Wire & Buffer Paths**: Uses `rkyv` zero-copy deserialization, pre-registered `io_uring` fixed buffers, and pre-registered RDMA memory regions (`AlignedBuffer`) to minimize CPU cycles and eliminate tail-latency spikes.
3. **Strict Crash-Consistency & Split-Brain Safety**: Enforces Two-Phase Stage-Commit WAL ordering, hardware FUA/sync barriers, monotonic PG & Volume lease fencing, and verified failover (`15/15` production qualification gates, `2,355+` soak chaos cycles, `20/20` Linux `netns` split-brain runs, and Deterministic Simulation Testing).
4. **Security-by-Default**: Fail-closed mTLS across Control/Data planes (QUIC 0-RTT disabled to prevent write replay attacks), HMAC-SHA256 RBAC on gRPC and REST APIs, whole-disk LUKS2/Vault KMS, and per-volume envelope encryption.

---

## Network Protocol Stack

| Component Interface | Transport Protocol | Serialization / Security |
| :--- | :--- | :--- |
| Client / `rsadmin` / `MGR` ↔ `MON` | gRPC (HTTP/2 over TLS) | Protocol Buffers · mTLS + HMAC-SHA256 RBAC |
| `MON` → `OSD` / Client (Map Updates) | gRPC Push Stream (`SubscribeClusterMap`) | Protocol Buffers · Monotonic Epoch |
| Client ↔ `OSD` (Data Path) | **RDMA RoCEv2** (Two-Sided / One-Sided `IBV_WR_RDMA_WRITE_WITH_IMM`) or **QUIC** | **`rkyv` Zero-Copy** · mTLS (0-RTT disabled) · End-to-End CRC |
| `OSD` ↔ `OSD` (Replication & Backfill) | **RDMA RoCEv2** (Cluster Plane) with automatic **QUIC** / gRPC fallback | **`rkyv` Zero-Copy** · In-Band RDMA Heartbeats · Circuit Breaker |
| `MGR` (`rsorch`) ↔ `rs-agent` | gRPC over mTLS | Protocol Buffers · Mutual TLS |
| `api-gateway` ↔ External Operators | HTTP/1.1 / HTTP/2 REST + OpenAPI 3.1 | JSON · Bearer HMAC / Basic Auth + Token-Bucket Rate Limiting |
