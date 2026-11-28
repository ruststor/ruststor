# Snapshot, Clone & $O(1)$ Ancestor Lineage Architecture (`v1.2.149`)

> **Applicable Version**: RustStor `v1.2.149`  
> **Related Specifications**: RFC 64 (Redo-Model Snapshots), RFC 68 (Snapshot Flattening), RFC 121 (Snapshot & Clone Production Hardening), RFC 148 ($O(1)$ Ancestor Lineage Cache)

---

## 1. Redo-Model (Redirect-on-Write) Snapshot & Clone Foundation

Unlike traditional **Undo-Model** systems (such as Ceph RBD's `SnapSet` + clone-on-write on the Primary OSD, which require RocksDB metadata lookups and data duplication during first writes), RustStor implements a **Centralized Redo-Model (Redirect-on-Write)** snapshot architecture coordinated through the Monitor's OpenRaft state machine:

1. **Zero-Copy Instant Snapshot Creation**:
   - When `CreateSnapshot` executes, the current active volume's physical `Volume ID` is frozen in place as an **immutable read-only snapshot** (`is_snapshot = true`).
   - A new UUID is atomically generated as the new **Active Head**, inheriting `parent_id = Some(snapshot_id)` and `snapshot_depth = parent.snapshot_depth + 1`.
   - Zero data bytes are copied during snapshot creation; the entire operation completes in a single Raft metadata commit.
2. **Instant Thin Clones & Partial-Write Copy-Up (CoW)**:
   - Creating a writable clone (`rsadmin volume clone`) allocates a new Active Head pointing `parent_id` to the target snapshot.
   - Full-chunk overwrites (`4 MiB`) write directly to the Active Head without touching any ancestor.
   - Sub-chunk partial writes (e.g., `4 KiB` write into an inherited chunk) perform client-side **Copy-Up (`ensure_chunk_copied_up` in `client/src/copy_up.rs`)**, reading the inherited chunk once, applying the write, and marking the chunk resident in `CopyUpState` (`DashSet<u64>`). Subsequent writes to that chunk proceed at **$O(1)$ (1 RPC)** with zero ancestor overhead.
   - `WRITE_ZEROES` and `TRIM` on clones preserve zero semantics safely without mutating read-only ancestors.
3. **Ghost Snapshot Preservation & Flattening**:
   - Deleting an intermediate snapshot that still has dependent children or clones marks it `is_ghost = true` rather than enqueueing physical chunks for garbage collection. Physical deletion only triggers once all dependent children are removed or flattened.
   - **Snapshot Flattening (`rsadmin volume snapshot flatten`)** materializes inherited chunks into the active volume and detaches `parent_id`, returning the volume to `snapshot_depth = 0`.
4. **Per-Volume Encryption Inheritance**:
   - Snapshots and clones automatically inherit the wrapped `DEK` envelope (`ClusterMap::get_volume_encryption`), ensuring CoW copy-up and flattening transparently decrypt parent chunks and re-encrypt child chunks without exposing plaintext on OSDs.

---

## 2. Production Hardening: Depth Limits, Lease-Fenced Rollback & Observability (RFC 121)

```text
                       +--------------------------------------------------------+
                       |                   API GATEWAY / CLI                    |
                       |  rsadmin volume snapshot {create,tree,info,rollback,   |
                       |                           flatten,rm}                  |
                       +---------------------------+----------------------------+
                                                   | gRPC (Tonic, mTLS + RBAC)
                                                   v
                       +--------------------------------------------------------+
                       |                  MONITOR (OpenRaft)                    |
                       |                 ClusterStateMachine                    |
                       +--------------------------------------------------------+
                       | * Hard Chain Depth Limit (MAX_SNAPSHOT_CHAIN_DEPTH=64) |
                       | * Destructive Rollback (Active Head -> GC Queue)       |
                       | * Monotonic Volume Lease Fencing Guard                 |
                       | * Atomic Multi-Volume Group Snapshots & Rollback       |
                       | * Snapshot Genealogy Tree Builder                      |
                       +---------------------------+----------------------------+
                                                   | Live ClusterMap Sync
                                                   v
                       +--------------------------------------------------------+
                       |                 MGR SNAPSHOT GUARD                     |
                       +--------------------------------------------------------+
                       | * Periodic scan of chain depths across all pools       |
                       | * Triggers HEALTH_WARN when depth >= 8                 |
                       | * Protects in-use snapshots from accidental deletion   |
                       +--------------------------------------------------------+
```

### 2.1. Standardized Depth Thresholds & `VolumeInfo`
Defined in `common/src/map/types.rs`:
- **`MAX_SNAPSHOT_CHAIN_DEPTH = 64`**: Hard Raft consensus limit. Any `CreateSnapshot`, `CreateGroupSnapshot`, or `CloneVolume` operation that would exceed depth 64 is rejected with `SnapshotChainTooDeep`.
- **`SNAPSHOT_WARN_DEPTH = 8`**: Operational warning threshold. `ClusterMap::calculate_health()` transitions the cluster to `HEALTH_WARN` listing affected volumes sorted by depth.
- **`SNAPSHOT_AUTO_FLATTEN_DEPTH = 16`**: Recommended flattening threshold surfaced by `MgrSnapshotGuard` (`mgr/src/snapshot_guard.rs`), which alerts operators without triggering unexpected I/O spikes during peak hours.
- **Cycle-Safe Lineage Traversal**: `ClusterMap::get_snapshot_chain(&self, vol_id)` resolves ancestors with a `visited` set and depth cap, preventing infinite loops.

### 2.2. Destructive Rollback with Lease Fencing Guard
Rolling back an active volume to a historical snapshot (`RaftRequest::RollbackSnapshot`) enforces strict safety invariants inside `monitor/src/raft/apply_snapshot.rs`:
1. **Validation**: Verifies the target volume is active (not a snapshot or ghost) and the target snapshot belongs to its valid genealogy.
2. **Lease Fencing Guard**: If any gateway or client holds an active lease (`now_ms < lease.expires_at_ms`), rollback is **rejected immediately** to prevent filesystem corruption or split-brain on mounted VMs.
3. **Atomic Re-Root & Async GC**: The old active head's UUID and chunk count are enqueued into `gc_queue` for $O(1)$ asynchronous background reclamation across OSDs; a fresh UUID is assigned as the new active head with `parent_id = Some(target_snap.id)` and `snapshot_depth = target_snap.snapshot_depth + 1` in a single atomic Raft commit.

### 2.3. Snapshot Genealogy Tree Visualization
`SnapshotNode` (`common/src/map/snapshot_tree.rs`) renders full branching trees across snapshots, clones, and active heads via `rsadmin volume snapshot tree <pool> <volume>`:

```text
default_pool/vol1 (root)
├── vol1@snap1 (snapshot) [id=a1b2c3d4, 10 GiB, depth=0]
│   ├── vol1@snap2 (snapshot) [id=e5f6g7h8, 10 GiB, depth=1]
│   │   └── vol1 (active) [id=9a0b1c2d, 10 GiB, depth=2]
│   └── vol_clone (active) [id=3e4f5a6b, 10 GiB, depth=1]
```

---

## 3. Eliminating Deep-Chain $O(D)$ Degradation: $O(1)$ `AncestorLineageCache` (RFC 148)

### 3.1. The Deep Snapshot Chain Bottleneck
In naive layered Redo-Model chains of depth $D$:
- A `4 MiB` chunk contains `1,024` `4 KiB` blocks. Reading `1,024` inherited `4 KiB` blocks from a base image at $\text{Root}_0$ ($D = 16$) without caching triggers **$1,024 \times 17 = 17,408$ sequential RPCs** (`ENOENT` at every intermediate layer).
- Reading unallocated **Sparse Holes** (`0%` data) or running `qemu-img map` / `bdrv_co_block_status` probes incurs **$D + 1$ sequential network RTTs** on every single `4 KiB` read or probe.

### 3.2. Immutable Ancestor Lineage Invariant
In RustStor's Redo-Model, **only the Active Head is mutable**; every ancestor in $\mathcal{L}(P_1) = \langle P_1, P_2, \dots, P_D \rangle$ behind `head.parent_id` is 100% immutable (`is_snapshot == true`). Therefore, for any `(first_parent_id, chunk_idx)` pair, its resolution across the entire ancestor chain is permanently one of two immutable states until `head.parent_id` changes:
- **`AncestorDisposition::Present(ancestor_vol_id)`**: Nearest ancestor containing the chunk.
- **`AncestorDisposition::SparseHole`**: Chunk is absent across the entire ancestor chain.

```mermaid
flowchart LR
    subgraph Mutable["Mutable Layer (Active Head)"]
        H["Active Head (vol_head)<br/>1 RPC Read / Write"]
    end

    subgraph Cache["AncestorLineageCache — O(1) RAM Lookup"]
        C{"Lookup Key<br/>(first_parent_id, chunk_idx)"}
    end

    subgraph Immutable["Immutable Ancestor Lineage (P1 -> ... -> P_D)"]
        P1["Parent 1 (Snap D-1)"]
        P2["Parent 2 (Snap D-2)"]
        PK["Ancestor k (Data Present)"]
        PD["Root 0 (Base Image)"]
        P1 -.->|"Skip"| P2
        P2 -.->|"Skip"| PK
        PK -.-> PD
    end

    H -->|"1. ENOENT (Not written in Head)"| C
    C -->|"Cache Hit: Present(Ancestor_k)<br/>Direct 1-RPC Jump!"| PK
    C -->|"Cache Hit: SparseHole<br/>Instant Zero-Fill (0 Ancestor RPCs!)"| Z["Zero-Fill / Absent (0 RTT)"]
    C -->|"Cache Miss (First Touch)"| P1
```

### 3.3. Implementation Details (`client/src/lineage_cache.rs`)
- **Lock-Free Collision-Safe Lookup**: Uses a `DashMap<u64, (InlineVolStr, u64, AncestorDisposition)>` keyed by 64-bit `fnv1a(first_parent_id, chunk_idx)` with stack-stored `InlineVolStr` (up to 63 bytes, zero heap allocation) to verify exact key equality and eliminate hash-collision false positives.
- **Bounded Memory Footprint**: Capped at `max_entries = 262,144` (addressing `1 TiB` of `4 MiB` chunks in `~24 MiB` RAM) with bounded eviction so long-lived gateways never leak memory.
- **Single-Lock Pre-Resolution**: `Client::resolve_ancestor_chain()` snapshots the full ancestor ID list under a single `ClusterMap` read lock before issuing any network I/O.
- **Integrated Across All Paths**:
  - **Reads (`volume_chunk_readv_if_present`)**: `SparseHole` returns `0` immediately (`0` ancestor RPCs); `Present(ancestor_id)` jumps straight to `ancestor_id` (`1` RPC).
  - **First Partial CoW Write (`ensure_chunk_copied_up`)**: Skips ancestor scans completely on cached `SparseHole` chunks (`0` ancestor RPCs) and reads directly from `ancestor_id` (`1` RPC) on cached `Present` chunks.
  - **Block Status Probes (`volume_chunk_allocated` / `qemu-img map`)**: Resolves cached holes and inherited chunks in **0 ancestor RPCs** and populates the cache for subsequent `qemu-img convert` reads.
- **Synchronous Cache Invalidation**: `lineage_cache.clear()` is invoked synchronously on `rollback_volume_snapshot`, `delete_volume_snapshot`, and `flatten_volume` (in addition to natural isolation via `first_parent_id` keys).

### 3.4. Empirical DataNode Benchmark Results ($D = 1, 8, 16$)
Measured via `client/tests/deep_snapshot_lineage_test.rs` against a live DataNode (`WorkerPool` + `PgManager` + `LocalObjectStore` + `io_uring` WAL; `128 × 4 KiB` sequential operations per scenario):

| Chain Depth ($D$) | Scenario (`128 × 4 KiB`) | Uncached $O(D)$ | **`AncestorLineageCache` $O(1)$** | **Speedup** |
| :---: | :--- | :---: | :---: | :---: |
| **$D = 1$** | **Root Base-Image 4K Read** | `77.80 ms` (`1,645 IOPS`) | **`75.08 ms` (`1,705 IOPS`)** | **`1.04×`** |
| **$D = 1$** | **Sparse Hole 4K Read (`0%`)** | `78.71 ms` (`1,626 IOPS`) | **`41.11 ms` (`3,114 IOPS`)** | **`1.91×`** |
| **$D = 1$** | **Block-Status Probe (`qemu-img map`)** | `81.09 ms` (`1,578 IOPS`) | **`39.37 ms` (`3,251 IOPS`)** | **`2.06×`** |
| **$D = 8$** | **Root Base-Image 4K Read** | `331.48 ms` (`386 IOPS`) | **`75.08 ms` (`1,705 IOPS`)** | **`4.41×`** |
| **$D = 8$** | **Sparse Hole 4K Read (`0%`)** | `328.84 ms` (`389 IOPS`) | **`39.51 ms` (`3,240 IOPS`)** | **`8.32×`** |
| **$D = 8$** | **Block-Status Probe (`qemu-img map`)** | `331.16 ms` (`387 IOPS`) | **`39.76 ms` (`3,219 IOPS`)** | **`8.33×`** |
| **$D = 16$** | **Root Base-Image 4K Read** | `619.31 ms` (`207 IOPS`) | **`76.41 ms` (`1,675 IOPS`)** | **`8.11×`** |
| **$D = 16$** | **Sparse Hole 4K Read (`0%`)** | `612.84 ms` (`209 IOPS`) | **`41.80 ms` (`3,062 IOPS`)** | **`14.66×`** |
| **$D = 16$** | **Block-Status Probe (`qemu-img map`)** | `630.47 ms` (`203 IOPS`) | **`41.53 ms` (`3,082 IOPS`)** | **`15.18×`** |

> **Flat $O(1)$ Curve**: Base-image read time remains completely flat across 16 snapshot layers (**`75.08 ms` at $D=1$ → `75.08 ms` at $D=8$ → `76.41 ms` at $D=16$**, `< 1.8%` delta), while sparse hole reads and block-status probes accelerate by **`14.66×` – `15.18×`**.

---

## 4. Multi-Volume Consistency Group Snapshots & Snapshot-Diff Async DR Mirroring

1. **Atomic Multi-Volume Consistency Group Snapshots (`V05`)**:
   - Implemented in `monitor/src/raft/apply_group_snapshot.rs` and `client/src/volume/group_snapshot.rs`, exposed via `rsadmin volume group-snapshot {create,rm,rollback,ls}` and `POST /api/v1/group_snapshots/:pool_id/:snap_name/rollback`.
   - `RollbackGroupSnapshot` performs **all-or-nothing pre-validation** (checking lease fencing and snapshot existence across every volume in the group) and commits the entire group transition atomically in a single `ClusterMap` epoch increment—protecting multi-disk database deployments (e.g., separate OS + WAL + DATA volumes).
2. **Cross-Cluster Async Volume Mirroring DR (`V20` — `rs-mirror`)**:
   - Implemented across `common/src/map/mirror.rs`, `client/src/volume/mirror.rs`, and `mgr/src/mirror_scheduler.rs`, exposed via `rsadmin volume mirror {enable,disable,sync,promote,demote,resync,status}` and OpenStack Cinder Replication v2.1 (`failover_host`).
   - Uses periodic **Snapshot-Diff synchronization** driven by the MGR RPO scheduler: only `4 MiB` chunks whose CRC32 changed or that were `TRIM`med between consecutive snapshot points are transmitted across clusters, while direct writes to `Secondary` DR volumes are fenced until explicit disaster failover (`Demote` → `Promote` → `Resync`).
