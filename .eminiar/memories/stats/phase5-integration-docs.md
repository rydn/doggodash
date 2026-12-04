---
name: stats/phase5-integration-docs
kind: decision
tags: [phase5, stats, integration, docs]
related: [file:apps/server/test/integration/stats.int.test.ts, file:apps/server/src/http/server.ts, file:apps/server/src/services.ts, file:docs/stats.md, file:docs/implementation_plan.md, file:apps/server/test/real/results-phase5.md, file:apps/server/test/real/stats-measure.ts, file:apps/server/test/real/stats-csp-server.ts]
created: 2026-12-04T16:10:58.098Z
updated: 2026-12-04T16:10:58.098Z
---

Phase 5 T15 (swarm run 20261204-cccd19 task #171, 2026-12-04): integration, docs and measurements for statistics.
- http/server.ts calls registerStatsRoutes(app, services) after registerActivityRoutes (http.test/auth.test route coverage green).
- services.ts AreaOptions gained `stats?: Partial<StatsOptions>` (test seam, passed to createStats); production passes none.
- apps/server/test/integration/stats.int.test.ts (RUN_INT=1, cargo build --release -p dd-daemon first; ~5 min). Ports: fake 19854/19855/13284/13285, onvif 13320, server go2rtc 43984/41254/41255, analytics 22696, fake ntfy 22796. Two-dogs scene + audio "barks", embedder fake, tone tagger; stats timings minute 5 s/today 15 s/alerts 5 s/startup 2 s. Long bark made possible by analytics.audioEpisode {closeQuietMs 25000, maxEpisodeMs 30000} (bark scene bouts <= 23 s apart, so the episode never closes and splits into a continuation chain) + settings stats.alerts.longBarkMinS 30 (schema min). Cycle minutes are minute-aligned (60 s cycle), so a cycle's minute row visible_ms equals the union of the dog's activity segments exactly.
- apps/server/test/real/stats-measure.ts (tsx): busy synthetic day timings + dbstat sizes. Measured: minutes 35 ms/camera-day, day 11 ms, heat 45 ms; rollup_minute ~340 KB/day (124 MB/yr), camera rows (dog_key 0, every closed minute per camera) alone ~94 MB/yr, above the design's 40-80 MB estimate.
- apps/server/test/real/stats-csp-server.ts (tsx): boots the real server on 127.0.0.1 serving apps/web/dist with the production CSP and 35 synthetic days; Vite dev/preview send no CSP, so CSP checks must use the Fastify server. Chrome: no CSP violations on any Stats tab or the Health card. Safari unchecked.
- docs/stats.md user guide (U1-U10 defaults table, disk use), Phase 5 status block in docs/implementation_plan.md, README paragraph, apps/server/test/real/results-phase5.md. No CI change (CI runs no RUN_INT suites); deploy/install.sh needs no change (pnpm install --frozen-lockfile picks up echarts/uplot, migration 0004 runs at boot with a backup, new yaml keys default).
- Never put the host time zone in docs/results (it reveals location; public repo).
