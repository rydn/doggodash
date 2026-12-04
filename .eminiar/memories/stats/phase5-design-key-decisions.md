---
name: stats/phase5-design-key-decisions
kind: decision
status: proposed
tags: [phase5, stats, design]
related: [file:docs/implementation_plan.md, file:packages/db/src/schema.ts, file:apps/server/src/notify/index.ts, file:apps/server/src/retention/index.ts, file:apps/server/src/analytics/prune.ts, file:apps/server/src/identity/queries.ts]
created: 2026-12-04T14:50:43.027Z
updated: 2026-12-04T14:50:43.027Z
---

Phase 5 (statistics and dashboards) design, swarm run 20261204-cccd19 task #156, 2026-12-04. Full text on the blackboard design-1..9 + tasks (T1-T16). Key decisions:
- Migration 0004_stats: new tables only (rollup_minute PK camera_id+minute_ms+dog_key; rollup_day PK day+camera_key('*' household)+dog_key with hourly/zones/kinds/pairs JSON and quality columns; heat_grid 64x36 uint32 deflated BLOB per camera x preset_key(0 = unsaved pose) x local day x period day|night x dog_key; rollup_dirty(day)). dog_key sentinels: 0 camera/household, -1 unidentified, -2 hidden (held-out uncorrected), -3 other animals (not_ours, cat, bird), -4 person (heat only), >0 dogs.id.
- Rollups are idempotent recomputes from source tables; corrections only mark ranges dirty (EventBus: activity.updated, track.identity, track.ended, bark.ended/updated, new identity.spans). Jobs: minute pass 30 s, today's rollup_day every 10 min, nightly 02:50 host-local (backup 03:30) for yesterday + rollup_dirty days.
- Never rebuild a column group from a pruned source (horizons: activity/barks/coverage trackRetentionDays, health 90 d, heat sampleRetentionDays): keep stored values, set horizon_flags. Retention prune is held back for days still in rollup_dirty.
- Held-out blind rule in stats: track START in a held-out span and no correction -> dog_key -2; unknown-animal alerts suppressed there. Reuse identity/queries.heldOutAt only.
- Stats days are local days in config stats.timezone (default host zone); hourly arrays 24 slots, DST aware.
- Baselines: median/MAD over previous 7 and 28 valid days (coverage >= 0.8), modified z >= 3.5 AND >= 2x median AND absolute floor; headline = 28-day once 14 valid days, else 7-day (5). Computed at read time, no table.
- Notify reuse: NotifyInput gains dedupeWindowMs and rateLimit; kinds stats_anomaly, long_bark, unknown_animal with toggles anomalies/longBark/unknownAnimal (default true). Camera offline already exists in health.
- Raw episodes/activity segments keep trackRetentionDays (365 d); rollups forever (user decision U3 open). Single-statement deletes of stream_health/coverage become batched; incremental_vacuum after the hourly analytics prune.
- Web: echarts (tree-shaken) + uplot via npm exact pins, lazy /stats route (tabs overview/activity/barks/places); CSP stays strict, so ECharts tooltips must be richText/custom (no inline style attributes). Every point links to existing /events or /timeline deep links.
