---
name: server/retention-review-fixes-phase6
kind: decision
tags: []
related: [file:apps/server/src/retention/tiers.ts, file:apps/server/src/retention/summarise.ts, file:apps/server/src/retention/pass.ts, file:apps/server/src/retention/index.ts, file:apps/server/src/analytics/motion.ts]
created: 2026-12-07T20:05:46.984Z
updated: 2026-12-07T20:05:46.984Z
---

Phase 6 retention review fixes (swarm run 20261207-ec5d04, tasks #221-#224 and #227, 2026-12-07), apps/server/src/retention:
- Summariser (summarise.ts, SUMMARISER_VERSION 2): analysed_ms counts 'analysing' coverage only from the camera's first motion span on (min(motion_spans.start_ms)). Before that, or for a camera with no spans, analysed is 0, which ranks as unknown (motion), never quiet. This keeps pre-phase-6 footage from being treated as quiet.
- Late data: analytics/motion.ts ingestMotion deletes the segment_activity rows a new bucket overlaps. summariseSegments first deletes the facts of segments overlapped by tracks ingested (tracks.created_ms) after the facts were computed (computed_ms). It checks tracks with id above a watermark (SummariseState kept by the retention service; on the first call max(id) - 5000). Deleted rows are described again by the next batch.
- Guard alert: when the guard reaches dog or pinned footage, the notification uses dedupe key disk_low_<tier> instead of disk_low, so an earlier disk_low cannot suppress it.
- Clip exports: PassInput.inUse may be a function. The Deleter asks it per row and again right before the unlink. index.ts passes deps.clipsInUse itself.
- Performance: RANK_SQL was replaced by rankSql(dogSpans). The dog policy (protected-class tracks and bark episodes) is one probe per segment of a per-call TEMP table of merged padded intervals (withDogSpans). Do not reintroduce a correlated EXISTS over tracks with a day of lookback: it cost 1.4 s on 172k segments. guardOrder and tierUsage are async and rank in id chunks of RANK_CHUNK (5000) with setImmediate yields. test/retention/perf.test.ts asserts that each call blocks the event loop for less than 400 ms on 4 cameras x 30 days (it measures about 17 ms).
