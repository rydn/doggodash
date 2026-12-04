---
name: stats/contracts-and-settings
kind: decision
tags: []
related: [file:packages/shared/src/api/stats.ts, file:packages/shared/src/api/system.ts, file:packages/shared/src/api/events.ts, file:packages/shared/src/server-config.ts, file:apps/server/src/config.ts, file:config/server.example.yaml]
created: 2026-12-04T15:01:13.165Z
updated: 2026-12-04T15:01:13.165Z
---

Phase 5 stats API contracts (swarm run 20261204-cccd19 task #158 T2, 2026-12-04). packages/shared/src/api/stats.ts holds statsRoutes (apiRoutes.stats): overview, days, barkCalendar (/api/stats/barks/calendar), series, heat, heatSnapshot (image/jpeg), zones, baselines, status, rebuild (POST, 202). Day-range queries are local YYYY-MM-DD days checked with dayOrdinal (rejects impossible dates), inclusive spans: days/barks 366, heat/zones 92, rebuild 400; series is ms with <= 31 d and step 60|300|900|3600 (autoSeriesStep when omitted). dogKeySchema = int >= -4 (STATS_DOG_KEYS household 0, unknown -1, hidden -2, other -3, person -4); cameraKeySchema = '*' | camera id. Quality shares are unit|null and responses are validated, so the server must clamp them to 1. MetricFlags.headline is a copy of the chosen Flag (28-day unless insufficient). statsHeatSchema requires maxCell == max(cells) and exactly 64x36 integer cells. Settings: settings.stats = statsSettingsSchema.default(defaultStatsSettings) stored as ONE settings row "stats" merged by mergeStatsSettings (like analytics.audio/identity); notify toggles anomalies/longBark/unknownAnimal default true (rows notify.*); yaml notify.anomalies/long_bark/unknown_animal and stats.timezone (IANA via Intl, null = host zone). Events identity.spans {from,to} and stats.updated {days <= 400}.
