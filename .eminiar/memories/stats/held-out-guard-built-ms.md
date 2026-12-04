---
name: stats/held-out-guard-built-ms
kind: decision
tags: []
related: [file:apps/server/src/stats/queries.ts, file:apps/server/src/stats/heat.ts, file:apps/server/src/stats/day.ts, file:apps/server/src/stats/routes.ts]
created: 2026-12-04T17:01:50.493Z
updated: 2026-12-04T17:04:12.669Z
---

Held-out guard timing (swarm run 20261204-cccd19 tasks #176/#177, review F2/F3, 2026-12-04). heldOutStaleDays(conn, from, to, tz, heatNight?: NightWindow): without heatNight it judges rollup_day (min built_ms, calendar days). With heatNight (the heat reader passes rc.night) it judges heat_grid: min(heat_grid.built_ms) per day, and a day is touched when the span overlaps heatRange(day).range. A wrapping night runs into D+1 until endHour, so a span on D+1 before endHour marks D (and not D+1, whose heat range starts at endHour). ReadContext now has a required `night` (routes.ts reads settings.stats.night). rebuildHeat on a skipped day calls dropHeldOutDogGrids: if a held_out span overlapping heatRange(day).range has updated_ms >= min(built_ms) of the day's dog_key>0 grids, those grids are deleted (household/-3/-4 kept). rebuildDay: when activity or barks are carried over (past their horizon), built_ms keeps the previous min(built_ms) of the day ("identities as of"), so a held-out span created later keeps per-dog answers hidden.
