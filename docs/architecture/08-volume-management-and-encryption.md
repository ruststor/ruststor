# Centralized Volume Management (Vitastor-style Architecture)

## Overview
RustStor manages Virtual Disks (Volumes) utilizing a **Centralized Metadata Architecture** heavily inspired by Vitastor. Instead of storing volume information distributively on OSDs (like Ceph RBD), RustStor leverages the central **Monitor Node's Raft Consensus** to manage volume directories.

### Why Centralized?
- **Speed**: Volume metadata lookups (`GetVolume`, `ListVolumes`) happen directly in the Monitor's RAM (`ClusterMap`), achieving sub-microsecond latency.
- **Strict Consistency (ACID)**: Using Raft eliminates all distributed race conditions. Two clients creating the same volume simultaneously are strictly serialized, preventing ghost volumes or split-brain.
- **Simplicity**: No need for complex distributed locking, Object Map (OMAP) dependencies, or watchers on the OSDs.

## Stripe Size Optimization
A volume is striped into fixed-size data chunks across the storage cluster. 

- **Default Stripe Size (`4MB`)**: Optimal for general network-attached storage. It strikes a good balance between network efficiency (fewer gRPC overheads) and distributed parallelism.
- **`io_uring` and NVMe Optimization (`128KB` - `1MB`)**: If the storage backend heavily utilizes `io_uring` with NVMe drives, smaller stripe sizes like `128KB` or `1MB` are often more effective. `io_uring` thrives on high queue depths and asynchronous block dispatching. Smaller stripes spread 4K random IOPS far more evenly across multiple OSDs, preventing single-node bottlenecks while `io_uring` ensures there is no syscall overhead.

*Note: You can customize this during creation via `rsadmin volume create --stripe-size <size>`.*

## Storage Engine Allocation Architecture (Vitastor-inspired)

RustStor utilizes a highly optimized Storage Engine modeled after Ceph BlueStore and Vitastor, specifically designed to eliminate synchronous I/O bottlenecks during chunk allocation.

### In-Memory Bitmap Allocator
Instead of writing block allocation metadata synchronously to the disk, the **BitmapAllocator** stores and modifies its chunk states entirely in RAM. 
- **Zero-Wait I/O**: When an I/O request hits a new block, the `BitmapAllocator` finds free space and maps the extent in mere nanoseconds without triggering a locking `fsync`.
- **Dirty Queue**: Dirtied chunks are tracked in a fast, asynchronous queue.

### Atomic Group Commit (Batched Flush)
To guarantee Crash-Consistency and ACID compliance, the dirty chunks from the Allocator are combined with the Object Metadata updates in the **HybridMetadataStore**.
- A background worker periodically sweeps the dirty queues.
- It opens a single `redb` write transaction, bundles thousands of Metadata and Allocator updates together, and calls a single `commit()` (fsync).
- **Result**: Even at an extreme block count (e.g., 128KB stripes generating 81,920 chunks for 10GB), RustStor avoids the catastrophic latency of serialized `fsyncs`, unlocking the maximum IOPS potential of the underlying NVMe/SSD via `io_uring`.

### Direct I/O (`O_DIRECT`) with RMW Fallback

RustStor opens `UringBlockDevice` with `O_DIRECT` so that all `io_uring` requests hit the physical storage sectors (NVMe/SSD) directly, completely bypassing the Linux kernel Page Cache. This design solves two critical issues:

1. **Eliminating Page Cache Overhead**: Routing I/O through the Page Cache forces extra memory copies between user-space and kernel-space on every operation, wasting CPU cycles and inflating latency—especially under high-concurrency `io_uring` workloads.
2. **Eliminating Alignment Corruption (`0xCC`)**: `O_DIRECT` strictly requires that **both the file offset and buffer length be multiples of 4096 bytes (4KB)**. Previously, unaligned WAL writes or partial I/O requests violated this constraint, triggering `EINVAL` errors or silent data corruption.

**Fast Path / Slow Path Architecture**:

- **Fast Path**: When `offset % 4096 == 0` and `len % 4096 == 0`, the request is submitted directly to `io_uring` with zero extra overhead and peak throughput.
- **Slow Path — RMW (Read-Modify-Write)**: When a request is not 4KB-aligned, the device automatically performs:
  1. **Read**: Reads the enclosing 4KB-aligned block from disk into RAM (aligned read).
  2. **Modify**: Overwrites the target byte range inside the aligned buffer with the new payload.
  3. **Write**: Writes the full 4KB-aligned block back to disk (aligned write).

  A `Mutex` (`unaligned_lock`) serializes the RMW critical section to prevent data corruption when multiple threads issue concurrent unaligned writes to the same device.

**Keeping the WAL Permanently on the Fast Path**: Every WAL entry is padded to a 4096-byte boundary instead of an 8-byte boundary, ensuring the WAL Ring Buffer never triggers the RMW Slow Path and sustaining peak IOPS.

## Asynchronous Garbage Collection (GC) Architecture

RustStor implements a highly efficient, deterministic Garbage Collection system to reclaim space when snapshots or volumes are deleted.

### Monitor-Driven Epoch Queue
When a volume is deleted (`rsadmin volume rm`) or a snapshot is flattened/removed, the Monitor removes it from the active `ClusterMap`. To ensure robust cleanup across the distributed system without relying on fragile client-side scripts, the Monitor pushes the `Volume ID` and its total `Chunk Count` into a persistent **GC Queue** inside the Raft state machine, alongside an incrementing `gc_epoch`.

### Heartbeat Synchronization and Deterministic Deletion
1. **Epoch Tracking**: Every Datanode (OSD) tracks its own `gc_epoch`. During the regular heartbeat ping to the Monitor, it sends this epoch.
2. **Catch-up Sync**: If the Monitor sees that a Datanode's `gc_epoch` is lagging behind the cluster's latest state, it attaches the missing `DeletedVolumeProto` items to the heartbeat response. This guarantees resilient delivery of GC commands even if an OSD is partitioned or restarted.
3. **$O(1)$ Asynchronous Scrubbing**:
   - The Datanode's `PgManager` places the received deleted volumes into a low-priority background worker queue.
   - Using the `Chunk Count`, the worker iterates from `0` to `chunk_count`, deterministically reconstructing the exact physical Object IDs (e.g., `format!("{}.{:08x}", volume_id, chunk_idx)`).
   - The worker directly deletes these Object IDs from the storage engine. 
   - This approach bypasses expensive $O(N)$ index scans or startup metadata iterations, ensuring GC has zero impact on OSD boot times or frontend latency.

## Per-Volume Envelope Encryption & $O(1)$ Key Rotation (`S09` / `S10`)

RustStor supports **Per-Volume Envelope Encryption** directly at the **Volume / Smart Client Layer** (`common/src/encryption/volume_cipher.rs`, `client/src/volume/{chunk_io,encryption}.rs`, `client/src/copy_up.rs`), isolating encryption keys per logical volume without requiring full-disk `dm-crypt` on OSDs:

### 1. Two-Tier Envelope Hierarchy (KEK + Per-Volume DEK)
- **Data Encryption Key (`DEK`, 256-bit)**: Every encrypted volume is assigned a cryptographically random 256-bit `DEK`. All volume chunk payloads (`{volume_id}.{chunk_idx:08x}`) are encrypted/decrypted in-place on the client using **RFC 8439 ChaCha20-256** (`chacha20-256`) with a deterministic per-block nonce derived from `(chunk_idx: u64, block_idx_64b: u64)`.
- **Key Encryption Key (`KEK`, 256-bit)**: The volume's `DEK` is never stored in plaintext. It is wrapped under a `KEK` identified by `kek_id` using a random 96-bit `wrap_nonce` and authenticated with a constant-time **HMAC-SHA256** tag (`RUSTSTOR-VOL-ENVELOPE-V1`) inside `VolumeEncryptionInfo`, persisted in `ClusterMap::configs` (`volume_encryption/{pool_id}/{vol_name}` and `volume_encryption_id/{vol_id}`).
- **Sparse Zero-Block Preservation**: Aligned 64-byte all-zero blocks (`[0u8; 64]`) remain unencrypted (`0x00`), preserving thin-provisioning holes, short-read zero padding, and `WRITE_ZEROES` semantics while keeping collision probability on non-zero ciphertext at $2^{-512}$.
- **Snapshot & Clone Inheritance**: `ClusterMap::get_volume_encryption` automatically walks snapshot and clone parent chains (`get_snapshot_chain`), ensuring snapshots, clones, and CoW copy-up (`ensure_chunk_copied_up`, `flatten_volume_chunks`) transparently decrypt parent chunks and re-encrypt child chunks.

### 2. $O(1)$ Per-Volume Key Rotation & Crypto-Shredding
- **$O(1)$ Key Rotation (`rotate_volume_encryption_key`)**: Rotating a volume's key to a new `new_kek_id` unwraps the 256-bit `DEK` using the current `KEK`, re-wraps the same `DEK` under `new_kek_id` with a fresh random 96-bit nonce, and increments `key_version` in a single Monitor metadata update — **rewriting zero bytes on OSD NVMe drives**.
- **Instant Crypto-Shredding (`shred_volume_encryption_key`)**: Deleting the wrapped `DEK` envelope immediately renders all ciphertext chunks across all OSDs permanently undecipherable in $O(1)$ time.
- **CLI & REST API**:
  - `rsadmin volume encryption enable <pool> <name> [--kek-id <id>]`
  - `rsadmin volume encryption rotate <pool> <name> --new-kek-id <id>`
  - `rsadmin volume encryption status <pool> <name>`
  - `rsadmin volume encryption shred <pool> <name> --yes`
  - `GET /api/v1/volumes/:pool_id/:name/encryption`
  - `POST /api/v1/volumes/:pool_id/:name/encryption/enable`
  - `POST /api/v1/volumes/:pool_id/:name/encryption/rotate`

---

## Related Architecture

- For Redo-Model Snapshots, Clones, Lease-Fenced Destructive Rollback, $O(1)$ `AncestorLineageCache`, Atomic Multi-Volume Group Snapshots, and Snapshot-Diff Async DR Mirroring, see [`09-snapshots-clones-and-lineage-cache.md`](09-snapshots-clones-and-lineage-cache.md).
