# RustStor Strategic Roadmap

> **Current Release Baseline**: **RustStor `v1.2.149`** (17 modular Rust crates, `0` files > 600 lines workspace-wide, **244 / 244 verified feature matrix**, **15 / 15 production qualification gates passed**).

---

## 1. Delivered & Verified Milestones (`v0.1` → `v1.2.149`)

| Milestone | Status | Core Capabilities & Verification Highlights |
| :--- | :---: | :--- |
| **Phase 0 – VI**<br/>*Storage Core & Consensus* | ✅ Completed | Sharded thread-per-core `io_uring` (`O_DIRECT`, `IOPOLL`, `SQPOLL`, Registered Fixed Buffers), Two-Phase Stage-Commit WAL with `SyncCoalescer`, OpenRaft v0.9 control plane, `rkyv` zero-copy wire format, and 14-stage microsecond write-path tracing. |
| **Phase VII – VIII**<br/>*Deep Observability & Tail-Latency* | ✅ Completed | `MON` / `MGR` architectural decoupling (RFC 112), Active/Standby `rs-mgr`, Prometheus/Grafana exporters, enterprise `rsadmin cluster status` & interactive TUI (`rsadmin top`/`dashboard`), and elimination of WAL flusher tail-latency stalls. |
| **Phase IX**<br/>*Hardware RDMA RoCEv2* | ✅ Verified | Native `libibverbs` RC Queue-Pairs, Two-Sided & One-Sided RDMA (`IBV_WR_RDMA_WRITE_WITH_IMM`), Dekker-safe `AsyncFd` CQ, FIFO backpressure anti-starvation, in-band RDMA heartbeats, graceful drain, and automatic RDMA → QUIC → gRPC circuit-breaker fallback. |
| **Phase X**<br/>*Native Cluster Orchestrator* | ✅ Verified | Declarative Rust orchestrator (`rsorch` / `rsadmin orch`) replacing shell deployment scripts, mTLS `rs-agent`, `rs-device` foreign-disk guard, host maintenance/drain, pre-flight hardware qualification, and 4-wave zero-downtime rolling upgrades. |
| **Phase XI**<br/>*Enterprise Security & Cloud-Native* | ✅ Verified | Fail-closed mTLS (QUIC 0-RTT disabled), HMAC-SHA256 gRPC/REST RBAC, Whole-Disk `LUKS2` + HashiCorp Vault Transit KMS, Per-Volume Envelope Encryption (`ChaCha20-256 + HMAC-SHA256`, $O(1)$ KEK rotation & crypto-shredding), Kubernetes CSI v1.5+ (Kind E2E verified), Redo-Model Snapshots/Clones with $O(1)$ `AncestorLineageCache`, and Linux `netns` split-brain fencing (`20/20` runs, `0%` corruption). |
| **Phase XII – XIII**<br/>*Parity Closure & Hardening* | ✅ Verified | Lock striping, per-block 4 KiB CRC32C checksums, Centralized Auto-Healing Scrubber (`MGR`), Smart PG Upmap Balancer (zero-backfill primary swaps), dynamic `pg_num` split/merge, rack/zone failure domains, CRUSH device classes, full-ratio `ENOSPC` (`85/90/95%`) & pool quota (`EDQUOT`) gates, OSD-direct S3 backup streamer, and OpenAPI 3.1 REST Gateway + Web Dashboard. |
| **Phase XIV**<br/>*Enterprise Data Services & Raw NVMe* | ✅ Verified | Single-Disk Raw NVMe Layout (`RSDISK01`, 0 partitions, 0 filesystems), SIMD Reed-Solomon Erasure Coding (`2+1`, `4+2`, `8+4`) with auto read-repair, `RS64` 64 KiB sub-block inline compression (`LZ4`/`Zstd`, `14.0×–20.5×` RMW speedup), Small-Journal / Big-Redirect, ZNS Zone Allocator (`S32`), `io_uring_cmd` NVMe Passthrough (`S33`), Atomic Multi-Volume Group Snapshots (`V05`), Cross-Cluster Async Volume Mirroring DR (`rs-mirror`), and full **OpenStack Cinder (Replication v2.1) + Native QEMU/Libvirt** integration (`2024.2`–`2026.2`). |
| **Phase XV (`v1.2.0` – `v1.2.149`)**<br/>*Dual-Plane RoCEv2, Waves 10–14 & Soak Qualification* | ✅ Verified | Dual-Plane 25G/100G Hardware RoCEv2 LAG, Waves 10–14 zero-alloc hot-path optimizations (**`326k–394k IOPS`** 4K Read, **`95k–182k IOPS`** 4K `RF=3` Write, **`5.29 GB/s` logical / `16.24 GB/s` raw** 1M Write, **`2.69 GB/s`** `RS(4+2)` EC Read), **15 / 15 Production Qualification Gates**, **`2,355+` consecutive 72h Chaos Soak cycles (`0%` corruption)**, Deterministic Simulation Testing (`DST` for `RCA-050`/`051`), and Scrubber `ReadCache` bypass (`v1.2.149`). |

---

## 2. Forward Engineering Roadmap (`v1.3+` & Beyond)

### Near-Term (`v1.3` — Ultra-Low-Latency Metadata & Virtualization)
- [ ] **Raw NVMe Metadata Engine (`RFC 147` Phase 3)**: Replace the embedded `redb` metadata backend on the ultra-low-latency tier with a custom `io_uring`-native log-structured metadata engine operating directly over the `RSDISK01` `META` region—eliminating B-tree write amplification and compaction jitter.
- [ ] **VDUSE Adaptive Polling**: Add adaptive user-space `avail.idx` spin-polling to `vduse-server` to eliminate KVM VM-Exit latency spikes under high-IOPS virtualized workloads.
- [ ] **NVMe-oF over RDMA Target & Initiator**: Extend the NVMe-oF gateway from `nvme-tcp` to `nvme-rdma` with ANA multipathing for agentless sub-100 µs bare-metal & hypervisor attachment.

### Mid-Term (`v1.4` — Hardware Offload & Extended Ecosystem)
- [ ] **User-Space SPDK NVMe-oF Target**: Optional user-space SPDK target integration for multi-tenant storage gateway nodes targeting `< 15 µs` gateway overhead.
- [ ] **SmartNIC / DPU Offload Evaluation (e.g., NVIDIA BlueField)**: Offload RustStor Smart Client and `virtio-blk` termination directly onto DPU Arm cores for zero-host-CPU virtualization parity with hyperscaler Nitro architectures.
- [ ] **Consistent-Hashing PG Split Optimization**: Reduce data movement during online `pg_num` scaling beyond modulo `fnv1a % pg_num` remapping.

### Long-Term (`v2.0` — Multi-Region Block Resilience & Fleet Scale)
- [ ] **Synchronous Metro-Cluster Replication (Stretch Clusters)**: Witness-monitored zero-RPO synchronous block replication across dual availability zones / campuses.
- [ ] **Multi-Tenant Control Plane Federation**: Global fleet management and cross-cluster telemetry aggregation across multiple independent RustStor block storage clusters.
