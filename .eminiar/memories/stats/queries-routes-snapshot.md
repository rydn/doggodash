---
name: stats/queries-routes-snapshot
kind: decision
tags: [phase-5, stats, routes, held-out]
related: [file:apps/server/src/stats/queries.ts, file:apps/server/src/stats/routes.ts, file:apps/server/src/stats/snapshot.ts]
created: 2026-12-04T15:39:41.817Z
updated: 2026-12-04T15:39:41.817Z
---

Phase 5 T9 (swarm run 20261204-cccd19 task #169, 2026-12-04): apps/server/src/stats/{queries,routes,snapshot}.ts with tests test/stats/{queries,routes}.test.ts.
- registerStatsRoutes(app, Pick<Services, db|clock|settings|config|paths|log|secrets> & {stats: StatsService}, {snapshots?}) registers all 10 statsRoutes; http/server.ts wiring is T15's.
- Baseline flags are computed at read time (no table): history = '*' rollup_day rows of the 28 days before the day; a day counts only when its household (dog_key 0) row exists; a dog with no row on a built day counts 0; coverage = analysed share for vision metrics, listening share for bark metrics; partial bits activity|coverage or barks|coverage exclude a day.
- Quality shares are clamped to [0,1]; expected_ms is scaled to built_ms for a day built before its end, so today grades on the time so far.
- Held-out guard (K2): heldOutStaleDays = days touched by a held_out identity span whose updated_ms >= the day's min rollup_day.built_ms (or never built). Those days are dropped from every per-dog (>0) answer and household togetherMs/pairs read 0, until the day is rebuilt. The builders already put fresh held-out tracks under -2; the guard covers rollups built before a span was created/changed.
- Series with camera '*' uses `camera_id IN (SELECT id FROM cameras)` so SQLite searches the PK (camera_id, minute_ms); EXPLAIN is tested. Bucket math casts the bound step to INTEGER (better-sqlite3 binds numbers as REAL). Measured on a year of minute rows (1.3M rows): 31 d step 3600 ~32 ms, 31 d step 60 ~110 ms.
- Heat stills (U7): HeatSnapshots cuts a full frame at the newest track of the preset (last 14 d) via coveringSegment + ffmpeg, cached at <data>/stats/snapshots/<cam>/<preset>.jpg (0600) for 24 h by the service clock (not file mtime, so fake clocks work); a stale still keeps answering when footage is gone; preset 0 only on a camera that never had presets.
