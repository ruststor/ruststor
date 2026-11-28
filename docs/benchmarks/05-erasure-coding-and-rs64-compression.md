# SIMD Reed-Solomon EC (`2+1`, `4+2`, `8+4`) & 64 KiB Sub-Block Framed Compression (`RS64`) Microbenchmark Report

- **Date**: 2026-10-28
- **Verification Command**:
  ```bash
  cd <ruststor-repo> && cargo test -p storage --release --lib ec::tests::test_ec_and_rs64_microbenchmark_throughput -- --nocapture
  ```
- **Related Components**: `S14` (`RS64` 64 KiB Sub-Block Framed Compression) & `S31` (SIMD Reed-Solomon Erasure Coding `RS 2+1`, `4+2`, `8+4`).

---

## 1. SIMD Reed-Solomon Erasure Coding Performance (`S31`)

Measures encoding throughput (`encode_stripe` + `crc32c` computation across all $k+m$ shards) and degraded recovery throughput (`decode_stripe` with $1$ lost data shard or the maximum $m$ simultaneously lost data shards) in `--release` mode (2,000 iterations per profile):

| EC Profile | Shard Size | Stripe Size ($k \times \text{shard}$) | Encode Throughput | Encode Latency / Stripe | Decode Throughput ($1$ OSD Lost) | Decode Throughput (Max $m$ OSDs Lost) |
|---|---|---|---|---|---|---|
| **`EC 2+1`** ($k=2, m=1$) | `4 KiB` (`RSEC` Client) | `8 KiB` | **1,498.2 MiB/s** | `5.21 µs` | **48.4 MiB/s** (`161.33 µs`) | **48.5 MiB/s** (`161.02 µs`, $m=1$) |
| **`EC 4+2`** ($k=4, m=2$) | `4 KiB` (`RSEC` Client) | `16 KiB` | **3,285.1 MiB/s** | `4.76 µs` | **95.1 MiB/s** (`164.29 µs`) | **94.6 MiB/s** (`165.10 µs`, $m=2$) |
| **`EC 8+4`** ($k=8, m=4$) | `4 KiB` (`RSEC` Client) | `32 KiB` | **2,947.9 MiB/s** | `10.60 µs` | **180.4 MiB/s** (`173.21 µs`) | **180.0 MiB/s** (`173.63 µs`, $m=4$) |
| **`EC 2+1`** ($k=2, m=1$) | `64 KiB` | `128 KiB` | **3,588.4 MiB/s** | `34.83 µs` | **642.1 MiB/s** (`194.67 µs`) | **642.0 MiB/s** (`194.71 µs`, $m=1$) |
| **`EC 4+2`** ($k=4, m=2$) | `64 KiB` | `256 KiB` | **3,274.4 MiB/s** | `76.35 µs` | **974.1 MiB/s** (`256.64 µs`) | **960.6 MiB/s** (`260.25 µs`, $m=2$) |
| **`EC 8+4`** ($k=8, m=4$) | `64 KiB` | `512 KiB` | **2,708.9 MiB/s** | `184.58 µs` | **1,326.9 MiB/s** (`376.81 µs`) | **1,294.2 MiB/s** (`386.34 µs`, $m=4$) |

### Technical Observations
- Thanks to contiguous memory allocation (`BytesMut` contiguous slice + SIMD Galois Field `GF(2^16)`), encoding throughput reaches **1.5 – 3.5 GiB/s on a single CPU core**, with a `16 KiB` stripe (`EC 4+2`) encoded in just **`4.76 µs`** (well below network and NVMe latency).
- On the normal read path (Healthy Read — all $k$ data OSDs are `Up` and match `shard_crc32`), the `Client` directly reads and concatenates the $k$ data shards (bypassing Reed-Solomon decoding), triggering `decode_stripe` + **Auto Read-Repair** only when an OSD is `Down` or a `CRC32` bit-rot error is detected.

---

## 2. 64 KiB Sub-Block Framed Compression Performance (`RS64` — `S14`)

Compares **4 KiB partial read (`decompress_range`)** and **4 KiB partial read-modify-write overwrite (`patch_compressed_payload`)** at the midpoint of a `1 MiB` object (`16 x 64 KiB` sub-blocks) against traditional whole-object `1 MiB` decompression/recompression (500 iterations in `--release` mode):

| Algorithm | 4 KiB Read (`RS64 decompress_range`) | 4 KiB Read (Full `1 MiB` Decompression) | Read Speedup | 4 KiB RMW Overwrite (`RS64 patch_compressed_payload`) | 4 KiB RMW Overwrite (Full `1 MiB` Decompress + Recompress) | RMW Speedup |
|---|---|---|---|---|---|---|
| **`LZ4`** (`1 MiB`) | **`4.40 µs`** | `90.25 µs` | **`20.5x` faster** | **`15.38 µs`** | `214.68 µs` | **`14.0x` faster** |
| **`Zstd`** (`1 MiB`) | **`25.00 µs`** | `412.29 µs` | **`16.5x` faster** | **`53.88 µs`** | `835.96 µs` | **`15.5x` faster** |

### Technical Observations
- The `RS64` framed format (`storage/src/compression/sub_block.rs`) reduces CPU amplification from $O(\text{Object Size})$ to $O(64\text{ KiB})$:
  - When reading a `4 KiB` range within a `1 MiB` chunk, `decompress_range` consults the 8-byte/entry offset directory and decompresses only the single `64 KiB` sub-block covering the read range, reducing read latency by **20.5x (LZ4)** and **16.5x (Zstd)**.
  - When performing a `4 KiB` partial overwrite (RMW), `patch_compressed_payload` decompresses and recompresses only the affected `64 KiB` sub-block while copying the remaining 15 `64 KiB` sub-blocks verbatim (zero-recompression byte copy), accelerating RMW by **14.0x (LZ4)** and **15.5x (Zstd)**.
