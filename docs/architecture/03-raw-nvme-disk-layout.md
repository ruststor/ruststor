# Single-Disk Raw OSD Layout (`RSDISK01`) — 0 Partitions, 0 Filesystems

**Status:** Implemented (2026-10-25). Live on all 8 OSDs of `node-1..4`.

## 1. Why

Before this change each OSD disk got a 3-partition GPT (`p1` WAL 20 GiB, `p2` META 20 GiB,
`p3` DATA). That brought three problems:

- META and WAL were fixed at 20 GiB no matter how large the disk was. On a 16 TB disk META
  already needs about 16–18 GiB (§4).
- The OSD was found through `by-partuuid` links that change on every re-partition, plus kernel
  names (`/dev/nvmeXn1`) in the orchestrator spec that can move after a reboot.
- `sgdisk` / `partprobe` / udev had to settle before the OSD could start.

## 2. On-disk format

One whole NVMe namespace, opened through `/dev/disk/by-id/nvme-<model>_<serial>`:

```text
offset 0                 1 MiB                 1 MiB+META            +WAL                     disk end
┌──────────────────────┬──────────────────────┬─────────────────────┬────────────────────────┐
│ RSDISK01 header      │ META region          │ WAL region          │ DATA region            │
│ slot A @0, B @4 KiB  │ RawMetaEngine        │ SegmentPool WAL     │ object extents         │
│                      │ (RSMETA01 @ +0)      │                     │ (RSDATA01 label @ +0)  │
└──────────────────────┴──────────────────────┴─────────────────────┴────────────────────────┘
```

`storage::disk_layout::DiskLayout` — header (4 KiB slot, CRC32C protected, two copies):

| Field | Meaning |
|---|---|
| `magic` / `version` | `RSDISK01` / `1` |
| `osd_id` | Owning OSD. Checked on every start (`check_owner`), so an OSD never opens another OSD's disk. |
| `disk_size` | Disk size when the disk was laid out. The disk must not have shrunk. |
| `meta`, `wal`, `data` | `{offset, len}` of each region, 1 MiB aligned, non-overlapping (`validate`) |
| `uuid` | Random id for this layout |

The layout is **planned once** and then always read back from the header. It is never
recomputed from configuration, so changing `SDS_*` env values later cannot move a region.

### Region sizing (`DiskLayout::plan`)

- **META** = `max(RawMetaLayout::compute(disk).total_meta_bytes × 1.25, SDS_META_REGION_MB)`
- **WAL** = `SDS_WAL_REGION_MB`, otherwise 32 GiB on disks ≥ 1 TiB (`disk/16` on smaller disks)
- **DATA** = the rest

Live result on a Dell PS1010 15.36 TB: META 20 GiB @ 1 MiB, WAL 20 GiB @ 20.0 GiB,
DATA 13.93 TiB @ 40.0 GiB.

## 3. Runtime

- `UringBlockDevice::into_region(base, len)` turns the device into a bounded view of one region.
  - Every read, write, trim and BLKZEROOUT is shifted by `base`.
  - Anything that would cross `len` fails with `InvalidInput` instead of spilling into the
    next region.
  - Code above it (RawMetaEngine, SegmentPool WAL, BitmapAllocator, data label) keeps using
    offsets that start at 0, so none of it changed.
- Each region is opened through its own `UringBlockDevice` (own fd and own `io_uring`
  engine), the same way the three partitions were opened before.
- `datanode::bootstrap::single_disk`:
  - Single-disk mode is selected when `--data-path`, `--meta-path` and `--wal-path` all resolve
    to the same block device.
  - On a blank disk the datanode plans the layout and writes the header.
  - It refuses to plan if the first 2 MiB are not zero and no header is present (foreign or
    legacy data).
  - It refuses to format META if the region holds data without a valid `RSMETA01` superblock.
  - Supports **Whole-Disk LUKS2 Encryption (`dm-crypt`)** transparently (see §3.1).
- The boot WAL (16 MiB), `device_identity.json` and `quic_reset_key` stay in
  `/var/lib/ruststor/osd_<id>/` on the OS disk, as in the GPT layout.

### 3.1 Whole-Disk LUKS2 Encryption (`dm-crypt` + `RSDISK01`)

When at-rest encryption is enabled (`RUSTSTOR_ENCRYPTION_ENABLED=true` via HashiCorp Vault Transit
KMS or keyfile), the single-disk raw layout operates **inside** a single whole-disk LUKS2
`dm-crypt` container:

```text
Physical NVMe Namespace (/dev/disk/by-id/nvme-<model>_<serial>)
┌─────────────────────────────────┬───────────────────────────────────────────────────────────────────────┐
│ LUKS2 Header + Keyslots (~16MiB)│ dm-crypt Encrypted Payload (/dev/mapper/ruststor-osd-<id>)            │
│ Magic: "LUKS\xba\xbe" @ LBA 0   │ AES-256-XTS (512-bit DEK via Vault Transit KMS or Keyfile)            │
└─────────────────────────────────┴───────────────────────────────────────────────────────────────────────┘
                                  │
                                  ▼  Unlocked Block Device: /dev/mapper/ruststor-osd-<id>
                                  ┌──────────────────┬──────────────────┬─────────────────┬───────────────┐
                                  │ RSDISK01 Header  │ META Region      │ WAL Region      │ DATA Region   │
                                  │ Slot A @0, B @4K │ RawMetaEngine    │ SegmentPool WAL │ Object Extents│
                                  │ (1 MiB)          │ (RSMETA01 @ +0)  │                 │ (RSDATA01 @+0)│
                                  └──────────────────┴──────────────────┴─────────────────┴───────────────┘
```

#### Architectural Advantages over 3-Partition GPT + LUKS
1. **100% Full-Disk Confidentiality (`DATA` + `WAL` + `META`)**: Unlike partitioning where only the
   DATA partition might be encrypted or 3 separate `dm-crypt` mappings would be required, placing
   `RSDISK01` inside `/dev/mapper/ruststor-osd-<id>` encrypts object extents (`DATA`), in-flight
   write journals (`WAL`), and `RawMetaEngine` B-tree/snapshot/CRC tables (`META`) under a single
   `dm-crypt` device and a single 512-bit `aes-xts-plain64` key.
2. **Exact Capacity Planning**: `DiskLayout::plan` is executed against the unlocked
   `/dev/mapper/ruststor-osd-<id>` device after `cryptsetup open`, automatically accounting for the
   ~16 MiB outer LUKS2 header so `DATA` never overflows the end of the mapper device.
3. **Two-Phase Zero-Downtime Key Rotation**: `luks_rotate_key` rotates the keyslot on the single
   outer physical device (`/dev/disk/by-id/nvme-...`) without touching `RSDISK01` region offsets.

#### Bootstrap Sequence (`datanode::bootstrap::storage::init_storage`)
1. **Unlock / Format LUKS2**: `device_crypto::prepare_encrypted_device(cfg.data_path, osd_id, enc, format)`
   fetches the DEK from Vault Transit KMS (or keyfile), formats the raw disk with LUKS2 if `--format`
   (or blank), and opens `/dev/mapper/ruststor-osd-<id>` (`effective_data_path`).
2. **Resolve `RSDISK01` on Mapper Device**: `single_disk::layout_for_effective` checks that the
   configured `[data_path, meta_path, wal_path]` point to the same physical `/dev/...` device, then
   reads or plans + writes the `RSDISK01` header at offset `0` of `effective_data_path`
   (`/dev/mapper/ruststor-osd-<id>`).
3. **Device Guard (`check_devices_with_encryption`)**:
   - **Step 1 (Foreign Signature Guard)**: Inspects the unlocked `effective_data_path`
     (`/dev/mapper/ruststor-osd-<id>`) rather than the outer `LUKS\xba\xbe` header on `cfg.data_path`,
     preventing false-positive LUKS rejection while still refusing to start if the unlocked container
     carries a foreign filesystem (`XFS`, `ext4`, `Btrfs`, `GPT`, etc.).
   - **Steps 2 & 3 (Physical Topology & `DeviceIdentity`)**: Verifies physical disk co-location and
     persists `device_identity.json` using the physical `/dev/disk/by-id/...` paths.
4. **Open Bounded Region Views**: `META` (`layout.meta`), `WAL` (`layout.wal`), and `DATA`
   (`layout.data`) each open `/dev/mapper/ruststor-osd-<id>` via `UringBlockDevice::into_region`.

## 4. Is 20 GiB enough for META?

On a 15.36 TB disk, `RawMetaLayout::compute` needs 15.75 GiB:

| Region | Size |
|---|---|
| Bitmap | 0.44 GiB |
| Block CRC | 14.18 GiB |
| Mutation ring | 0.125 GiB |
| Snapshot A + B | 0.5 GiB |
| Journal | 0.5 GiB |

The ×1.25 headroom gives 19.7 GiB, so 20 GiB is used. On a 16 TiB disk the region grows on
its own to about 22.4 GiB. It is no longer fixed by a partition.

> [!NOTE]
> Since RCA 048 the snapshot slot is sized for `disk / 4 MiB` objects: 1.34 GiB on 15.36 TB,
> enough for a disk completely full of 4 MiB objects. The META region is therefore 25 GiB on
> PS1010. If checkpoints ever fail, the journal refuses to wrap over un-checkpointed records
> instead of silently dropping them.

## 5. Operations

```bash
# Prepare (default --layout raw). Always use the by-id path.
rsadmin orch device prepare --host node-1 \
  --path /dev/disk/by-id/nvme-Dell_NVMe_ISE_PS1010_RI_U.2_15.36TB_AID7N0123I0607J5W \
  --osd-id 1 --force
rsadmin orch daemon start osd.1      # first boot plans + writes RSDISK01
```

rs-agent `prepare_raw` runs these steps:

1. Refuses if any other process holds the disk or one of its partitions open (scan of
   `/proc/*/fd`). `--force` does not override this.
2. Zaps GPT, runs `wipefs -a` and `blkdiscard -f`, and zeroes the first 64 MiB.
3. Sets `DATA_PART`, `META_PATH` and `WAL_PART` to the by-id path, and writes
   `SDS_DISK_LAYOUT=raw`, `SDS_WAL_REGION_MB` and `SDS_META_REGION_MB` to the env file.

`rsadmin orch device zap` also clears the 1 MiB header area. `--layout gpt` keeps the old
3-partition layout available.

## 6. Code map

| File | Role |
|---|---|
| `storage/src/disk_layout.rs` | `RSDISK01` header: plan / encode / decode / read / write / owner check |
| `storage/src/uring_device/{mod,io}.rs` | `into_region`, `phys()` bounds-checked offset translation |
| `datanode/src/bootstrap/single_disk.rs` | Mode detection, layout resolution, META-region engine open |
| `datanode/src/bootstrap/{storage,wal}.rs` | DATA / META / WAL opened as region views |
| `rs-agent/src/device_raw.rs` | Whole-disk prepare, `/proc/*/fd` busy check, by-id resolution, env upsert |
| `rsadmin/src/commands/orch/device.rs` | `--layout raw|gpt`; re-binding replaces the OSD's spec device path |
| `common/proto/agent.proto` | `PrepareDeviceRequest.layout` |


## 7. Live benchmark after migration (2026-10-25, 8 OSDs, `WORKERS=4`, `OPS=50000`)

The run was `scripts/bench/run_db_benchmarks.sh` against `default_pool` (RF=3, 256 PGs).
Run 1 ran on freshly discarded disks. Run 3 ran after two full suites plus volume deletes.

| Pattern | Block | Phase 9.5 GPT RDMA IOPS | Raw run 1 RDMA IOPS | Raw run 3 RDMA IOPS / MB/s | Run 3 P50 / P99 / P99.9 / Max µs |
|---|---|---:|---:|---|---|
| seq-write | 4K | 41,792 – 43,484 | 39,294 | **43,664** / 170.6 | 88 / 121 / 169 / 296 |
| rand-write | 4K | 38,003 – 38,900 | 38,158 | **40,079** / 156.6 | 97 / 119 / 133 / 197 |
| rand-read | 4K | 148,436 – 151,081 | 145,704 | 145,244 / 567.4 | 25 / 34 / 38 / 55 |
| trim | 4K | 38,870 – 39,664 | 42,949 | **42,813** / 167.2 | 89 / 127 / 317 / 1,515 |
| seq-write | 8K | 38,072 – 38,950 | 35,326 | **39,684** / 310.0 | 100 / 138 / 176 / 310 |
| rand-write | 8K | 35,463 – 36,017 | 35,152 | **37,424** / 292.4 | 104 / 133 / 148 / 221 |
| rand-read | 8K | 141,659 – 146,639 | 141,352 | 140,674 / 1,099.0 | 26 / 35 / 39 / 70 |
| trim | 8K | 42,597 – 43,261 | 43,916 | **45,091** / 352.3 | 85 / 138 / 1,203 / 1,572 |
| seq-write | 16K | 31,537 – 32,228 | 29,627 | **33,719** / 526.9 | 116 / 163 / 240 / 330 |
| rand-write | 16K | 30,154 – 31,357 | 31,306 | **33,182** / 518.5 | 118 / 148 / 179 / 392 |
| rand-read | 16K | 133,855 – 135,173 | 128,314 | 134,778 / 2,105.9 | 28 / 37 / 41 / 53 |
| trim | 16K | 43,459 | 47,387 | **44,720** / 698.8 | 83 / 184 / 839 / 1,006 |
| seq-write | 64K | 15,921 – 16,173 | 15,613 | **17,398** / 1,087.4 | 219 / 325 / 398 / 689 |
| rand-write | 64K | 16,538 – 17,978 | 17,079 | **19,638** / 1,227.4 | 195 / 265 / 367 / 1,254 |
| rand-read | 64K | 84,989 – 87,903 | 86,061 | 82,951 / 5,184.4 | 44 / 58 / 66 / 82 |
| trim | 64K | 44,503 – 44,574 | 45,118 | **44,599** / 2,787.5 | 82 / 418 / 1,938 / 2,265 |

- **Writes:** equal to or better than the GPT layout. Best results: 64K rand-write at
  1.23 GB/s and 64K seq-write at 1.09 GB/s.
- **Reads:** within run-to-run noise (±3 %).
- **TRIM tail (resolved, RCA 048):**
  - On fresh disks (run 1), TRIM P99.9 was 172–193 µs. After repeated suites (runs 2–3) it
    rose to 0.3–1.9 ms, with Max 1.0–2.3 ms. Phase 9.5 had TRIM P99.9 of 135–162 µs.
  - The region offsets are almost identical to the old partitions (DATA @ 40 GiB in both
    layouts), so the layout itself is unlikely to be the cause. The most likely suspects are
    device-level GC after the whole-disk discard, and background trim GC from volume deletes.
  - **Root cause:** inline `pre_evict_runway` on the trim apply path (`refresh_retain_floor`).
    It was fixed with a deferred floor raise, after which TRIM P99.9 is 149–186 µs.
- **QUIC run 1:** one 4.57 s stall in 4K trim. Cause: the MGR balancer moved PGs on a nearly
  empty cluster, and each move triggers a leader hand-off. The balancer now respects
  `osd_balance_min_cluster_util` (RCA 048).
