---
name: server/talkback-pauses-analytics
kind: decision
tags: []
related: [file:apps/server/src/talkback/index.ts, file:apps/server/test/talkback/analytics-pause.test.ts, file:apps/server/test/live/fixtures.ts]
created: 2026-12-04T02:11:25.487Z
updated: 2026-12-04T02:11:25.487Z
---

Talk-back pauses analytics (phase 2 P11, swarm run 20261204-137eb2 task #70, 2026-12-04). apps/server/src/talkback/index.ts: TalkbackDeps has a required `analytics: Pick<AnalyticsService, "pauseForTalk"|"resume">`. open()'s proxy `ready` = pauseAnalytics(cameraId) (analytics.pauseForTalk raced against a backstop timer of TalkbackOptions.pauseMaxMs, default PAUSE_FOR_TALK_MAX_MS = 2000; throws/rejections are logged and ignored) THEN live.releaseSub(cameraId) (its own RELEASE_SUB_MAX_MS cap); releaseSub is skipped if the session already ended during the pause. analytics.resume(cameraId) is called (try/catch) in the session.done handler, which every end path resolves: client close, time limit, upstream closed/error/refused, stop() on shutdown (before stop() returns; talkback stops before analytics). Refusals (409 busy, racing second socket CLOSE_TALK_BUSY, recorder-on-sub refusal before or after the upgrade) never call pauseForTalk and never call resume, so they cannot unpause another session's camera. Test harness startLiveHarness({analytics}) takes a fake; default is a not-connected stub. Tests: apps/server/test/talkback/analytics-pause.test.ts.
