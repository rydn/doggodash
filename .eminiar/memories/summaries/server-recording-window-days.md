---
name: summaries/server-recording-window-days
kind: decision
tags: []
related: [file:apps/server/src/summaries/recording.ts, file:apps/server/src/summaries/window.ts, file:apps/server/src/summaries/days.ts, file:apps/server/src/summaries/routes.ts, file:apps/server/src/retention/tiers.ts, file:apps/server/src/stats/sources.ts]
created: 2026-12-07T21:12:40.380Z
updated: 2026-12-07T21:12:40.380Z
---

Summaries server side (swarm run 20261207-ec5d04 task #232 S2, 2026-12-07), apps/server/src/summaries/{recording,window,days,routes,index}.ts, registered in http/server.ts. Ranking: forEachRankedSegment ranks segments overlapping a range with retention/tiers.ts rankSql over a dog-span temp table SCOPED by withDogSpans(db, params, fn, scope?) (DogSpanScope {cameraId|null, fromMs, toMs}; scoped SQL bounds track/bark start to [from - pad - lookback, to + pad]; unscoped callers still prepare DOG_SOURCES_SQL unchanged, asserted by test/summaries/recording.test.ts, which also proves scoped ranks equal guardOrder ranks). Statements run per 2 h of end time with setImmediate between (perf test 4 cameras x 30 days: worst block ~10 ms). keptUntil = endMs + retentionDaysForTier * DAY; keptBy dog only when eventRetentionDays beats the mode; pinned by retain_until gives retain_until_ms, by a label gives null. Buckets align to `from`, a segment goes to the bucket of its start; window and days count segments by start. Window summary: dogs via stats/sources.ts dogTrackSpansIn (dogKeySql, key -3 goes to otherAnimals), barks via episodesIn (duplicates skipped, continuation chains as bouts), captions visible whatever vlm.enabled (coordinator decision overriding the design) through captionHeldOutSql in the same statement. Recording days: closed days cached 10 min in RecordingDaysCache keyed by tz/day/camera/rank-settings; today never cached.
