<div align="center">

<img src="assets/branding/ruststor-icon-512.png" width="96" height="96" alt="RustStor Icon" />

# `ruststor`

**Block Storage. Never Blocked.**

**Ultra-High-Performance Distributed Block Storage Written in 100% Rust for Databases, OpenStack, Kubernetes & Enterprise Cloud**

*Dual-Stack RDMA RoCEv2 & QUIC · `io_uring` Raw NVMe (`RSDISK01`) · OpenRaft Consensus · O(1) Snapshot Lineage · SIMD EC & `RS64` Compression · Native QEMU / Cinder / CSI*

<br/>

<a href="https://ruststor.com"><img src="https://img.shields.io/badge/website-ruststor.com-f97316" height="20" alt="Website"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-All%20Rights%20Reserved-e05d44" height="20" alt="License"></a>
<a href="ROADMAP.md"><img src="https://img.shields.io/badge/release-Architecture%20%26%20Benchmarks%20Preview-007ec6" height="20" alt="Status"></a>
<a href="docs/architecture/02-system-architecture.md"><img src="https://img.shields.io/badge/language-100%25%20Rust-e4572e?logo=rust&logoColor=white" height="20" alt="Language"></a>

<a href="docs/architecture/03-raw-nvme-disk-layout.md"><img src="https://img.shields.io/badge/platform-Linux%20x86__64%20(Kernel%206.1%2B)-007ec6?logo=linux&logoColor=white" height="20" alt="Platform"></a>
<a href="docs/architecture/02-system-architecture.md"><img src="https://img.shields.io/badge/k8s-CSI%20v1.9-326ce5?logo=kubernetes&logoColor=white" height="20" alt="Kubernetes CSI"></a>
<a href="docs/architecture/05-rdma-rocev2-and-numa.md"><img src="https://img.shields.io/badge/transport-RoCEv2%20%2F%20QUIC-007ec6" height="20" alt="Transport"></a>
<a href="docs/architecture/10-openstack-integration.md"><img src="https://img.shields.io/badge/protocols-QEMU%20%7C%20NVMe--oF%20%7C%20VDUSE%20%7C%20NBD-4c1" height="20" alt="Protocols"></a>

</div>

---

> **Proprietary Notice:** This repository publishes the official **Architecture Documentation** and **Benchmark Reports** for `ruststor` (`v1.2.149`). The software source code is proprietary (**All Rights Reserved**) and is not released under an open-source license. See [`LICENSE`](LICENSE) for full legal terms.

---

## Overview

**RustStor** is a distributed, sharded Software-Defined Storage (SDS) engine engineered from the ground up in **Rust**. Designed for latency-sensitive block storage workloads (databases, virtualization, cloud infrastructure, and Kubernetes), RustStor combines a thread-per-core `io_uring` storage engine, zero-copy `rkyv` serialization, and a **Dual-Stack RDMA RoCEv2 / QUIC** data plane to deliver sub-millisecond tail latency with strong crash-consistency guarantees.

### Key Architectural Pillars

| Layer | Design Highlights |
| :--- | :--- |
| **Control Plane (`MON` / `MGR`)** | OpenRaft consensus quorum for ClusterMap & Epoch management; decoupled Management Plane (`MGR`) for Smart PG Balancer, Dynamic Upmap, Auto-Healing Scrubber, and Native Cluster Orchestrator. |
| **Data Plane (`OSD` / DataNode)** | Thread-per-core sharded `io_uring` (`O_DIRECT`, `IOPOLL`, `SQPOLL`, NVMe passthrough & ZNS allocator), single-disk raw NVMe layout (`RSDISK01`, zero filesystem/partition overhead), Two-Phase Stage-Commit WAL with Big-Redirect, Hybrid In-Memory/MVCC metadata store, and per-pool `moka` W-TinyLFU `ReadCache` with scrubber bypass. |
| **Network Transport** | Dual-Stack **RDMA RoCEv2** (`ibverbs` RC queue-pairs, Two-Sided & One-Sided `IBV_WR_RDMA_WRITE_WITH_IMM`, Dekker-safe `AsyncFd` CQ, NUMA affinity) and **QUIC (mTLS, 0-RTT disabled for replay safety)**; zero-copy `rkyv` wire format; optional runtime **Symmetric Fast-Quorum (`fast_commit`)** and **Hedged Reads**. |
| **Data Protection & Efficiency** | Multi-way Replication (`RF=2/3`), SIMD Reed-Solomon Erasure Coding (`2+1`, `4+2`, `8+4`) with auto read-repair, per-block 4 KiB CRC32C checksums + continuous auto-healing scrubber, 64 KiB sub-block inline compression (`RS64` LZ4/Zstd), **Per-Volume Envelope Encryption (`ChaCha20-256 + HMAC-SHA256`, $O(1)$ KEK rotation & crypto-shredding)**, and **Whole-Disk `LUKS2 / dm-crypt` + Vault Transit KMS**. |
| **Snapshots, Clones & DR** | Redo-model snapshots, clones, and **atomic Multi-Volume Group Snapshots** with $O(1)$ `AncestorLineageCache`, monotonic OSD volume lease fencing, online resize & TRIM/DISCARD, `ENOSPC` full-ratio & `EDQUOT` pool quota enforcement, and cross-cluster **Async Volume Mirroring DR (`rs-mirror`)**. |
| **Access Protocols & Ecosystem** | Native **QEMU/KVM** block driver (`libclient.so` async coroutine AIO), full **OpenStack Cinder** driver (Glance $O(1)$ fast-clone, live migration, multi-attach, consistency groups, storage-assisted migration/S3 backup, Cinder Replication v2.1 DR), **Kubernetes CSI v1.9**, **NVMe-oF/TCP** with Linux ANA multipathing, **VDUSE**, **NBD**, and native **FIO** IO engine. |

---

## High-Level Architecture

```text
                       +--------------------------------------------------------+
                       |                   CLIENT APPLICATIONS                  |
                       |   (QEMU/KVM Native, OpenStack Cinder, Kubernetes CSI)  |
                       +----------+------------------+------------------+-------+
                                  |                  |                  |
                          Native C-ABI /     VIRTIO-BLK (VDUSE)     NVMe-oF (ANA)
                            libclient.so         / NBD Socket         Multipath
                                  |                  |                  |
                       +----------v------------------v------------------v-------+
                       |             SMART CLIENT & GATEWAY LAYER               |
                       |      (Deterministic Placement · Volume Fencing)        |
                       +-----------------------------+--------------------------+
                                                     |
               Control & Metadata (gRPC / Raft)      |     Zero-Copy Data Plane (rkyv)
                                                     |     Dual-Stack: RDMA RoCEv2 & QUIC
                                                     |
      +----------------------------------------------+----------------------------------------------+
      |                                                                                             |
      v                                                                                             v
+------------------------------+                                            +------------------------------+
|        CONTROL PLANE         |                                            |          DATA PLANE          |
|    (Monitor Cluster & MGR)   |                                            |    (DataNode / OSD Daemon)   |
+------------------------------+                                            +------------------------------+
| * OpenRaft Consensus Quorum  |                                            | * Thread-per-Core Shards     |
| * Epoch & OSDMap / PGMap     |<------- Heartbeats & Epoch Fencing --------| * io_uring Kernel-Bypass     |
| * Monotonic Leader Leases    |                                            | * Two-Phase Stage-Commit WAL |
| * Smart PG Balancer & MGR    |                                            | * Raw NVMe Layout (RSDISK01) |
| * Scrubber & Native Orch     |                                            | * Parallel Quorum Replication|
+------------------------------+                                            +------------------------------+
```

---

## Live Cluster Status Output (`rsadmin cluster status`)

```text
$ rsadmin cluster status
  cluster:
    id:     7c9e6679-7425-40de-944b-e07fc1f90ae7
    health: HEALTH_OK
            [OK] cluster is fully operational and healthy

  services:
    mon: 3 daemons, quorum leader mon.1 (203.0.113.11:6001), followers mon.2, mon.3 (epoch 1428)
    mgr: rs-mgr-1(active, since 14d), standbys: rs-mgr-2, rs-mgr-3 [203.0.113.11:8081, pid 11054]
         modules: balancer: on (upmap, score: 0.000), prometheus: on (203.0.113.11:8081), scrub: active, crash: on
    osd: 8 osds: 8 up, 8 in (100% Dell ISE PS1010 RI U.2)
         transport (public  203.0.113.0/24): 8 rdma, 0 quic (client & control path)
         transport (cluster 198.51.100.0/24): 8 rdma, 0 quic (replication & recovery path, auto fallback ready)
         hosts: 203.0.113.11/198.51.100.11 (2 osds), 203.0.113.12/198.51.100.12 (2 osds), 203.0.113.13/198.51.100.13 (2 osds), 203.0.113.14/198.51.100.14 (2 osds)
    gateways:
         vduse: 4 active | nbd: 2 active | nvme-gw: 2 active

  data:
    pools:   2 pools (default_pool: RF=3, min_size=2; ec_4_2_pool: RF=6, min_size=4), 384 pgs
    objects: 1,248,640 objects, 4.76 TiB logical (12.14 TiB raw allocated)
    usage:   12.14 TiB used, 110.74 TiB / 122.88 TiB avail (9.88% full)
    pgs:     384 active+clean

  io:
    client:          1.28 GiB/s rd, 386.9 MiB/s wr, 326461 op/s rd, 99048 op/s wr (lat p50: <100µs, p99: 100-500µs since OSD start)
    public_network:  412.4 MiB/s rx, 1.31 GiB/s tx (203.0.113.0/24, total: 18.4 TiB rx / 64.2 TiB tx)
    cluster_network: 794.1 MiB/s rx, 796.3 MiB/s tx (198.51.100.0/24, total: 37.9 TiB rx / 38.1 TiB tx)

  workers:
    balancer:   active (pg_upmap evaluation active, mode: upmap, score: 0.000)
    scrubber:   active (1248640 scrubbed, 0 repaired, rate: 285 obj/s | 1.1 GiB/s)
    gc:         active (epoch 94, queue 0 items, 8/8 osds synced, 14820 chunks reclaimed)
    reconciler: active (peering & CRUSH placement sweep, 384/384 PGs clean, 12 upmap)
    backfill:   active (priority recovery governor, 0/16 slots active, 0 degraded objects)
    flusher:    active (deferred direct I/O cache, WAL 1.2 GiB / 64.0 GiB [1.9%], queue 0 PGs)
    governor:   active (memory cache bounds, RSS 13.2 GiB / 64.0 GiB [20.6%])
    mesh:       active (public: 8 rdma / 0 quic | cluster: 8 rdma / 0 quic osds, 0 fallbacks)
```

*(More CLI outputs—including live recovery/backfill ETA, `rsadmin ps`, `rsadmin df`, and `rsadmin balancer status`—are available in [`docs/architecture/11-cli-and-observability-outputs.md`](docs/architecture/11-cli-and-observability-outputs.md).)*

---

## Verified Performance & Qualification Highlights

All figures below come from internal physical-cluster benchmarks and automated qualification suites (detailed reports are published under `docs/benchmarks/` and `docs/qualification/`):

- **Latest `v1.2.138` (Waves 10–14) Bare-Metal Dual-Plane RDMA RoCEv2 (3-Node / 6-OSD NVMe Gen5, `RF=3`, `WORKERS=16`):**
  - `4 KiB` Rand-Read: **`326,461 IOPS` (`1.25 GB/s`)** · **P50 `45 µs`** · **P99 `66 µs`** · **P99.9 `87 µs`** · **Max `380 µs`**
  - `4 KiB` Seq-Write (`RF=3`): **`99,048 IOPS`** · **P50 `157 µs`** · **P99 `279 µs`**
  - `4 KiB` Rand-Write (`RF=3`): **`95,657 IOPS`** · **P50 `176 µs`** · **P99 `338 µs`** · **P99.9 `459 µs`**
  - `64 KiB` TRIM: **`131,872 IOPS` (`8.24 GB/s`)** · **P50 `131 µs`** · **P99 `265 µs`**
- **Multi-Node Cluster-Wide Aggregate Saturation (4-Node / 8-OSD Dual-Plane RoCEv2, `RF=3`, `48W`):**
  - `4 KiB` Rand-Read: **`394,390 IOPS` (`1.50 GB/s`)** · **P50 `63 µs`** · **P99 `205 µs`** · **P99.9 `285 µs`**
  - `4 KiB` Seq-Write (`RF=3`): **`182,277 IOPS`** (`2.14 GB/s` raw `RF=3`) · **P50 `177 µs`**
  - `64 KiB` Rand-Read: **`107,843 IOPS` (`6.58 GB/s`)** · `64 KiB` Seq-Write: **`4.16 GB/s` logical (`12.77 GB/s` raw `RF=3`)**
  - `1 MiB` Seq-Write: **`5.29 GB/s` logical (`16.24 GB/s` raw `RF=3`)** · `1 MiB` Rand-Read: **`5.73 GB/s`**
- **Single-Thread `Q1T1` Latency (3-Node / 6-OSD NVMe Gen5 RoCEv2, `4 KiB` Volume Mode):**
  - RDMA `Q1T1` Read: **`21,861 IOPS`** · **P50 `25 µs`** · **P99 `155 µs`**
  - RDMA `Q1T1` Write (`RF=3`): **`4,667 IOPS`** · **P50 `199 µs`** · **P99 `389 µs`**
- **Live Enterprise Data Services over Dual-Plane RDMA (`16W`):**
  - Inline **LZ4** (`RF=3`): `4 KiB` Rand-Read **`326,438 IOPS`** (`P50 42 µs`), `64 KiB` Rand-Read **`6.77 GB/s`**, `4 KiB` Seq-Write **`77,181 IOPS`** (`P50 172 µs`)
  - **Erasure Coding `RS(4+2)`** (`1.5×` overhead): `64 KiB` Full-Stripe Read **`2.69 GB/s`** (`P50 353 µs`, `P99 667 µs`), `16 KiB`/`64 KiB` Full-Stripe Write **`P50 560–635 µs`**
  - **SIMD EC & `RS64` Microbenchmarks:** `1.5 – 3.5 GiB/s` (`1,498 – 3,588 MiB/s`) single-core encode; **`14.0x – 20.5x`** faster 4 KiB partial read/RMW vs whole-chunk compression
- **Resilience & Production Qualification (`v1.2.139` – `v1.2.149`):**
  - **15 / 15 Production Quality Gates Passed** + **`2,355+` consecutive 72h Chaos Soak cycles** (`0%` corruption, `0` panics, `p50 = 5s` PG convergence)
  - **20 / 20 Linux `netns` Split-Brain & Network Partition Chaos Runs** passed with **0% data corruption** + **Deterministic Simulation Testing (DST)** regression coverage (`RCA-050`/`051`)

---

## Published Documentation Index

> *Note: Network addresses and hostnames in published reports have been normalized to RFC 5737 documentation ranges (`192.0.2.x`, `198.51.100.x`, `203.0.113.x`) and generic node identifiers (`node-1..4`).*

### 1. Architecture (`docs/architecture/`)
| # | Document | Scope |
| :---: | :--- | :--- |
| `01` | [Executive Architecture Overview](docs/architecture/01-executive-overview.md) | High-level system architecture, data path flows (Direct Cache Read, Inline Parallel Write), and Mermaid diagrams |
| `02` | [System Overview & Protocol Stack](docs/architecture/02-system-architecture.md) | Core components (`MON`, `OSD`, `Client`), deterministic placement, `rkyv` zero-copy wire stack |
| `03` | [Single-Disk Raw NVMe Layout (`RSDISK01`)](docs/architecture/03-raw-nvme-disk-layout.md) | Zero-partition, zero-filesystem raw NVMe layout (`META` / `WAL` / `DATA` bounded `io_uring` regions) |
| `04` | [Hybrid Metadata Subsystem](docs/architecture/04-hybrid-metadata-store.md) | Two-tier in-memory/MVCC metadata engine, lock-free concurrency, and adaptive batching flusher |
| `05` | [RDMA RoCEv2 & NUMA Affinity Architecture](docs/architecture/05-rdma-rocev2-and-numa.md) | Kernel-bypass `ibverbs` RC queue-pairs, pre-registered DMA buffer pools, and PCIe/NUMA core pinning |
| `06` | [MON & MGR Plane Decoupling](docs/architecture/06-mon-mgr-control-plane.md) | Separation of OpenRaft Consensus Plane (`MON`) and Management Plane (`MGR`: Balancer, Scrubber, Telemetry) |
| `07` | [OSD Replication Subsystem](docs/architecture/07-quorum-replication.md) | Quorum replication data flow, concurrency model, and fault-tolerance semantics |
| `08` | [Volume Management Architecture](docs/architecture/08-volume-management-and-encryption.md) | Centralized volume metadata, `O_DIRECT` allocation, $O(1)$ GC, and per-volume `ChaCha20-256` envelope encryption |
| `09` | [Snapshot, Clone & $O(1)$ Ancestor Lineage Architecture](docs/architecture/09-snapshots-clones-and-lineage-cache.md) | Redo-model snapshots/clones, chain depth limits & lease-fenced rollback, $O(1)$ `AncestorLineageCache` (`8.1x–15.2x` speedup at $D=16$), atomic Group Snapshots & Async DR Mirroring |
| `10` | [OpenStack Integration & Cinder Feature Matrix](docs/architecture/10-openstack-integration.md) | Dual-mode Native QEMU/Libvirt (`dlopen` `libclient.so`, OpenStack `2024.2`–`2026.2`) & NVMe-oF ANA, Glance $O(1)$ fast-clone, live migration, multi-attach, consistency groups, storage-assisted migration/backup, and Cinder Replication v2.1 DR |
| `11` | [CLI & Real-Time Observability Outputs (`rsadmin`)](docs/architecture/11-cli-and-observability-outputs.md) | Authentic terminal outputs for `rsadmin cluster status` (healthy & recovery/ETA views), `rsadmin ps`, `rsadmin df`, and `rsadmin balancer status` |

### 2. Benchmarks & Performance Analysis (`docs/benchmarks/`)
| # | Document | Scope |
| :---: | :--- | :--- |
| `01` | [Cluster Saturation & Enterprise Data Services (`v1.2.138`)](docs/benchmarks/01-cluster-saturation-and-data-services.md) | Latest Waves 10–14 bare-metal results (`326k–394k IOPS` 4K read, `182k IOPS` 4K `RF=3` write, `5.29 GB/s` logical / `16.24 GB/s` raw `1M` write, live `LZ4`/`Zstd`/`RS(4+2)` EC) |
| `02` | [RDMA RoCEv2 vs. QUIC Latency Comparison](docs/benchmarks/02-rdma-vs-quic-latency.md) | Bare-metal 3-node / 6-OSD NVMe Gen5 100GbE comparison: QUIC vs. RDMA RoCEv2 (`P50 25 µs` read, `P50 199 µs` RF=3 write) |
| `03` | [Write-Path Latency Optimization & Quorum Decoupling](docs/benchmarks/03-write-path-latency-optimization.md) | Micro-stage write latency decomposition, decoupled replication runtime, spin fast-path, and NUMA CPU partitioning |
| `04` | [`io_uring` Block & WAL Engine Benchmarks](docs/benchmarks/04-io-uring-block-and-wal-engine.md) | Direct `io_uring` FIO JSON+ audit, `NvmeDevice` block engine (`50k IOPS` 4K, `2.83 GB/s` 1M), and WAL queue-depth scaling |
| `05` | [SIMD Reed-Solomon EC & `RS64` Compression Microbenchmarks](docs/benchmarks/05-erasure-coding-and-rs64-compression.md) | `EC 2+1 / 4+2 / 8+4` (`1.5–3.5 GiB/s` single-core encode) and 64 KiB sub-block compression (`14.0x–20.5x` partial read/RMW speedup) |
| `06` | [QEMU/KVM Native Block Driver & Database VM Benchmarks](docs/benchmarks/06-qemu-vm-and-database-workloads.md) | Native `ruststor://` C-ABI async coroutine AIO (`6.35x–7.27x` speedup vs. sync FFI) and KVM DB workload analysis |
| `07` | [Comparison vs. Vitastor, Ceph, LINBIT, DAOS & Enterprise SAN](docs/benchmarks/07-sds-and-enterprise-san-comparison.md) | Theoretical latency model & architectural matrix against major SDS platforms and hardware SAN arrays |

### 3. Production Qualification (`docs/qualification/`)
| # | Document | Scope |
| :---: | :--- | :--- |
| `01` | [15-Gate Production Qualification & 72h Chaos Soak Report](docs/qualification/01-production-qualification-and-soak.md) | Full 15/15 gate pass on bare-metal RDMA cluster: multi-layer failover, resource drift analysis, and `2,355+` consecutive chaos cycles (`0%` corruption) |
| `02` | [P0 Network Partition & Split-Brain Resilience](docs/qualification/02-network-partition-and-split-brain.md) | Linux `netns` partition isolation, Two-Phase Stage-Commit quorum fencing (`20/20` runs, `0%` flakiness, `0%` dirty write leaks) |

### 4. Technical Presentations & Roadmap
| # | Document | Scope |
| :---: | :--- | :--- |
| `01` | [Master Technical Presentation & Architecture Syllabus](docs/presentations/01-technical-architecture-deck.md) | Comprehensive 4-session technical deck covering Storage Core, Data Path/OpenStack Tuning, P99 Incident Engineering, and Hyperscaler Comparison |
| — | [Strategic Roadmap (`ROADMAP.md`)](ROADMAP.md) | Delivered milestones (`v0.1` → `v1.2.149`) and forward engineering roadmap (`v1.3+` Raw NVMe Metadata Engine, VDUSE Adaptive Polling, NVMe-RDMA, SPDK, DPU Offload, Metro DR) |

### 5. Companion Open-Source Ecosystem (`github.com/ruststor`)
| Repository | License | Scope |
| :--- | :--- | :--- |
| [**`ruststor/cinder-driver`**](https://github.com/ruststor/cinder-driver) | `Apache-2.0` | Official OpenStack Cinder Volume Driver (Native QEMU `ruststor://`, NVMe-oF/TCP ANA multipath, Glance O(1) fast-clone, S3 backup, Cinder Replication v2.1 DR) |
| [**`ruststor/kvm-integration`**](https://github.com/ruststor/kvm-integration) | `GPL-2.0+` / `LGPL-2.1+` / `Apache-2.0` | Native QEMU `ruststor://` block driver, Libvirt protocol patch, OpenStack Nova & Glance drivers, public C-ABI header, and Ubuntu/UCA `.deb` packaging Dockerfiles |
| [**`ruststor/fio-engine`**](https://github.com/ruststor/fio-engine) | `GPL-2.0` / `Apache-2.0` | Native async volume-aware FIO IO engine (`fio_ruststor.so`) and reproducible benchmark job profiles (`q1t1`, `4k`, `16k` OLTP) |
| [**`ruststor/deploy`**](https://github.com/ruststor/deploy) | `Apache-2.0` | Production observability stack (Prometheus scrape configs, alert rules, 6 Grafana dashboards, Docker Compose) and declarative `rsorch` cluster specifications |

---

## License & Commercial Inquiries

**Copyright © 2026 HoanNV (RustStor). All Rights Reserved.**

- All documentation, diagrams, and benchmark reports in this repository are protected under [`LICENSE`](LICENSE) (**All Rights Reserved**). Viewing on GitHub is permitted for informational and evaluation purposes only; unauthorized copying, redistribution, modification, or commercial use is prohibited.
- **RustStor source code is proprietary** and is not distributed under an open-source license.
- For **enterprise evaluation, Proof-of-Concept (POC) deployments, technical architecture briefings, or commercial licensing**, please contact: **contact@ruststor.com**.
