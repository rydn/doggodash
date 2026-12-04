---
name: web/stats-page-frame
kind: decision
tags: [phase5, stats, web]
related: [file:apps/web/src/router.tsx, file:apps/web/src/pages/stats/stats-search.ts, file:apps/web/src/pages/stats/links.ts, file:apps/web/src/pages/stats/index.tsx, file:apps/web/src/pages/stats/Overview.tsx, file:apps/web/src/pages/stats/Activity.tsx]
created: 2026-12-04T15:12:18.160Z
updated: 2026-12-04T15:12:18.160Z
---

Phase 5 web stats page frame (swarm run 20261204-cccd19, task #164 T11, 2026-12-04, apps/web/src/pages/stats/). /stats is lazy: router.tsx wraps React.lazy(import("./pages/stats/index.js")) in Suspense; only stats-search.ts (URL parser, no chart imports) is in the main bundle, so ECharts/uPlot stay in the stats chunk (vite build: main 213.8 kB gzip with no echarts code, stats chunk 255 kB gzip). Keep chart imports out of stats-search.ts and anything router.tsx imports eagerly. Tabs overview|activity|barks|places in ?tab (overview default, never written); each tab takes StatsTabProps {search, onSearchChange}. Links (links.ts, pure) only target existing routes: /events with EventsSearch (from/to = YYYY-MM-DD day keys) or /timeline/$cameraId?t=ms. Dog key mapping: >0 dog=id, -1 dog=unknown, -3 dog=not_ours, -4 class=person, household 0 and hidden -2 -> class=dog (no filter selects held-out tracks, and one that did would reveal the guess; parseEventsSearch drops blind without track). Minute-series point: one camera -> timeline at the bucket start, all cameras -> the dog's events of that browser-local day. Day keys of the overview are in the stats timezone but the events page reads from/to in the browser zone (same zone in practice). Dog names/colours only from GET /api/dogs; cards ordered by dog sortOrder; grey Unknown/Hidden cards only when the day has visible or bark time. Sparkline band = headline median +- 1.4826 x MAD. Activity "usual" line = per-hour median of hourly.activeMs over the 28 earlier days with analysed >= 0.8, scaled to the bucket.
