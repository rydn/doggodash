---
name: stats/retention-rollup-guard
kind: decision
tags: [phase5, retention, stats]
related: [file:apps/server/src/retention/pass.ts, file:apps/server/src/retention/index.ts, file:apps/server/src/retention/stats-guard.ts, file:apps/server/src/analytics/prune.ts, file:apps/server/src/audio/prune.ts]
created: 2026-12-04T15:06:17.221Z
updated: 2026-12-04T17:06:59.038Z
---

Phase 5 T10 (swarm run 20261204-cccd19 task #163, 2026-12-04): retention reconciled with statistics. Update (task #182, review F8): the hold-back is bounded: dirty rows first marked more than HOLD_BACK_MAX_AGE_MS (48 h) ago are not waited for (statsHoldBack bound, staleDirtyDays); retention warns once per stale day and reports status degraded while one exists. The prunes also write the stats.prunedThrough watermark (task #175). (1) Every big-table prune delete is batched (2000 rows, setImmediate between) via `batched()` exported from apps/server/src/retention/pass.ts: stream_health (rowid IN subquery, composite PK table), analytics_coverage, audio_coverage, samples, bark episodes. (2) The hourly analytics prune (retention/index.ts prune()) runs PRAGMA incremental_vacuum(VACUUM_PAGES=500) when it deleted any rows; the 5 min pass keeps its own vacuum. (3) Rollup guard (rule P3): retention/stats-guard.ts statsHoldBack reads the oldest valid rollup_dirty day, converts it with stats/time.ts dayStartMs in config.stats.timezone (null = host zone), and pruneAnalytics/pruneAudio clamp their sample, track, coverage and episode cutoffs to it (holdBackMs). Thumbnails, events_in, identity embeddings and stream_health are not held back. Logged once per held day: "prune held back for pending statistics". (4) Retention windows unchanged: samples 30 d, health 90 d (HEALTH_KEEP_MS), episodes/segments at trackRetentionDays (U3 default); rollups are never pruned and carry history.
