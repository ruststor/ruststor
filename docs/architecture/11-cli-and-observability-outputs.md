# CLI & Real-Time Cluster Observability Outputs (`rsadmin` `v1.2.149`)

> **Applicable Version**: RustStor `v1.2.149`  
> **Note**: All outputs below follow the exact formatting emitted by `rsadmin` (`rsadmin/src/commands/`), with cluster subnets and hostnames normalized to RFC 5737 documentation ranges (`203.0.113.0/24` Public, `198.51.100.0/24` Cluster, `node-1..4`). Every command also supports `--json` for automation and monitoring integration.

---

## 1. Enterprise Cluster Status — Healthy Dual-Plane RDMA Cluster (`rsadmin cluster status`)

Shows real-time `MON` OpenRaft quorum, Active/Standby `MGR` modules, Dual-Plane RoCEv2 transport split (`public_network` vs. `cluster_network`), PG health, per-network bandwidth, and all 11 cluster background workers:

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
    flapper:    active (0 quarantined OSDs)
    backup:     active (12 tasks cataloged)
    qos:        active (dynamic token bucket enforcement, 2 pools, 4 custom groups, 0 throttled ops)
    reconciler: active (peering & CRUSH placement sweep, 384/384 PGs clean, 12 upmap)
    backfill:   active (priority recovery governor, 0/16 slots active, 0 degraded objects)
    flusher:    active (deferred direct I/O cache, WAL 1.2 GiB / 64.0 GiB [1.9%], queue 0 PGs)
    governor:   active (memory cache bounds, RSS 13.2 GiB / 64.0 GiB [20.6%])
    trim:       active (NVMe asynchronous discard, DATA 12.1 TiB / 122.9 TiB, max wear 1%)
    mesh:       active (public: 8 rdma / 0 quic | cluster: 8 rdma / 0 quic osds, 0 fallbacks)
```

---

## 2. Cluster Status During Active Recovery / Backfill (`rsadmin cluster status`)

When an OSD restarts or is drained for maintenance, `rsadmin cluster status` surfaces live recovery throughput, ETA, active backfill governor slots, and CRC integrity verification:

```text
$ rsadmin cluster status
  cluster:
    id:     7c9e6679-7425-40de-944b-e07fc1f90ae7
    health: HEALTH_WARN
            [WRN] 12 PGs degraded (backfilling in progress)

  services:
    mon: 3 daemons, quorum leader mon.1 (203.0.113.11:6001), followers mon.2, mon.3 (epoch 1432)
    mgr: rs-mgr-1(active, since 14d), standbys: rs-mgr-2, rs-mgr-3 [203.0.113.11:8081, pid 11054]
         modules: balancer: on (upmap, score: 0.012), prometheus: on (203.0.113.11:8081), scrub: active, crash: on
    osd: 8 osds: 8 up, 8 in (100% Dell ISE PS1010 RI U.2)
         transport (public  203.0.113.0/24): 8 rdma, 0 quic (client & control path)
         transport (cluster 198.51.100.0/24): 8 rdma, 0 quic (replication & recovery path, auto fallback ready)
         hosts: 203.0.113.11/198.51.100.11 (2 osds), 203.0.113.12/198.51.100.12 (2 osds), 203.0.113.13/198.51.100.13 (2 osds), 203.0.113.14/198.51.100.14 (2 osds)

  data:
    pools:   2 pools (default_pool: RF=3, min_size=2; ec_4_2_pool: RF=6, min_size=4), 384 pgs
    objects: 1,248,640 objects, 4.76 TiB logical (12.14 TiB raw allocated)
    usage:   12.14 TiB used, 110.74 TiB / 122.88 TiB avail (9.88% full)
    pgs:     372 active+clean
             12 active+degraded (4 recovering)

  recovery / backfill:
    degraded:    3,840 / 1,248,640 objects degraded (0.308%)
                 15.0 GiB / 4.76 TiB degraded data (0.31%)
    throughput:  1.42 GiB/s, 364 objects/s
    progress:    74.2% completed, ETA: 10s
    concurrency: 4/16 active backfill slots (governor: active)
    integrity:   0 unfound, 0 inconsistent (all CRCs verified)

  io:
    client:          980.2 MiB/s rd, 294.5 MiB/s wr, 250931 op/s rd, 75392 op/s wr (lat p50: <100µs, p99: 100-500µs since OSD start)
    public_network:  310.8 MiB/s rx, 1.01 GiB/s tx (203.0.113.0/24, total: 18.5 TiB rx / 64.4 TiB tx)
    cluster_network: 2.04 GiB/s rx, 2.05 GiB/s tx (198.51.100.0/24, total: 38.2 TiB rx / 38.4 TiB tx)
    recovery io:     1.42 GiB/s rd, 1.42 GiB/s wr, 364 op/s
```

---

## 3. Cluster Daemons & Telemetry Matrix (`rsadmin ps`)

Aggregates live daemon version, `PID`, physical RSS memory, cgroup memory limit, uptime, and refresh age across every `MON`, `MGR`, and `OSD` host:

```text
$ rsadmin ps
================================================================================
            RUSTSTOR CLUSTER DAEMONS & BACKGROUND PROCESSES MATRIX              
================================================================================
DAEMON   HOST / ADDRESS       ROLE      STATE         VERSION  PID    MEM USED  MEM LIMIT  AGE     REFRESHED  DETAILS
mon.1    203.0.113.11:6001    Leader    UP (Quorum)   1.2.149  10421  43.0 MiB  512.0 MiB  14d 6h  0s ago     Term: 12, Commit: 84219
mon.2    203.0.113.12:6001    Follower  UP (Quorum)   1.2.149  10423  32.5 MiB  512.0 MiB  14d 6h  1s ago     Term: 12, Commit: 84219
mon.3    203.0.113.13:6001    Follower  UP (Quorum)   1.2.149  10425  32.6 MiB  512.0 MiB  14d 6h  1s ago     Term: 12, Commit: 84219
mgr.1    203.0.113.11:8081    Active    UP (Active)   1.2.149  11054  11.6 MiB  1.0 GiB    14d 6h  1s ago     reconciler=ACTIVE, balancer=upmap
mgr.2    203.0.113.12:8081    Standby   UP (Standby)  1.2.149  11058  10.2 MiB  1.0 GiB    14d 6h  1s ago     standby ready
osd.1    node-1:6101          OSD       UP / IN       1.2.149  12001  1.61 GiB  8.0 GiB    14d 6h  1s ago     rdma/rdma, numa=1, pgs=144
osd.2    node-1:6102          OSD       UP / IN       1.2.149  12002  1.58 GiB  8.0 GiB    14d 6h  1s ago     rdma/rdma, numa=1, pgs=144
osd.3    node-2:6101          OSD       UP / IN       1.2.149  12003  1.51 GiB  8.0 GiB    14d 6h  1s ago     rdma/rdma, numa=1, pgs=144
osd.4    node-2:6102          OSD       UP / IN       1.2.149  12004  1.56 GiB  8.0 GiB    14d 6h  1s ago     rdma/rdma, numa=1, pgs=144
osd.5    node-3:6101          OSD       UP / IN       1.2.149  12005  1.40 GiB  8.0 GiB    14d 6h  1s ago     rdma/rdma, numa=1, pgs=144
osd.6    node-3:6102          OSD       UP / IN       1.2.149  12006  1.35 GiB  8.0 GiB    14d 6h  1s ago     rdma/rdma, numa=1, pgs=144
osd.7    node-4:6101          OSD       UP / IN       1.2.149  12007  1.48 GiB  8.0 GiB    14d 6h  1s ago     rdma/rdma, numa=1, pgs=144
osd.8    node-4:6102          OSD       UP / IN       1.2.149  12008  1.52 GiB  8.0 GiB    14d 6h  1s ago     rdma/rdma, numa=1, pgs=144
```

---

## 4. Storage Capacity & Pool Quota Usage (`rsadmin df`)

Displays cluster-wide raw NVMe capacity alongside per-pool logical vs. raw allocation, replication/EC profile, and configured byte/object quotas:

```text
$ rsadmin df
--- RAW STORAGE ---
╭───────────┬───────────┬──────────┬────────────╮
│ TOTAL RAW │ AVAIL RAW │ USED RAW │ % RAW USED │
├───────────┼───────────┼──────────┼────────────┤
│ 122.9 TiB │ 110.7 TiB │ 12.1 TiB │ 9.88%      │
╰───────────┴───────────┴──────────┴────────────╯

--- POOLS ---
╭──────────────┬────┬──────────────┬──────┬─────────┬─────────┬──────────┬───────────┬─────────────┬────────────┬────────╮
│ POOL         │ ID │ TYPE         │ SIZE │ STORED  │ OBJECTS │ RAW USED │ MAX AVAIL │ QUOTA BYTES │ QUOTA OBJS │ % USED │
├──────────────┼────┼──────────────┼──────┼─────────┼─────────┼──────────┼───────────┼─────────────┼────────────┼────────┤
│ default_pool │ 1  │ replicated   │ 3    │ 3.18 TiB│ 833617  │ 9.54 TiB │ 36.9 TiB  │ unlimited   │ unlimited  │ 7.93%  │
│ ec_4_2_pool  │ 2  │ erasure(4+2) │ 6    │ 1.58 TiB│ 415023  │ 2.37 TiB │ 73.8 TiB  │ 20.0 TiB    │ unlimited  │ 7.90%  │
╰──────────────┴────┴──────────────┴──────┴─────────┴─────────┴──────────┴───────────┴─────────────┴────────────┴────────╯
```

---

## 5. Smart PG Upmap Balancer Scoring Matrix (`rsadmin balancer status`)

Reports both **Total PG Imbalance Score** and **Primary PG (Raft Leader) Imbalance Score** across hosts and OSDs:

```text
$ rsadmin balancer status
=== Smart Balancer Status & Scoring Matrix ===
Mode:               upmap
Optimization Score: 0.000 (target: < 0.050) [OPTIMAL]
Primary PG Score:   0.000 (target: < 0.050) [OPTIMAL]
Pending Moves:      0
In-Progress Moves:  0
Optimized PGs:      12
Interval:           60 seconds
Active Window:      00:00 - 24:00 (24/7)
Min Cluster Util:   40.0%
Min Deviation:      5.0%

--- Current Storage Metrics ---
Avg Cluster Util:   9.88%
Max OSD Deviation:  0.42%

--- Host & Node Distribution ---
Host: node-1       | 288 PGs (96  Primaries)
Host: node-2       | 288 PGs (96  Primaries)
Host: node-3       | 288 PGs (96  Primaries)
Host: node-4       | 288 PGs (96  Primaries)

--- OSD PG & Primary (Leader) Distribution ---
OSD.1              | 144 PGs (48  Primaries)
OSD.2              | 144 PGs (48  Primaries)
OSD.3              | 144 PGs (48  Primaries)
OSD.4              | 144 PGs (48  Primaries)
OSD.5              | 144 PGs (48  Primaries)
OSD.6              | 144 PGs (48  Primaries)
OSD.7              | 144 PGs (48  Primaries)
OSD.8              | 144 PGs (48  Primaries)
```
