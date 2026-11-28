# Hybrid Metadata Subsystem Architecture

This document details the design, concurrency model, two-tier cache, adaptive batching flusher, and submodule decomposition of the **Hybrid Metadata Store** (`HybridMetadataStore`) in **RustStor**.

---

## 1. Overview & Design Goals

In the **RustStor** distributed storage system, writing and querying object metadata (Object ID, size, extent list, checksum, version) occurs at extremely high frequency on the Data Path.

If every metadata write were synchronously flushed (`fsync`) to an on-disk database:
- Write I/O latency would be bounded to milliseconds rather than microseconds.
- Write lock contention on a single database instance would throttle throughput whenever dozens of Placement Groups (PGs) write concurrently.

The `HybridMetadataStore` module addresses these challenges through five core principles:
1. **Low-Latency In-Memory Hot Path:** Updates are applied immediately to a two-tier cache (Raw Bytes TinyLFU Cache and Decoded `Arc<ObjectMetadata>` Cache), allowing the I/O path to respond to clients within microseconds.
2. **Read-Your-Writes Guarantees:** A generation-tracked `DirtyMap` retains unflushed records, completely preventing data loss or stale reads if a cache entry is evicted before reaching disk.
3. **Wait-Free Atomic Size Updates:** Enables in-place file size growth via `AtomicU64::fetch_max` on 8-byte aligned buffers without memory allocation or deserialization.
4. **Sharded Redb Partitions:** Physically partitions the Redb database into multiple independent shard files, completely eliminating lock contention across distinct PGs.
5. **Adaptive Batching & Group Commit:** Background flush workers dynamically scale batch sizes from 100 up to 5,000 ops under heavy load, coalesce updates by `gen`, sort sequentially by the 20-byte `PgObjectKey`, and atomically commit `BitmapAllocator` dirty chunks (`chunk_id % N == k`) within the same transaction on each Shard $k$.

---

## 2. Domain Submodule Decomposition

To adhere to RustStor engineering standards (< 500 lines/file for readability, maintainability, and testability), the `storage/src/metadata_hybrid/` module is decomposed into 8 specialized domain submodules and 3 test modules:

```
sds_project/storage/src/metadata_hybrid/
├── mod.rs                 (~255 lines)  # HybridMetadataStore struct, Lifecycle (new, shutdown, Drop)
├── types.rs               (~219 lines)  # HybridConfig, CacheStats, PendingOp, CacheKey, ObjectDelta, DirtyMap
├── sharding.rs            (~71 lines)   # MetadataShard struct, PG Deterministic Shard Routing
├── cache.rs               (~434 lines)  # Two-Tier Cache (Bytes + Arc), Fast Put/Get/Delete, Wait-Free atomic_max_size
├── flusher.rs             (~424 lines)  # Background Worker Loop, Adaptive Batching, Synchronous Shard Flushes
├── batch.rs               (~395 lines)  # Coalesced + Sorted Atomic Redb Batch Transaction (flush_batch) & DirtyMap Cleanup
├── bitmap_barrier.rs      (~134 lines)  # Zero-copy cross-shard BitmapAllocator safety barrier (Pass-2b fallback)
├── query.rs               (~360 lines)  # Catch-up/regress last_applied, Raft hard state, corrupt objects, PG queries
├── tests.rs               (~520 lines)  # Unit Tests, Stress Tests, and Regression Tests
├── rfc147_tests.rs        (~497 lines)  # In-depth RFC 147 Tests (Step 1.1, 1.2, 1.3, 2.1)
└── pending_scope_tests.rs (~32 lines)   # Per-PG Pending Scope Isolation Tests
```

*All 11 files strictly satisfy the `rust-engineering` < 600-line threshold.*

---

## 3. Detailed Submodule Architecture

### 3.1. `types.rs` (Data Types & State Representations)

- **`HybridConfig`**:
  - `cache_capacity`: Maximum cache entry capacity (default: 100,000 entries).
  - `flush_batch_size`: Base flush batch size (default: 100 ops).
  - `flush_interval_ms`: Background worker poll interval (default: 250 ms in `Default::default()`).
  - `max_pending_ops`: Per-shard pending queue cap (default: 200,000 ops, ~30MB RAM overhead, preventing OOM exhaustion).
- **`PendingOp`**:
  - `Put`: Carries `id`, rkyv-serialized `bytes`, `pool_id`, `seed`, `index`, `size`, and `gen`. Carrying `size` directly lets the worker update PG statistics without deserializing the buffer.
  - `Delete`: Carries a deletion tombstone for the object.
  - `Mutation`: Records internal mutations (Touch, In-place overwrite) in the WAL mutations history table.
- **`ObjectDelta` & `apply_delta`**:
  - Uses signed integers `i64` (object count) and `i128` (total bytes).
  - Prevents integer underflow when interleaved `Put` and `Delete` operations occur within the same batch, saturating cleanly to 0 rather than wrapping around to 18 Exabytes.
- **`CacheKey` & `DirtyMap`**:
  - `CacheKey = (u64, u32, u64)`: Tuple `(pool_id, seed, object_id)` isolating keyspaces across Placement Groups.
  - `DashMap<CacheKey, (u64, Bytes)>`: Stores `(generation, bytes)` pairs. Empty `bytes` represent a deletion tombstone.

---

### 3.2. `sharding.rs` (Physical Sharding & PG Routing)

- **`MetadataShard` Struct**:
  - `shard_id`: Partition identifier (`0..`$N-1$).
  - `db`: Independent on-disk `redb::Database` instance.
  - `pending`: Lock-free `crossbeam::queue::SegQueue<PendingOp>`.
  - `pending_semaphore`: Asynchronous semaphore bounding pending operations for backpressure.
  - `flush_lock`: `tokio::sync::Mutex<()>` serializing Redb write transactions between the background flush worker and synchronous `flush_pending_sync` calls.
  - `flush_worker`: Lifecycle handle for the background flush worker.
- **Routing Algorithm**:
  - `shard_idx_for_pg(pool_id, seed)` applies the deterministic hash function `pg_shard_index` to distribute PGs evenly across shards, guaranteeing that all operations for a given PG route to the same shard in chronological order.

---

### 3.3. `cache.rs` (Two-Tier Cache & High-Speed Data Path)

```mermaid
flowchart TD
    Client["Client Write / Read"] --> CacheRouter{"Operation"}
    
    subgraph WritePath["Fast Write Path"]
        CacheRouter -->|put_with_index| WalLog["Write WAL log"]
        WalLog --> MemCache["Update Bytes Cache + Decoded Arc"]
        MemCache --> DirtyPin["Pin record in DirtyMap with new gen"]
        DirtyPin --> ShardQueue["Enqueue PendingOp to Shard SegQueue"]
    end

    subgraph ReadPath["Fast Read Path"]
        CacheRouter -->|"get_for_pg / get_arc_for_pg"| DecodedCheck{"Decoded Cache?"}
        DecodedCheck -->|Hit| ReturnArc["Return Decoded Arc (ObjectMetadata)"]
        DecodedCheck -->|Miss| BytesCheck{"Raw Bytes Cache?"}
        BytesCheck -->|Hit| DeserializeBytes["Deserialize & Populate Decoded Arc"]
        BytesCheck -->|Miss| DirtyCheck{"DirtyMap?"}
        DirtyCheck -->|Hit| LoadDirty["Read unflushed record & Populate Cache"]
        DirtyCheck -->|Miss| RedbDisk["Query on-disk Shard Redb"]
    end
```

- **Two-Tier Cache (Keyed by `CacheKey = (pool_id, seed, object_id)`):**
  - **Raw Bytes Cache (`Cache<CacheKey, Bytes>`):** Backed by `moka`'s TinyLFU policy. Buffers remain in zero-copy rkyv serialized byte form.
  - **Decoded Arc Cache (`Cache<CacheKey, Arc<ObjectMetadata>>`):** Stores pre-parsed `Arc<ObjectMetadata>` instances, completely eliminating $O(\text{extents})$ allocations on hot read/write paths.
- **Wait-Free `atomic_max_size`:**
  - Verifies 8-byte pointer alignment (`is_multiple_of(align_of::<AtomicU64>())`).
  - When aligned, casts the `size` field pointer to `AtomicU64` and invokes `fetch_max`. This completes in a handful of CPU cycles, completely lock-free.
  - If the buffer is misaligned, automatically takes a safe fallback path via deserialization and re-serialization.
- **Read-Your-Writes Pinning:**
  - Even if an entry is evicted from cache under memory pressure (TinyLFU eviction), `DirtyMap` keeps the record pinned until the background flusher confirms that exact generation has been committed to disk (`clear_flushed`).

---

### 3.4. `flusher.rs`, `batch.rs` & `bitmap_barrier.rs` (Background Flush Path & Transaction Commit)

- **Adaptive Batching (`flusher.rs`):**
  - The worker wakes periodically every `flush_interval_ms` (default 250ms, or synchronously invoked via `flush_shard_with_catch_up` during `PgManager` checkpoint cycles).
  - Dynamically adjusts flush batch size based on queue depth:
    - Queue len $\le 500$: batch 100 ops (optimized for latency).
    - Queue len $> 500$: batch 500 ops.
    - Queue len $> 2,000$: batch 2,000 ops.
    - Queue len $> 10,000$: batch 5,000 ops (optimized for throughput).
- **Atomic Redb Batch Transaction (`batch.rs::flush_batch`):**
  - Before committing on Shard $k$, `BitmapBarrier::persist_first(&batch)` (`bitmap_barrier.rs`) performs a zero-copy inspection of extents in `batch`: during normal operation (`chunk_id % N == k`), 100% of extents belong to Shard $k$, so the barrier completes in $O(1)$ without locking any other shard; only when a nearly full disk forces `allocate_slow` to spill into Pass 2b (cross-shard allocation) does the barrier first synchronize the specific foreign shard owning that chunk.
  - Opens a single write transaction (`begin_write()`) on `metadata_shard_k.db` operating across the 4 tables below. `BLOCK_CRC_TABLE` (`BlockCrcStore`) and `CORRUPT_TABLE` reside in the **same shard file but use separate transactions**: `BlockCrcStore` issues its own `begin_write` and persists via `persist_durable_async()`, so `catch_up_last_applied_capped` advances `last_applied` only up to entries whose CRCs are already durable (RCA 041).
    1. `OBJECTS_TABLE_V2`: Coalesces operations by highest `gen` in a `BTreeMap<[u8; 20], CoalescedObjectOp>` and inserts/deletes sequentially by 20-byte `PgObjectKey`.
    2. `SYSTEM_TABLE`: Updates the `last_applied` WAL index and PG object count/byte statistics (`stat_deltas` computed directly from `previous` values in `OBJECTS_TABLE_V2`).
    3. `WAL_MUTATIONS_TABLE`: Packs all `MutationRecord` entries for each PG in the batch into a single array record `MutationBatchRecord` keyed by `(pg_key, max_entry_id)` (reducing B+Tree keys by ~250×).
    4. `BITMAP_TABLE` (Per-Shard Group Commit on Shard $k$): Atomically commits all dirty `BitmapAllocator` chunks belonging to Shard $k$ (`chunk_id % N == k`) within the same transaction.
- **Generation-Guarded Cleanup (`batch.rs::clear_flushed`):**
  - Uses `remove_if` on `DirtyMap`, removing a key only if the stored `generation` matches the `generation` just committed. If a newer `Put` overwrote the same object ID mid-flush, the newer record is never erroneously evicted.

---

### 3.5. `mod.rs` & `query.rs` (Coordinator, Lifecycle Management & Queries)

- Defines `HybridMetadataStore` with `#[repr(align(64))]` to eliminate false sharing across CPU cores.
- Manages initialization (`new`), graceful termination (`shutdown`), and resource cleanup (`Drop`).
- Manages `last_applied` index boundaries (`query.rs`):
  - `catch_up_last_applied` / `flush_and_catch_up_batch`: Groups operations by shard and advances the durable index pointer past the barrier in a single transaction per shard.
  - `regress_last_applied`: Safely rewinds the pointer during WAL truncation events.
- Exposes all Redb-delegated query APIs (corrupt object management via `CORRUPT_TABLE`, paginated per-PG object listing, PG statistics, and WAL mutation history queries).

---

## 4. Testing & Verification Model (Quality Gate)

`storage/src/metadata_hybrid/tests.rs` and `rfc147_tests.rs` maintain and enforce 22 rigorous verification tests:

1. **`test_cache_hit` & `test_cache_miss_fallback`:** Verifies read-path accuracy across both cache tiers and fallback to Redb.
2. **`test_flush`:** Validates data durability following an explicit `flush()`.
3. **`test_backpressure`:** Verifies queue throttling when pending operations exceed configured limits and proper release after flushing.
4. **`test_atomic_max_size_alignment`:** Validates safety of the wait-free optimization, guaranteeing no `SIGBUS` or crash ever occurs on misaligned buffers.
5. **`pg_object_counters_follow_every_transition`:** Confirms PG object count and byte totals remain exact across every state transition (creation, growth, overwrite, deletion).
6. **Decoded Arc Cache Consistency Suite:**
   - `get_arc_reflects_put_with_index`: Updates are reflected immediately.
   - `get_arc_sees_atomic_size_growth`: Observes size increases after `atomic_max_size`.
   - `get_arc_respects_delete`: Never resurrects deleted objects.
   - `get_arc_agrees_with_get`: Matches raw-bytes `get()` output 100%.
7. **`test_persistent_wal_mutation_indexing`:** Validates mutation boundary tracking, range queries, falling-off-the-log handling, and log pruning (`prune_mutations_before`).

All unit tests, sharded metadata integration tests, and write-path regression tests pass at a 100% success rate.

---

## 5. Strategic Evaluation & OSD Metadata Evolution Roadmap (RFC 147)

> 📄 **Detailed Specification**: Refer to the full RFC 147: OSD Metadata Layer Evolution — Exhaustive `redb` Optimization and Migration Roadmap to a Raw NVMe Metadata Engine.

### 5.1. Why Not Replace `redb` with `RocksDB`, `fjall`, or `ZippyDB`?

1. **Risk of "LSM on Top of LSM" (`RocksDB` / `fjall`):**
   - `HybridMetadataStore` itself (`DirtyMap`/`moka::Cache` + `SegQueue` + Background Flusher), paired with each PG's WAL (the store is initialized with `wal = None`; every metadata change originates from an already-durable PG WAL entry and replays from `last_applied_index`), already functions as the **MemTable and WAL of an LSM-Tree**.
   - Layering `RocksDB` or `fjall` beneath `HybridMetadataStore` would force RAM-batched data through a second MemTable, flush into $L_0$ SSTables, and incur **Background Compaction Storms / Write Stalls** ($L_0 \rightarrow L_1 \dots L_n$), contending for CPU and NVMe bandwidth against the Data Path's `io_uring` workers.
2. **Ruling Out a `ZippyDB` Model for OSDs:**
   - The OSD Placement Group (PG) layer already provides its own replication and consensus; offloading metadata to a ZippyDB-style distributed KV layer introduces double consensus and undermines the local **Shared-Nothing Autonomy** of each NVMe drive.
3. **Direction of Leading Enterprise SDS Engines (`StorPool`, `SPDK`, `AWS EBS`, `Ceph SeaStore`):**
   - Maximize B+Tree batching efficiency in the short term, and transition toward **completely eliminating general-purpose KV databases over OS filesystems (`ext4`/`xfs`)**, replacing them with an **In-Memory Compact Index + Raw NVMe Metadata Partition via `io_uring`**.

---

### 5.2. Three-Phase Plan for Optimizing and Replacing `redb`

#### Phase 1: In-Place Exhaustive `redb` Optimization (IMPLEMENTED)
1. **Step 1.1 — Coalescing & Lexicographical Key Sorting in `batch.rs`:**
   - Before touching `OBJECTS_TABLE_V2`, coalesce all `Put`/`Delete` operations sharing `(pool_id, seed, id)` within a batch into a `BTreeMap<[u8; 20], CoalescedObjectOp>`, retaining only the latest state per object (selected by highest `gen` in `PendingOp`, independent of queue position).
   - Because the 20-byte `PgObjectKey` entries in `BTreeMap` are sorted in ascending order, `obj_table.insert` traverses B+Tree leaf pages sequentially in one direction (Sequential Leaf Scan) rather than jumping randomly, while computing exact `stat_deltas` (`ObjectDelta`) from on-disk `previous` records.
2. **Step 1.2 — `WAL_MUTATIONS_TABLE` Batching (`Bucketed Mutation Records`) in `mutations.rs`:**
   - Instead of inserting each `entry_id` as a separate B+Tree key, bundle all `MutationRecord` entries for the same PG within a batch into a single array record keyed by `(pg_key, max_entry_id)` (tagged with the prefix `MUTATION_BATCH_MAGIC = 0xFF` for 100% backward compatibility).
   - B+Tree key count drops proportionally to the number of entries per PG per batch (~20× when evenly distributed across 256 PGs, and even higher when concentrated on fewer PGs), reducing freelist fragmentation during `prune_mutations_before`.
   - Range scans over `[start_id, end_id]` must scan from `(pg_key, start_id)` through the first record with `key.1 >= end_id` (without upper-bounding at `end_id`), and `get_mutation_index_bounds` must extract the `entry_id` of the first element in the earliest batch as `min_id`.
3. **Step 1.3 — Shard-Affined `BitmapAllocator` & Zero-Copy `BitmapBarrier`:**
   - Maps each `chunk_id` (8KB = 256MB of disk space) to its owning shard `shard_idx = (chunk_id as usize) % num_shards`, storing `BITMAP_TABLE` for those chunks inside `metadata_shard_k.db`, with independent `shard_locks` and isolated `last_alloc_chunk_per_stripe` cursors per `(shard, stripe)` slot.
   - Every Shard $k$ performs atomic Group Commits across its own `OBJECTS_TABLE_V2` and `BITMAP_TABLE` without blocking on Shard 0.
   - Includes an automatic two-phase crash-safe migration from Shard 0 on startup (`init_and_migrate_sharded_bitmap`) and a rollback path (`downgrade_sharded_bitmap_to_shard0`) — see RFC 147 §4 Step 1.3.

#### Phase 2: Compacting `ObjectMetadata` Under 4KB Random Overwrites (Step 2.1 IMPLEMENTED)
- Automatically coalesces contiguous extents (`coalesce_extents` via `dedup_by` + `shrink_to_fit`) prior to persistence and eagerly initializes `BlockCrcStore::seed_empty_if_absent` for new objects; Step 2.2 can further offload heavily fragmented large objects into dedicated mapping pages (`Sub-Object Extent Pages`).

#### Phase 3: Complete Replacement of `redb` on OSDs with a Raw NVMe Metadata Engine (`io_uring`)
Allocates a flat Metadata Partition at the start of the Raw NVMe drive (`BlockDevice`) partitioned into four regions:
1. **`MetaSuperblock` (Ping-Pong A/B 8KB):** Stores generation pointers protected by CRC32C.
2. **`RawBitmapStore` (Direct 8KB Slots):** Writes dirty 8KB chunks directly to `BITMAP_BASE + chunk_id * 8192` via `io_uring` (0 B+Tree, 0 locks).
3. **`RawMutationRing` (Flat 128MB Circular Buffer):** Stores fixed 32-byte records; prunes old logs by advancing the `tail` pointer in $O(1)$ (0 disk I/O).
4. **`In-Memory Sharded Index` + `RawMetadataJournal` & `Ping-Pong Snapshot A/B`:**
   - Serves 100% of reads and PG scans directly from RAM ($O(1)$).
   - Each `flush_batch` appends **a single 4KB-aligned frame** to the Journal region via `io_uring`, periodically streaming sequential snapshots of the RAM table to Ping-Pong Snapshot A/B regions for bounded crash recovery time (target unmeasured).
   - Implementation prerequisites per RFC 147 §6.3: capacity-driven layout sizing (15.3TB lab drives exceed the initial 8TB bitmap layout), RAM footprint for the in-memory index (Phase 2 is a prerequisite), snapshot-to-journal fencing, snapshot write amplification, layout design for `RawBlockCrcStore` (~15.3GB for `BLOCK_CRC_TABLE` on a 15.3TB drive) + `CORRUPT_TABLE`, and a migration/rollback plan.
