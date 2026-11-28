# RustStor `v1.2.138` Bare-Metal Dual-Plane RDMA Saturation & Enterprise Data Services Benchmark

> **Release Baseline**: RustStor `v1.2.138` (Waves 10–14 Hot-Path, Zero-Alloc, Dekker CQ & Tail-Latency Optimizations; architecture parity with `v1.2.149`)  
> **Hardware**: Bare-metal enterprise servers with Dell ISE PS1010 RI 15.36 TB NVMe SSDs and Dual-Plane Broadcom RoCEv2 RDMA (`bnxt_re_bond0` 2×25GbE Public LAG + `bnxt_re_bond1` 2×100GbE Cluster LAG, DCQCN enabled)  
> **Network Normalization**: Hostnames and IP subnets are normalized (`node-1..4`, `203.0.113.0/24` Public, `198.51.100.0/24` Cluster).

---

## 1. Waves 10–14 Hot-Path Engineering Optimizations (`v1.2.134` → `v1.2.138`)

1. **Wave 10 (`v1.2.134`) — Hot-Path Zero-Copy & Lock-Hold Reduction**: Eliminated intermediate heap allocations and redundant buffer copies across `datanode`, `storage`, and `common` wire framing.
2. **Wave 11 (`v1.2.135`) — Raw Metadata Coalescing, RDMA Poller & Gateway Zero-Alloc**: Coalesced multi-frame `RCRC` batches into a single `write_at` + `fdatasync`; replaced `64 KiB` slice copies with `Arc<AlignedBuffer>`; granted `acquire_write_owned` to parity shards in EC (eliminating redundant `ReadFixed` ops on parity writes); removed per-CQE `yield_now()` inside the RDMA poller loop; eliminated per-I/O `Vec` allocations on VDUSE/NBD paths.
3. **Wave 12 (`v1.2.136`) — WAL Eviction, Quorum Accounting & Transport Framing**: Hardened WAL ring eviction, `mem_ring` residency accounting, and zero-copy RPC response paths.
4. **Wave 13 (`v1.2.137`) — RDMA Credit Accounting & Write-Cache Flush**: Closed inflight credit accounting windows and streamlined write-cache barrier flushing.
5. **Wave 14 (`v1.2.138`) — Dekker Wakeup Barrier & Synchronization Hardening**: Closed the Dekker wakeup race in `RdmaCompletionQueue` (`Ordering::SeqCst` between `cq_armed` and CQ poll), synchronized `unquorumed_len` under the shard lock in `ReplicationManager`, stack-allocated Reed-Solomon decode slice tables (`[&[u8]; 32]`), and enforced CRUSH `device_class` filtering.

---

## 2. High-Concurrency Saturation (`v1.2.138`, 3-Node / 6-OSD Dual-Plane RDMA, `WORKERS=16`)

*Topology: 3 bare-metal nodes (`node-1..3`), 6 OSDs (`91.9 TB` raw NVMe), `default_pool` (`RF=3`, `min_size=2`, `256 PGs active+clean`, `compression=none`).*

| Pattern | Block | Workers | Ops | **IOPS (`6 OSDs`)** *(Peak)* | **Logical Bandwidth** | Min µs | Avg µs | **P50 µs** | **P90 µs** | **P99 µs** | **P99.9 µs** | **Max µs** |
|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **seq-write** (`RF=3`) | **4K** | 16 | 200,000 | **93,983** *(99,048)* | **367.12 MB/s** *(386.91)* | 92 | 164.8 | **157** | 206 | **287** *(279)* | 504 | **1,180** |
| **rand-write** (`RF=3`) | **4K** | 16 | 200,000 | **85,392** *(95,657)* | **333.56 MB/s** *(373.66)* | 95 | 185.4 | **176** | 242 | **338** | **459** | **795** |
| **rand-read** | **4K** | 16 | 200,000 | **326,461** | **1,275.24 MB/s (`1.25 GB/s`)** | 29 | 46.3 | **45** | 55 | **66** | **87** | **380** |
| **trim** | **4K** | 16 | 200,000 | **91,617** | **357.88 MB/s** | 79 | 161.7 | **145** | 231 | **370** | **515** | 1,558 |
| **seq-write** (`RF=3`) | **64K** | 16 | 100,000 | **30,940** *(33,365)* | **1,933.75 MB/s** *(2,085.31)* | 249 | 506.9 | 462 | 689 | 1,174 | 2,063 | 7,859 |
| **rand-write** (`RF=3`) | **64K** | 16 | 100,000 | **36,675** | **2,292.16 MB/s (`2.24 GB/s`)** | 243 | 431.6 | 407 | 565 | 848 | 1,212 | 3,637 |
| **rand-read** | **64K** | 16 | 100,000 | **86,068** | **5,379.24 MB/s (`5.25 GB/s`)** | 63 | 181.9 | 119 | 275 | 1,530 | 2,493 | 4,179 |
| **trim** | **64K** | 16 | 100,000 | **112,222** *(131,872)* | **7,013.89 MB/s** *(8.24 GB/s)* | 75 | 138.6 | **131** | 181 | **265** | **370** | **1,533** |

### Key Takeaways (`v1.2.138` on 6 OSDs)
- **`4 KiB` Random Read (`16W`)**: **`326,461 IOPS`** (`54,410 IOPS/OSD`) with **`P99 = 66 µs`**, **`P99.9 = 87 µs`**, and **`Max = 380 µs` (`0.38 ms`)** across 200,000 operations.
- **`4 KiB` Random Write (`16W`, `RF=3`)**: Up to **`95,657 IOPS`** with **`P99 = 338 µs`**, **`P99.9 = 459 µs`**, and **`Max = 795 µs` (`< 0.80 ms`)**.

---

## 3. Multi-Node Cluster-Wide Aggregate Saturation (4-Node / 8-OSD Simultaneous Load)

To remove single-client NIC ceilings (`2×25GbE = 50 Gbps`), `ruststor-bench cluster` was launched simultaneously across all 4 bare-metal nodes (`node-1..4`), each driving its own `4 GiB` striped volume across all 256 PGs and 8 NVMe OSDs over Dual-Plane RoCEv2 RDMA:

| Pattern | Block | Total Workers (`4 Nodes`) | Total Ops | **Aggregate IOPS** | **Aggregate Logical Bandwidth (Raw `RF=3` Traffic)** | Avg µs | **P50 µs** | P90 µs | **P99 µs** | **P99.9 µs** |
|---|---:|:---:|---:|---:|---|---:|---:|---:|---:|---:|
| **seq-write** | **4K** | `4 × 8 = 32` | 200,000 | **144,957** | **566.23 MB/s** (`1.70 GB/s` raw `RF=3`) | 161.7 | **154** | 205 | **289** | **637** |
| **seq-write** | **4K** | `4 × 12 = 48` | 400,000 | **182,277** | **712.03 MB/s** (`2.14 GB/s` raw `RF=3`) | 262.1 | **177** | 390 | 1,377 | 3,057 |
| **rand-write** | **4K** | `4 × 12 = 48` | 400,000 | **103,508** | **404.33 MB/s** (`1.21 GB/s` raw `RF=3`) | 362.4 | **191** | 341 | **756** | 2,496 |
| **rand-read** | **4K** | `4 × 12 = 48` | 1,600,000 | **394,390** | **1,540.58 MB/s (`1.50 GB/s`)** | 86.8 | **63** | 92 | **205** | **285** |
| **trim** | **4K** | `4 × 12 = 48` | 400,000 | **214,344** | **837.29 MB/s** | 161.9 | **146** | 208 | **366** | 1,924 |
| **seq-write** | **64K** | `4 × 12 = 48` | 160,000 | **68,128** | **4,258.02 MB/s (`4.16 GB/s` logical / `12.77 GB/s` raw `RF=3`)** | 537.3 | **415** | 739 | 1,766 | 5,647 |
| **rand-write** | **64K** | `4 × 12 = 48` | 160,000 | **37,639** | **2,352.46 MB/s (`2.30 GB/s` logical / `7.06 GB/s` raw `RF=3`)** | 892.5 | **396** | 721 | 1,627 | 35,371 |
| **rand-read** | **64K** | `4 × 12 = 48` | 240,000 | **107,843** | **6,740.18 MB/s (`6.58 GB/s`)** | 313.0 | **191** | 323 | **428** | 1,356 |
| **trim** | **64K** | `4 × 12 = 48` | 240,000 | **148,732** | **9,295.73 MB/s (`9.08 GB/s`)** | 286.1 | **141** | 187 | **305** | **698** |
| **seq-write** | **1M** | `4 × 8 = 32` | 12,000 | **5,414** | **5,414.33 MB/s (`5.29 GB/s` logical / `16.24 GB/s` raw `RF=3`)** | 5,367.4 | **3,673** | 8,624 | 23,817 | 258,397 |
| **rand-read** | **1M** | `4 × 8 = 32` | 16,000 | **5,872** | **5,871.87 MB/s (`5.73 GB/s`)** | 12,575.0 | **2,162** | 3,079 | 506,273 | 520,724 |

---

## 4. Live Enterprise Data Services Benchmark over Dual-Plane RDMA (`LZ4`, `Zstd`, `RS(4+2)`)

Evaluated from a single client node (`node-1`, `WORKERS=16`) against the live Dual-Plane RoCEv2 cluster (`default_pool` with inline `LZ4` / `Zstd` sub-block `RS64` compression, and `ec_4_2_pool` with SIMD Reed-Solomon `RS(4+2)` Erasure Coding):

| Storage Pool / Policy | Pattern | Block | Workers | Ops | **IOPS** | **Logical Bandwidth** | Min µs | Avg µs | **P50 µs** | P90 µs | **P99 µs** | **P99.9 µs** |
|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|
| **`RF=3` (`compression=none`)** | **rand-read** | **4K** | 16 | 200,000 | **335,146** | **1,309.16 MB/s (`1.28 GB/s`)** | **26** | **43.5** | **40** | **53** | **72** | **210** |
| **`RF=3` + Inline `LZ4`** | **seq-write** | **4K** | 16 | 100,000 | **77,181** | **301.49 MB/s** | 95 | 178.4 | **172** | 236 | **310** | **387** |
| **`RF=3` + Inline `LZ4`** | **rand-read** | **4K** | 16 | 100,000 | **326,438** | **1,275.15 MB/s (`1.25 GB/s`)** | 26 | 44.6 | **42** | 54 | **74** | **214** |
| **`RF=3` + Inline `LZ4`** | **seq-write** | **64K** | 16 | 60,000 | **30,820** | **1,926.28 MB/s (`1.88 GB/s`)** | 267 | 497.7 | **461** | 671 | **1,071** | **1,655** |
| **`RF=3` + Inline `LZ4`** | **rand-read** | **64K** | 16 | 60,000 | **110,970** | **6,935.61 MB/s (`6.77 GB/s`)** | 29 | 137.7 | **109** | 210 | **414** | 2,383 |
| **`RF=3` + Inline `Zstd`** | **seq-write** | **4K** | 16 | 100,000 | **72,598** | **283.59 MB/s** | 97 | 196.6 | **172** | 289 | **513** | **700** |

### Erasure Coding `RS(4+2)` Highlights (`1.5×` Storage Overhead vs. `3.0×` for `RF=3`)
- **Full-Stripe `16 KiB` (`4×4 KiB`) & `64 KiB` (`4×16 KiB`) Writes**: Achieve **`560 µs` / `635 µs` P50 write latency** across 6 OSDs (`4 data + 2 parity`).
- **Full-Stripe `64 KiB` Random Read**: Achieves **`2.69 GB/s`** throughput at **`P50 = 353 µs`**, **`P99 = 667 µs`**.
- **Transport Mode Comparison (`4-Node / 8-OSD`, `64W`):**
  - **RDMA Two-Sided**: `400.5k IOPS` read (`P50 60 µs`, `P99 0.33 ms`), `~100k IOPS` replicated write (`RF=3`).
  - **RDMA One-Sided (`IBV_WR_RDMA_WRITE_WITH_IMM`)**: `384.2k IOPS` read (`P50 58 µs`, `P99 0.69 ms`), `100.4k IOPS` batch-write (`RF=3`).
  - **QUIC (`mTLS`, `0-RTT disabled`)**: `302.1k IOPS` read (`P50 197 µs`, `P99 0.44 ms`), `301.6k IOPS` batch-write (`RF=3`).
