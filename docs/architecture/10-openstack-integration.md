# OpenStack Integration Architecture & Cinder Feature Matrix (`v1.2.149`)

> **Applicable Version**: RustStor `v1.2.149`  
> **Supported OpenStack Releases**: `2024.2` (Dalmatian) through `2026.2` (Hibiscus) via automated Ubuntu Cloud Archive `.deb` packaging (`tools/launchpad/`)

---

## 1. Dual-Mode OpenStack Integration Architecture

RustStor integrates with **OpenStack (Cinder, Nova, Glance)** through two deployment modes selectable via `ruststor_protocol_mode`:

1. **Native In-Process QEMU/Libvirt Mode (`ruststor_protocol_mode = native`, Recommended)**:
   - Embeds RustStor's Smart Client (`libclient.so`) directly inside each VM's `qemu-system-x86_64` process via a native QEMU block driver (`block/ruststor.c`) and patched Libvirt storage protocol (`VIR_STORAGE_NET_PROTOCOL_RUSTSTOR`)—mirroring Ceph's `librbd` / Vitastor's native QEMU model.
   - Uses **True Async Coroutine AIO (`ruststor_volume_aio_*` + `aio_co_wake`)** with zero-malloc stack iovecs (`CRustStorIovec[16]`), `SharedCClientRegistry` (sharing a single Tokio runtime, `ClusterMap`, and RDMA/QUIC connection pool across multiple attached disks per VM), and only **~20–35 µs** of total KVM/QEMU virtualization overhead.
   - **Zero-Dependency `dlopen("libclient.so")`**: `block/ruststor.c` loads `libclient.so` dynamically at volume open time (`-ldl`), allowing Ubuntu source packages (`ubuntu/+source/qemu` & `ubuntu/+source/libvirt`) to build cleanly inside isolated Launchpad/Docker chroots (`dh_shlibdeps` compliant) and letting operators upgrade `libclient.so` in place without rebuilding QEMU or Libvirt.
2. **Gateway Mode (`ruststor_protocol_mode = nvmeof`)**:
   - Exposes RustStor volumes over **NVMe-oF/TCP (or RDMA)** via redundant gateway nodes with **Linux ANA Native Multipathing** (`nvme_core.multipath=Y`) and lease-fenced Active-Standby gateway failover—requiring zero QEMU/Libvirt patches on Compute Nodes.

### 1.1. Native Control Path & In-Process Data Path

```mermaid
flowchart TD
    subgraph OpenStack_Control["1. OPENSTACK CONTROL PLANE (Controller Node)"]
        Horizon["OpenStack CLI / Horizon"]
        NovaAPI["Nova API / Conductor"]
        Cinder["Cinder Volume Service<br/>(RustStorDriver: native / nvmeof)"]
    end

    subgraph RustStor_Control["2. RUSTSTOR CONTROL PLANE"]
        APIGW["RustStor API Gateway<br/>(REST :8080, HMAC RBAC)"]
        Mon["RustStor Monitor Quorum<br/>(OpenRaft x 3 :6001)"]
    end

    subgraph Compute_Node["3. OPENSTACK COMPUTE NODE (Hypervisor)"]
        NovaComp["nova-compute<br/>(LibvirtNetVolumeDriver)"]
        Libvirt["libvirtd / virtqemud<br/>(VIR_STORAGE_NET_PROTOCOL_RUSTSTOR)"]

        subgraph QEMU_Proc["qemu-system-x86_64 Process (1 Process / VM)"]
            Guest["Guest VM OS<br/>(/dev/vdb - ext4/xfs)"]
            VirtIO["QEMU virtio-blk Emulation"]
            BlockDrv["block/ruststor.c<br/>(True Async Coroutine AIO)"]
            DlOpen["dlopen(libclient.so) FFI"]
            subgraph Rust_Lib["libclient.so (In-Process Rust Smart Client)"]
                FFI["c_api (volume_aio, stat, lease, discard)"]
                VolEng["4 MiB Striping, Redo-Snapshot, Clone CoW,<br/>O(1) Lineage Cache & Per-Vol Encryption"]
                LeaseTask["Background Lease Renewal & Fencing"]
            end
        end
    end

    subgraph RustStor_Data["4. RUSTSTOR OSD DATA PLANE (NVMe Storage Nodes)"]
        OSD1["OSD Primary<br/>(io_uring + RSDISK01)"]
        OSD2["OSD Replica 1<br/>(io_uring + RSDISK01)"]
        OSD3["OSD Replica 2<br/>(io_uring + RSDISK01)"]
    end

    Horizon -->|"1. Create / Attach Volume"| NovaAPI
    NovaAPI <-->|"2. initialize_connection()"| Cinder
    Cinder -->|"3. REST API (CRUD / Snap / Mirror)"| APIGW
    APIGW -->|"4. gRPC Raft Propose"| Mon
    NovaAPI -->|"5. connection_info (driver_volume_type=ruststor)"| NovaComp
    NovaComp -->|"6. Domain XML protocol=ruststor"| Libvirt
    Libvirt -->|"7. QMP blockdev-add driver=ruststor"| BlockDrv

    Guest ==>|"Virtqueue I/O"| VirtIO
    VirtIO ==>|"bdrv_co_preadv / pwritev / pdiscard"| BlockDrv
    BlockDrv ==>|"dlsym Zero-Malloc Iovec"| DlOpen
    DlOpen ==> FFI
    FFI ==> VolEng
    FFI -.->|"Spawn"| LeaseTask
    LeaseTask <-->|"gRPC AcquireVolumeLease + Map"| Mon
    VolEng ==>|"RDMA RoCEv2 / QUIC mTLS"| OSD1
    OSD1 ==>|"Parallel Quorum Replication"| OSD2
    OSD1 ==>|"Parallel Quorum Replication"| OSD3
```

### 1.2. Native Volume Attach & Direct I/O Sequence

```mermaid
sequenceDiagram
    autonumber
    actor User as OpenStack User
    participant Nova as nova-compute
    participant Cinder as cinder-volume (RustStorDriver)
    participant Libvirt as libvirtd
    participant QEMU as QEMU (block/ruststor.c)
    participant LibClient as libclient.so (Rust FFI)
    participant Mon as RustStor Monitor (:6001)
    participant OSD as RustStor OSDs (RDMA/QUIC)

    User->>Nova: openstack server add volume vm vol-id
    Nova->>Cinder: initialize_connection(volume, connector)
    Cinder-->>Nova: driver_volume_type=ruststor, name=1/volume-uuid, hosts=[203.0.113.11:6001]
    Nova->>Libvirt: attachDeviceFlags(disk type=network protocol=ruststor)
    Libvirt->>QEMU: QMP blockdev-add driver=ruststor, pool-id=1, image=volume-uuid
    QEMU->>LibClient: dlopen(libclient.so) & dlsym(27 runtime FFI symbols)
    QEMU->>LibClient: ruststor_client_create(203.0.113.11:6001)
    LibClient->>Mon: gRPC GetClusterMap / SubscribeClusterMap
    QEMU->>LibClient: ruststor_volume_stat(pool=1, volume-uuid)
    LibClient-->>QEMU: CRustStorVolumeStat (size_bytes, stripe_size=4MiB)
    QEMU->>LibClient: ruststor_volume_acquire_lease(pool=1, volume-uuid)
    LibClient->>Mon: gRPC AcquireVolumeLease (monotonic fencing_token)

    rect rgb(235, 248, 255)
        Note over QEMU,OSD: Direct Zero-Copy I/O Path When Guest VM Writes (/dev/vdb)
        QEMU->>LibClient: ruststor_volume_aio_writev(offset, stack_iov, cb)
        LibClient->>LibClient: 4 MiB chunk striping, CoW check & per-vol encryption
        LibClient->>OSD: Writev with volume_lease_token & epoch (RDMA / QUIC)
        OSD-->>LibClient: ACK (Two-Phase WAL Quorum Committed)
        LibClient-->>QEMU: aio_co_wake(ctx)
    end
```

---

## 2. Integrated OpenStack Cinder Feature Matrix (`v1.2.149`)

All capabilities below are implemented in the RustStor Cinder Driver (`openstack-cinder-driver/ruststor/`) and backed by unit and Tempest test suites:

| Feature Category | Cinder Method / Capability | Status | Implementation Highlights |
| :--- | :--- | :---: | :--- |
| **Core Volume Lifecycle** | `create_volume` / `delete_volume` | ✅ Integrated | Thin-provisioned volume creation and deterministic $O(1)$ asynchronous OSD garbage collection. |
| | `extend_volume` | ✅ Integrated | Zero-downtime online expansion committed via OpenRaft + QEMU `.bdrv_co_truncate` / guest resize. |
| | `get_volume_stats` | ✅ Integrated | Live physical capacity (`total_gb`, `free_gb`), multi-attach, and replication capability reporting from OSD telemetry. |
| | `initialize_connection` / `terminate_connection` | ✅ Integrated | Dual-mode: Native in-process QEMU/Libvirt (`ruststor://`) or NVMe-oF TCP/RDMA with ANA multipathing. |
| **Snapshots & Clones** | `create_snapshot` / `delete_snapshot` | ✅ Integrated | Instant zero-copy Redo-Model snapshots with ghost snapshot protection and `MgrSnapshotGuard`. |
| | `revert_to_snapshot` | ✅ Integrated | Lease-fenced atomic rollback (`RaftRequest::RollbackSnapshot`) with automatic async GC of discarded head chunks. |
| | `create_volume_from_snapshot` / `create_cloned_volume` | ✅ Integrated | $O(1)$ writable clones backed by $O(1)$ `AncestorLineageCache` (eliminating deep-chain read degradation). |
| **Glance Image Acceleration** | `clone_image` | ✅ Integrated | **$O(1)$ Glance Fast-Clone**: Clones raw Glance images stored on `ruststor://` or `cinder://` with zero network copy and automatic resize. |
| | `copy_volume_to_image` | ✅ Integrated | Direct export of RustStor volumes back into OpenStack Glance images. |
| **Live Migration & Shared Disks** | **Zero-Downtime VM Live Migration** | ✅ Integrated | Seamless `lease-id` handover and `.bdrv_co_invalidate_cache` between source and destination Compute Nodes. |
| | `multiattach` (`multiattach = True`) | ✅ Integrated | Active-Active multi-VM block attachment (for Oracle RAC, OCFS2, GFS2) + Active-Standby lease-fenced NVMe-oF gateways. |
| **Dynamic Policy & Migration** | `retype` (In-Place) | ✅ Integrated | Live on-the-fly **QoS group** (`update_volume_qos`) and **inline compression** (`LZ4`/`Zstd`, `set_volume_compression`) updates without VM shutdown. |
| | `migrate_volume` / `update_migrated_volume` | ✅ Integrated | **Storage-Assisted Cross-Pool Migration**: Direct OSD-to-OSD chunk migration over the RDMA/QUIC backend mesh—zero hypervisor CPU or management-network traffic. |
| **Consistency Groups** | `create_group` / `update_group` / `delete_group` | ✅ Integrated | Multi-volume consistency group lifecycle for multi-disk databases (e.g., DB Data + WAL volumes). |
| | `create_group_snapshot` / `delete_group_snapshot` / `create_group_from_src` | ✅ Integrated | **Single-Raft Atomic Multi-Volume Snapshots** sharing an identical cluster epoch, integrated with Nova Guest Freeze/Thaw quiescing. |
| **Import / Export & S3 Backup** | `manage_existing` / `unmanage` / `get_manageable_volumes` | ✅ Integrated | Zero-copy $O(1)$ logical metadata rename (`RaftRequest::RenameVolume`) to import/release existing volumes without moving data. |
| | `manage_existing_snapshot` / `unmanage_snapshot` / `get_manageable_snapshots` | ✅ Integrated | Zero-copy import/release of existing backend snapshots into Cinder management. |
| | `backup_volume` / `restore_backup` + Schedules | ✅ Integrated | **Storage-Assisted S3/MinIO Backup**: Streams sparse chunks directly from OSDs with token-bucket QoS rate limiting + MGR backup scheduling (`get/set_backup_schedule`). |
| **Cinder Replication v2.1 (DR)** | `failover_host` / `failover` / `failover_completed` | ✅ Integrated | Cross-cluster **Async Volume Mirroring DR (`rs-mirror`)**: Snapshot-diff incremental replication (`enable`, `disable`, `sync`, `promote`, `demote`, `resync`, and non-disruptive `drill`). |

---

## 3. Architectural Highlights of Advanced OpenStack Workflows

### 3.1. Storage-Assisted Cross-Pool Migration (Zero Hypervisor Load)
Instead of falling back to host-assisted block copying over the compute/management network, `migrate_volume` performs an $O(1)$ snapshot + cross-pool clone + background OSD-to-OSD flatten over RustStor's dedicated RDMA/QUIC cluster fabric, leaving compute hosts and guest VMs completely unaffected.

### 3.2. Atomic Consistency Groups with Nova Quiescing
For multi-volume databases, `create_group_snapshot` pairs Nova's filesystem **Freeze/Thaw** with a single atomic `RaftRequest::CreateGroupSnapshot` entry so every volume in the group is frozen at the exact same cluster `epoch`.

### 3.3. Cross-Cluster Disaster Recovery (Cinder Replication v2.1)
When a primary site fails, executing Cinder host failover (`failover_host`) invokes RustStor's `promote_volume_mirror` across replicated volumes, lifting the `Secondary` write fence immediately while supporting non-disruptive DR testing (`drill_volume_mirror`) and automated `resync` upon primary site recovery.
