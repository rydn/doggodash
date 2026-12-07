---
name: web/home-dashboard-live-feed
kind: decision
tags: []
related: [file:apps/web/src/pages/home/feed-math.ts, file:apps/web/src/pages/home/queries.ts, file:apps/web/src/pages/home/index.tsx]
created: 2026-12-07T15:54:03.430Z
updated: 2026-12-07T15:54:03.430Z
---

Home dashboard (/) live feed (swarm run 20261207-c82778 task #188 T4, 2026-12-07, apps/web/src/pages/home). Feed queries reuse existing key prefixes so SSE invalidation keeps them live with no events.ts change: analytics.trackList({from,limit:30,view:"feed"}), audio.episodeList({from,limit:30,view:"feed"}) (view:"feed" keeps them apart from the events page's infinite lists), and the health page's notificationsQuery (exact key system.notifications(), limit 50, sliced to 10 in the feed, shared cache). `from` = now-24h rounded to the minute, fixed at mount so the key is stable. While SSE is not "open", refetchInterval = OFFLINE_REFETCH_MS (60 s). Blind-review rule (feed-math visibleIdentity): an uncorrected identity is hidden when the track starts inside a heldOut identity span (cameraId null or the same camera), and also while the spans query is loading. TrackSummary has no heldOut flag, so the spans list (GET /api/identity/spans) is needed. Today cards use statsOverviewQuery + statsDaysQuery(household, day from the overview) + MiniBars and link with stats/links.ts + StatsLinkTo. They do not import overview-math or QualityChip, so the stats CSS and math stay out of the eager chunk.
