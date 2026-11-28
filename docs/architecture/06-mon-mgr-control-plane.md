# MON & MGR Architectural Decoupling: Detailed Specification of Roles and Features

> **Living Specification**  
> Architectural Layer: Core Architecture (Living Architecture Specs)  
> Related RFC: RFC 112: MON & MGR Decoupling Architecture  
> Applicable Version: RustStor v1.2.149

---

## 1. Background & Technical Motivation (Decoupling Motivation)

In early versions of RustStor, the `monitor` daemon was built around a monolithic architecture (**Monolithic Monitor**). Every service—from the Raft consensus kernel to background administrative tasks—ran inside a single process:

```
[ MONOLITHIC MONITOR (Before Decoupling) ]
┌─────────────────────────────────────────────────────────────────────────────┐
│                             Tokio Async Runtime                             │
│                                                                             │
│  ┌───────────────────────┐  ┌───────────────────────┐  ┌─────────────────┐  │
│  │  OpenRaft Consensus   │  │ OSD Failure Detector  │  │ Smart Balancer  │  │
│  │  Heartbeat: 200ms     │  │ Heartbeat Scan: 1s    │  │ Graph Balancing │  │
│  └───────────────────────┘  └───────────────────────┘  └─────────────────┘  │
│  ┌───────────────────────┐  ┌───────────────────────┐  ┌─────────────────┐  │
│  │ Prometheus Exporter   │  │   Backup Scheduler    │  │  Dynamic QoS &  │  │
│  │  Cluster-wide scrape  │  │   Snapshot Trigger    │  │  GC Coordinator │  │
│  └───────────────────────┘  └───────────────────────┘  └─────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 1.1. Existential Risk: Election Storms & Quorum Degradation
- **Real-Time Sensitivity of OpenRaft**:
  - `heartbeat_interval`: 200ms.
  - `election_timeout`: 500ms – 800ms.
- **Event Loop Starvation**:
  - When the **Prometheus Exporter** receives periodic HTTP GET `/metrics` scrapes from monitoring systems, it must traverse the entire `ClusterMap`, iterate over dozens of OSD heartbeats (including full latency histograms), and scan thousands of `Placement Groups` to render the text exposition format.
  - When the **Smart Balancer** executes multi-dimensional graph placement optimization across hundreds of thousands of PGs, it saturates CPU continuously.
  - When the **Backup Scheduler** scans all volume metadata to evaluate snapshot schedules.
- **Impact**: Compute-heavy workloads stall the Monitor's Tokio runtime threads for > 500ms. Follower Monitors miss heartbeats past their timeout, falsely conclude the Leader is dead, and immediately trigger new Leader elections (`VoteRequest`). As nodes repeatedly contend for leadership, an **Election Storm** erupts, paralyzing the Control Plane—OSDs stop receiving updated ClusterMaps and client I/O stalls across the cluster (Client Write Stalls).

---

## 2. Decoupled Architecture Overview

To strictly protect the stability of the Raft Quorum, RustStor separates responsibilities into two distinct planes with fundamentally different design philosophies:

```
                  +----------------------------------------------+
                  |         Administrative Layer (rsadmin / UI)   |
                  +----------------------+-----------------------+
                                         |
                                         v
                         +-------------------------------+
                         |   RustStor Manager (rs-mgr)   |
                         |   (Out-of-Quorum Management)  |
                         +---------------+---------------+
                                         |
                         +----------------------------------------+
                         | • Active/Standby Lease Coordinator     |
                         | • Prometheus HTTP Exporter             |
                         | • Smart Placement Balancer (pg_upmap)  |
                         | • Centralized Auto-Healing Scrubber    |
                         | • Native Cluster Orchestrator (rsorch) |
                         | • Async Mirror DR & Backup Schedulers  |
                         | • Tiering, Snapshot Guard, QoS & GC    |
                         | • REST / Admin HTTP API                |
                         +-------------------+--------------------+
                                         |
               gRPC Control Plane Channel (Propose / Subscribe)
                                         |
                                         v
+----------------------------------------------------------------------------------+
|                            MON Quorum Plane (OpenRaft)                           |
|                                                                                  |
|   +-----------------------+  +-----------------------+  +--------------------+   |
|   |  Monitor 1 (Leader)   |  | Monitor 2 (Follower)  |  | Monitor 3 (Follower)|  |
|   |  (Pure Raft Quorum)   |  | (Pure Raft Quorum)    |  | (Pure Raft Quorum) |   |
|   +-----------------------+  +-----------------------+  +--------------------+   |
|               \                         |                        /               |
|                ================ Raft Replication ===============                 |
+----------------------------------------------------------------------------------+
                                         |
                                 ClusterMap Updates
                                         v
                     +---------------------------------------+
                     |         Data Plane (OSD Cluster)      |
                     +---------------------------------------+
```

### Design Invariants
1. **MON (Consensus Quorum Plane — CP System)**:
   - **Consistency First**: Exclusively responsible for OpenRaft log replication, deterministic state machine transitions, monotonic Epoch increments, and OSD liveness failure detection.
   - **Pure Quorum Mode by Default**: The Monitor does not expose the heavy cluster-wide Prometheus exporter, nor does it run the background balancer or backup scheduler.
2. **MGR (Management Plane — `rs-mgr` — AP System)**:
   - **Availability First**: Executes completely **Out-of-Quorum**. If the MGR process crashes, restarts, or saturates 100% CPU, the Monitor Quorum and client read/write paths remain **COMPLETELY UNAFFECTED**.
   - **Asymmetric Proposal Mechanism**: MGR never mutates cluster state directly. Instead, it submits proposals (`ProposeCommand` / gRPC requests such as `SetPgUpmap`) to the MON Leader, which commits them through the Raft Log.

---

## 3. Detailed Feature Specification: MON (Monitor Daemon)

Crate: `sds_project/monitor` | Binary: `monitor`

MON is the distributed cluster state coordination kernel, composed of the following subsystems:

| Component | Module Path | Responsibilities & Details |
| :--- | :--- | :--- |
| **OpenRaft Engine** | `src/raft/` | Manages the OpenRaft v0.9 consensus lifecycle (Leader, Candidate, Follower), handling `Vote`, `AppendEntries`, and `InstallSnapshot` RPCs. |
| **Log Store** | `src/raft/log_store.rs` | Persists the Raft Log on the embedded `redb` database using zero-copy serialization (`bincode`). Supports log purging and truncation. |
| **State Machine Store** | `src/raft/sm_store.rs` | Persists the active `ClusterMap` state on `redb` (`ClusterState` snapshot). |
| **Mutation Dispatcher** | `src/raft/apply_*.rs` | Applies deterministic mutations upon Raft Log commit: `apply_cluster.rs` (OSD, Host), `apply_pool.rs` (Pool CRUD, EC profiles, quotas, `pg_num` split/merge, `pg_upmap`), `apply_volume.rs` (Volume CRUD & mirror state), `apply_snapshot.rs` & `apply_group_snapshot.rs` (Snapshot, Atomic Group Snapshot, Rollback, Flatten), and `apply_gateway.rs` (NVMe-oF/VDUSE/NBD gateways & volume leases). |
| **OSD Failure Detector** | `src/failure_detector.rs` | Runs a 1-second loop checking liveness of all OSDs. If an OSD fails to send a heartbeat within `osd_heartbeat_grace_period` (default 20s), MON transitions the OSD to `Down` and subsequently `Out` to trigger PG recovery/rebalancing. Also detects slow drives (`slow_disks`) and suppresses flapping OSDs (`dampened`). |
| **Monotonic Leader Leases** | `src/service/cluster.rs` | Grants real-time leases to the Leader, enabling immediate metadata reads (`GetClusterMap`) without incurring a Raft write round-trip. |
| **ClusterMap & Push Stream** | `src/service/cluster_map.rs` | Maintains a monotonically increasing Epoch counter (`epoch`) and pushes live `MapUpdateNotification` events to OSDs and Clients over `SubscribeClusterMap` gRPC streams (eliminating polling lag). |
| **Cluster Membership** | `src/service/cluster.rs` | Coordinates adding and removing Monitor members (`AddMon`, `RmMon`) as well as initial cluster bootstrapping (`Bootstrap`). |
| **gRPC Control Plane Server** | `src/service/grpc.rs` | Listens on port `6001` (Tonic gRPC), exposing RPCs for DataNodes (OSD registration, heartbeats, peer failure reports) and Clients (`ClusterMap` fetches, volume lease acquisition). |
| **Local Admin Socket** | `src/main.rs` | Exposes the UNIX domain socket `/var/run/ruststor/mon.<id>.asok`, allowing `rsadmin` to dynamically adjust log levels (`log_level`) and dump local performance counters (`perf_dump`) without traversing the network. |

---

## 4. Detailed Feature Specification: MGR (Manager Daemon)

Crate: `sds_project/mgr` | Binary: `rs-mgr`

MGR operates the Management Plane, offloading all compute-intensive and operational workloads from MON:

| Component | Module Path | Responsibilities & Details |
| :--- | :--- | :--- |
| **Active/Standby Lease** | `src/lease.rs` | Coordinates leader election among multiple `rs-mgr` instances via Monitor leases so only one Active MGR schedules mutations while Standbys remain ready for instant failover. |
| **Prometheus HTTP Exporter** | `src/exporter.rs`, `exporter_net.rs`, `exporter_workers.rs` | Serves HTTP on `:8081/metrics`. Exposes comprehensive real-time telemetry in Prometheus 0.0.4 exposition format for Grafana and Alertmanager (see Section 5). |
| **Smart Placement Balancer** | `src/balancer.rs` | Periodically executes the dual-score PG distribution algorithm (Total PG & Primary PG imbalance scores) respecting failure domains, proposing `SetPgUpmap` / `RmPgUpmap` (including zero-backfill Primary Swaps) with token-bucket throttling. |
| **Centralized Auto-Healing Scrubber** | `src/scrubber.rs` | Ranks candidate PGs across 4 priority tiers (`P0` inconsistent auto-healing → `P3` routine deep-scrub), enforces per-OSD/cluster concurrency limits (`max_concurrent_per_osd`, `max_concurrent_cluster`), off-peak scheduling windows, and global `osd_noscrub`. |
| **Native Cluster Orchestrator** | `src/orch/` | Manages declarative host, device, and daemon specs (`rsorch`) via mTLS `rs-agent`, including plan/approve/apply reconciliation, host maintenance/drain, and 4-wave zero-downtime rolling upgrades. |
| **Async Mirror DR Scheduler** | `src/mirror_scheduler.rs` | Drives RPO-interval cross-cluster snapshot-diff replication (`rs-mirror`), monitoring `MIRROR_RPO_LAG` and `MIRROR_SPLIT_BRAIN` health conditions. |
| **Automated Backup Scheduler** | `src/backup_scheduler.rs` | Periodically evaluates volume backup policies and cron schedules (Hourly, Daily, Weekly), triggering point-in-time snapshots (`CreateSnapshot`) and coordinating offsite backup transfers. |
| **Snapshot Guard** | `src/snapshot_guard.rs` | Protects active parent snapshots referenced by clones or mirror/backup jobs from accidental deletion. |
| **Tiering Scheduler** | `src/tiering_scheduler.rs` | Orchestrates automated storage tiering policies across pools and device classes. |
| **Dynamic QoS Adjuster** | `src/qos_adjuster.rs` | Monitors P99 read/write latencies and disk error rates from heartbeat histograms, dynamically tuning per-tenant IOPS and bandwidth rate-limiting tokens (Tenant QoS). |
| **GC Coordinator** | `src/gc.rs` | Manages the Garbage Collection Queue, scanning logically deleted chunks, extents, and snapshots to dispatch physical space reclamation commands to OSDs. |
| **REST Admin HTTP API** | `src/admin_api.rs` | Serves a RESTful HTTP API on `:8080/api/v1/...`, providing JSON endpoints for the Web Dashboard, RS-Admin UI, and DevOps automation scripts (`/health`, `/osds`, `/pools`, `/balancer`, `/scrub`). |

---

## 5. Prometheus Metrics Matrix Specification (`rs-mgr` `:8081/metrics`)

The `rs-mgr` daemon provides full observability across the RustStor cluster:

### 5.1. Cluster Health Metrics
- `rs_cluster_epoch`: Current `ClusterMap` Epoch number.
- `rs_cluster_health`: Integer cluster health state (`0 = OK`, `1 = WARN`, `2 = ERR`).
- `rs_cluster_health_status`: Floating-point representation of cluster health state.
- `rs_cluster_dampened_osds`: Total number of OSDs currently isolated (dampened) due to repeated flapping.
- `rs_cluster_slow_disks`: Total number of OSDs reporting disk response latencies exceeding `slow_disk_threshold_ms`.
- `rs_cluster_pgs_degraded`: Total number of Placement Groups currently in `Degraded` state.

### 5.2. OSD Telemetry Metrics
- `rs_osd_state{osd="osd.<id>", host="..."}`: OSD liveness state (`1 = Up`, `0 = Down`).
- `rs_osd_slow_disk_detected{osd="osd.<id>"}`: Performance degradation alert flag (`1 = Slow`, `0 = Normal`).
- `rs_osd_dampened{osd="osd.<id>"}`: Flap-dampening state flag (`1 = Dampened`).
- `rs_osd_capacity_bytes{osd="osd.<id>"}`: Total raw physical capacity of the NVMe device.
- `rs_osd_used_data_bytes{osd="osd.<id>"}`: Capacity currently consumed by user data.
- `rs_osd_used_wal_bytes{osd="osd.<id>"}`: Capacity currently consumed by the WAL partition.
- `rs_osd_used_meta_bytes{osd="osd.<id>"}`: Capacity currently consumed by the embedded `redb` metadata store.
- **Latency Histogram Buckets** (fine-grained latency distribution):
  - `rs_osd_primary_write_latency_ops{osd="osd.<id>", le="100us|500us|1ms|5ms|500ms|500ms+"}`
  - `rs_osd_primary_read_latency_ops{osd="osd.<id>", le="..."}`
  - `rs_osd_local_write_latency_ops{osd="osd.<id>", le="..."}`
  - `rs_osd_local_read_latency_ops{osd="osd.<id>", le="..."}`
  - `rs_osd_wal_write_latency_ops{osd="osd.<id>", le="..."}`

### 5.3. Placement Group (PG) Metrics
- `rs_pg_num_objects{pg="<pool>.<seed>"}`: Total number of objects stored in the PG.
- `rs_pg_num_bytes{pg="<pool>.<seed>"}`: Total logical byte size of the PG.
- `rs_pg_write_ops{pg="<pool>.<seed>"}` / `rs_pg_write_bytes`: Write I/O operation count and byte throughput.
- `rs_pg_read_ops{pg="<pool>.<seed>"}` / `rs_pg_read_bytes`: Read I/O operation count and byte throughput.
- `rs_pg_state_code{pg="<pool>.<seed>"}`: Integer bitmask encoding the PG state.
- `rs_pg_state{pg="<pool>.<seed>", state="Active|Clean|Degraded|Recovering|Down..."}`: Logical PG state flags.
- `rs_pg_scrub_corruptions_detected{pg="<pool>.<seed>"}`: Number of bit-rot or replica mismatch errors detected by periodic scrubbing (Scrubber).

---

## 6. MON–MGR Communication & Coordination Flow

```mermaid
sequenceDiagram
    autonumber
    participant MON as Monitor (Pure Quorum)
    participant MGR as Manager (rs-mgr)
    participant PROM as Prometheus / Grafana
    participant OSD as OSD DataNodes

    Note over MON: Pure OpenRaft Quorum (CP)<br/>Manages Consensus & Heartbeats only
    Note over MGR: Out-of-Quorum Management (AP)<br/>Runs Balancer, Exporter, Backup
    
    OSD->>MON: Heartbeat (stats, capacity, latency buckets)
    MON->>MON: Update heartbeat map & OSD state
    
    rect rgb(240, 248, 255)
    Note over MGR,MON: MGR periodically synchronizes cluster state
    MGR->>MON: GetClusterMap / GetClusterStats (gRPC)
    MON-->>MGR: ClusterMap (OSDMap, PGMap, PoolMap, Configs)
    end

    rect rgb(255, 245, 238)
    Note over MGR: Smart Balancer optimization loop
    MGR->>MGR: Compute variance & PG placement optimization
    MGR->>MON: Propose SetPgUpmap (gRPC)
    MON->>MON: Raft Log Commit -> New Epoch generated
    MON-->>OSD: Broadcast new ClusterMap Epoch
    end

    rect rgb(245, 255, 245)
    Note over PROM,MGR: Prometheus scrapes telemetry
    PROM->>MGR: GET :8081/metrics
    MGR-->>PROM: 200 OK (Full OSD, PG, Latency metrics)
    Note over MON: MON Tokio event loop remains completely unaffected!
    end
```

---

## 7. Operations & Startup Guide

### 7.1. Network Ports Matrix

| Process | Default Port | Protocol | Purpose | Plane |
| :--- | :---: | :---: | :--- | :--- |
| **`monitor`** | `6001` | TCP (Tonic gRPC) | OpenRaft consensus, ClusterMap distribution, OSD heartbeats | Consensus Quorum |
| **`monitor`** | `8091` | HTTP (Prometheus) | Internal Raft metrics (term, state, commit index) | Process Health |
| **`rs-mgr`** | `8081` | HTTP (Prometheus) | Full cluster telemetry (OSD, PG, Health, Latency) | Management Plane |
| **`rs-mgr`** | `8080` | HTTP (REST API) | JSON APIs (`/api/v1/health`, `/osds`, `/pools`) | Admin Plane |
| **`datanode`** | `6101`+ | QUIC / RDMA / gRPC | Block I/O data path and parallel replication | Data Plane |

> **Port Warning (`:9100`)**: Do not bind the `rs-mgr` exporter to `:9100`. Prometheus `node_exporter`
> already occupies this port across lab nodes, and `ruststor-mgr.service` is configured with `Restart=always`—a
> bind failure produces a silent crash-loop, taking down the entire management plane (balancer, scrubber, exporter)
> while MON runs in Pure Quorum mode. Also avoid `8092`/`8093` (used for monitor 2/3 metrics in single-host
> dev scripts) and `8090`/`8092` (gateway-controller). The `8081`–`8089` range is currently unallocated.

### 7.2. Starting MON (Pure Quorum Mode)
By default in recent releases, `monitor` starts in Pure Quorum mode:
```bash
# Start Monitor Node 1
rs-mon \
  --node-id 1 \
  --addr 198.51.100.11:6001 \
  --metrics-addr 0.0.0.0:8091 \
  --db-path /var/lib/ruststor/mon_1/raft.db \
  --init
```
*(Note: The `--disable-mgr` flag may still be passed for strict backward compatibility.)*

For single-node local development testing without running a separate `rs-mgr` daemon:
```bash
# Embedded mode for single-node local dev (Monolithic Fallback)
rs-mon --node-id 1 --addr 127.0.0.1:6001 --enable-embedded-mgr --init
```

### 7.3. Starting the MGR Daemon (`rs-mgr`)
Start the management daemon on the management node (`node-1`):
```bash
rs-mgr \
  --node-id 1 \
  --mon-addr 198.51.100.11:6001 \
  --exporter-addr 0.0.0.0:8081 \
  --admin-addr 0.0.0.0:8080 \
  --db-path /var/lib/ruststor/mon_1/raft.db
```

### 7.4. Production Systemd Service Management
On bare-metal clusters, the two services are managed independently:
```bash
# Check service status
systemctl status ruststor-mon.service
systemctl status ruststor-mgr.service

# Stream live logs
journalctl -u ruststor-mon.service -f
journalctl -u ruststor-mgr.service -f

# Restart MGR after updating the Balancer algorithm (Zero Quorum disruption!)
systemctl restart ruststor-mgr.service
```

---

## 8. Conclusion & Architectural Benefits

1. **Absolute Raft Quorum Protection**: Moves all compute-intensive workloads (Prometheus scraping, PG Balancer graph search, backup snapshot scheduling) out of the MON process, eliminating the risk of Election Storms caused by Tokio runtime starvation.
2. **Independent Fault Isolation**: Crashes, memory leaks, or CPU exhaustion in the MGR management plane have zero impact on cluster quorum stability or client write latency.
3. **Flexible Extensibility**: Enables adding sophisticated management capabilities to MGR (such as AI-driven Predictive Disk Failure, Auto-Tiering, and Grafana alerting integrations) without increasing complexity in the core MON codebase.
