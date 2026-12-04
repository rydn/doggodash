---
name: stats/day-and-heat-builders
kind: decision
tags: []
related: [file:apps/server/src/stats/day.ts, file:apps/server/src/stats/heat.ts, file:apps/server/test/stats/day.test.ts, file:apps/server/test/stats/heat.test.ts]
created: 2026-12-04T15:25:48.034Z
updated: 2026-12-04T15:25:48.034Z
---

Phase 5 T7 (swarm run 20261204-cccd19 task #165, 2026-12-04): apps/server/src/stats/day.ts rebuildDay(conn, day, ctx) and heat.ts rebuildHeat(conn, day, ctx).
- rollup_day is rebuilt from the SOURCE tables (not from rollup_minute) in one transaction (DELETE day + INSERT). '*' rows are interval unions across cameras; '*' distance takes the max per-camera speed at each instant. dog_key 0 rows also carry activity of every dog-group key except -3 (other animals); 0-row distance = sum of dog keys. Pairs only on the '*' 0 row.
- Bouts = continuation chains, attributed to the day the root starts (members up to 6 h past midnight count). Duplicates never count. Longest rest bridges gaps <= 60 s (REST_BRIDGE_MS) across tracks/cameras.
- Horizons (rule P3): day groups activity, barks, health (online + expected), analysed, listening, quality (track counts), identity (embeddings count; horizon = max(quality, heat) because embeddings are pruned with the samples after 30 days). A group is rebuilt only when the day start >= its horizon; else stored columns + their hourly arrays carry over and the bit goes into horizon_flags on every row of the day.
- heat_grid: dog_key 0 = our dogs incl. unknown/hidden (they go ONLY to 0, never to a dog key), >0 dog, -3 cats/not_ours/birds, -4 persons; a day whose sample range ([D endHour, D+1 endHour)) starts before horizons.heat or horizons.activity is skipped and its grids kept.
- Zone visits: dog_id NULL -> -1, held-out uncorrected first track -> -2.
