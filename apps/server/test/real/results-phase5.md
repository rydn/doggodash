# Phase 5 results: statistics and dashboards

Measured for T15 (swarm run 20261204-cccd19, 2026-12-04) on the dev Mac (M4 Pro). Synthetic data
only: seeded rows with "Dog A" and "Dog B" on the test cameras `fake-1` and `fake-2`, and the
fake camera's two-dogs scene with its bark audio. No real camera, recording or dog was involved,
and nothing left the machine.

## Rebuild timings and rollup sizes

`STATS_MEASURE_DAYS=30 pnpm --filter @doggodash/server exec tsx test/real/stats-measure.ts`

The script seeds a day far busier than two real dogs: on each of two cameras, from 07:00 to 22:00,
a 5-minute dog track every 10 minutes (walk 2 min, rest 2 min, run 1 min, 1 Hz samples), a
3-minute person every 30 minutes and a 30 s bark episode every 20 minutes, with analytics and
audio coverage and stream health all day. 30 days: 7,200 tracks, 1.94 M samples, 16,200
segments, 2,700 episodes, in an in-memory database migrated like production. Each builder runs in
one transaction on the server's single SQLite connection.

| Build | Median per run |
|---|---|
| `rebuildMinutes`, one camera, a whole day (1,440 minutes) | 35 ms |
| `rebuildDay`, one day (both cameras and the household) | 11 ms |
| `rebuildHeat`, one day (5,400 sample-seconds per camera and dog) | 45 ms |
| A whole day (minutes of both cameras + day + heat) | about 125 ms |
| 30 days rebuilt again (the nightly re-run or "Rebuild statistics") | 3.8 s |

The design target was under 150 ms per camera-day; the service also yields to the event loop
between 6-hour chunks. Through the real service (`createStats`, the serial job chain, 6-hour
chunks with `setImmediate`), `test/real/stats-csp-server.ts` rebuilt 35 lighter synthetic days
(one track every 20-30 minutes, 5 s samples) in 3.6 s.

Rollup sizes (dbstat, table plus indexes, divided by the 30 days):

| Table | Rows per day | Bytes per day | Per year |
|---|---|---|---|
| `rollup_minute` | 3,780 (2,880 camera rows + 900 dog rows) | 339,558 | 124 MB |
| `rollup_day` | 9 | 8,465 | 3.1 MB |
| `heat_grid` | 16 | 3,004 | 1.1 MB |

The camera rows (dog_key 0, one per camera and minute, written for every closed minute because
they carry the coverage) are about three quarters of `rollup_minute`: about 260 KB a day, 94 MB a
year, even with no dog. The design estimated 40-80 MB a year; the measured floor is above that.
U4 (keep `rollup_minute` forever) stays the default; thinning old minutes to 5 minutes, or not
storing all-zero camera minutes, would cut it.

Read side (measured by T9 in `test/stats/queries.test.ts`, a year of minute rows, 1.3 M rows, two
cameras): a 31-day series at a 1-hour step 32 ms, 31 days at 1 minute for one dog 111 ms, 366
days of the days list or the bark calendar 3 ms, the overview under 1 ms.

## Live rollups with the real dd-daemon

`RUN_INT=1 pnpm exec vitest run --silent=false apps/server/test/integration/stats.int.test.ts`
after `cargo build --release -p dd-daemon`. One fake camera (`fake-1`, light), the two-dogs scene
with the "barks" audio scene, the real `dd-daemon` release build with the fake embedder and the
tone tagger, a fake ntfy server on a loopback port, and shorter stats timings (minute pass 5 s,
today 15 s, alerts 5 s, start-up 2 s; the 2-minute close lag is production's). 5 tests, all
passed, 303 s.

- One cycle of labelled crops names the dogs; the next cycle (one aligned minute) is built into
  `rollup_minute` about 2 minutes after it ended, as rows of Dog A and Dog B whose visible time
  equals the union of their activity segments exactly (A 38,598 ms, B 26,261 ms; 13,900 ms stayed
  Unknown: the tracker's fragments during play). The camera row of that minute: online, analysed
  and listening 60,000 ms each, barking 26,425 ms.
- `/api/stats/series` returns the same numbers, `/api/stats/status` a lag under 3 minutes, and the
  browser receives `stats.updated` for the day.
- A correction of Dog A's longest track to Dog B moves its minutes within a few seconds (A 38,598
  -> 18,799 ms, B 26,261 -> 32,302 ms: B's union grows by less because B was visible at the same
  time), with a `stats.updated`; deleting the correction restores the exact numbers.
- The today job puts the day into `rollup_day`: the overview shows both dogs (and Unknown) with
  visible, active and barking time, the household 110 s together (pair "1-2"), and 5 bark
  episodes; flags say "insufficient" (no earlier days).
- Long bark: with a close quiet of 25 s (the scene's bouts are at most 23 s apart) and a 30 s
  episode cap the daemon wrote a chain of 7 episodes (6 continuations). With `longBarkMinS` 30 one
  "Long barking" alert ("Barking for 35 s on Fake 1 (since ...)") was sent to the fake ntfy, and
  later ticks did not send it again. The closed episodes reached the camera minute rows.

## Web bundle (vite build)

`pnpm --filter @doggodash/web build` (vite 8.4.1):

| Chunk | Size | gzip |
|---|---|---|
| `index` (the app shell, live view, timeline, events, ...) | 724.8 kB | 215.9 kB |
| `stats` (lazy: the Stats page, ECharts core + the used charts, uPlot) | 774.3 kB | 260.8 kB |
| `hls` (lazy, playback) | 578.1 kB | 180.3 kB |
| `stats` CSS | 7.0 kB | 2.1 kB |
| `index` CSS | 33.3 kB | 6.8 kB |

The `index` chunk contains no ECharts or uPlot code (checked by searching the built files); the
chart libraries load only when `/stats` is opened. Vite warns about chunks over 500 kB, as before
phase 5 (`hls`, `index`).

## Strict CSP in Chrome

The CSP is sent by the Fastify server only (Vite's dev and preview servers send none, so they
cannot show a violation). `test/real/stats-csp-server.ts` boots the whole server on 127.0.0.1
serving the fresh `apps/web/dist` with the production headers:

```
default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; form-action 'self';
frame-ancestors 'none'; img-src 'self' blob: data:; media-src 'self' blob:; object-src 'none';
script-src 'self'; style-src 'self'; worker-src blob:
```

with 35 synthetic days rebuilt through the stats service. In Chrome (Claude in Chrome), with a
`securitypolicyviolation` listener installed and the console read from page load: the Overview
(cards, chips, sparklines, a sparkline tooltip hovered), Activity (uPlot series with its cursor,
the polar chart), Barks (calendar, day x hour heatmap with a hovered tooltip, bouts, kinds,
attribution), Places (heatmap on a plain grid with a hovered cell, zones, together chart) and the
Health page's Statistics card all rendered, with **no CSP violation** and no console error.
Safari was not checked (no automation for it here).

Seen on the way (not CSP): a bark calendar over a 7-day range draws two week columns stretched
across the width, which reads oddly; it is meant for long ranges.
