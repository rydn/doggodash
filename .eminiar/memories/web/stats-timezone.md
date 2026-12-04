---
name: web/stats-timezone
kind: decision
tags: []
related: [file:apps/web/src/pages/stats/stats-time.ts, file:apps/web/src/pages/stats/useStatsTimeZone.ts, file:apps/web/src/pages/stats/index.tsx, file:apps/web/src/pages/stats/activity-math.ts, file:apps/web/src/pages/stats/links.ts]
created: 2026-12-04T17:02:16.803Z
updated: 2026-12-04T17:02:16.803Z
---

Web stats pages do day/hour maths in the STATS zone, never the browser zone (review F7, swarm run 20261204-cccd19 task #181, 2026-12-04). Source of the zone: /api/stats/status `.timezone` (server-resolved stats.timezone or host zone), read by apps/web/src/pages/stats/useStatsTimeZone.ts (no polling; undefined while loading; browser zone on error or a zone Intl does not know). pages/stats/index.tsx resolves it once and passes `timeZone` to tabs (StatsTabZoneProps in stats-search.ts); range tabs render "Loading…" until it is known so the first series request has the right bounds. All zone maths go through pages/stats/stats-time.ts (mirrors apps/server/src/stats/time.ts: localDayIn, localHourIn, dayStartMs, zonedDate for uPlot tzDate). browserDay() was removed; do not reintroduce new Date(y,m,d)/getHours() in stats code. Tests pin a stats zone that differs from the process zone (test/stats-fixtures.ts STATS_TZ/statsDayStart; test/stats-time.test.ts sets TZ=America/New_York vs Europe/London). Known gap: the events page still reads from/to as browser-local days.
