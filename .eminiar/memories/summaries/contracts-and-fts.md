---
name: summaries/contracts-and-fts
kind: decision
tags: []
related: [file:packages/shared/src/api/summaries.ts, file:packages/shared/src/api/captions.ts, file:packages/db/migrations/0006_captions_fts.sql, file:packages/db/src/strictify-sql.ts, file:packages/shared/test/api-summaries-fixtures.ts]
created: 2026-12-07T21:01:45.007Z
updated: 2026-12-07T21:01:45.007Z
---

Summaries contracts and captions FTS (swarm run 20261207-ec5d04 task #231 S1, 2026-12-07). packages/shared/src/api/summaries.ts holds summaryRoutes (apiRoutes.summaries): recording (GET /api/summaries/cameras/:cameraId/recording), window, days (/api/summaries/recording-days), digest. The recording-days schemas are named recordingActivityDays*/RecordingActivityDay(s) because recordings.ts already exports recordingDaySchema/recordingDaysSchema. Caption search lives in captions.ts (captionSearchQuerySchema, captionHitSchema, captionSearchSchema, cursor "<startMs>~<id>", captionSearchTokens() is the one token rule shared by the server MATCH builder and the web highlighter). Decision by the coordinator: existing captions stay visible when the VLM is off (VLM off only stops generating), so summaries, the digest and search include visible non-held-out captions whatever vlm.enabled. Settings: notify.dailyDigest default false, stats.digestHour 0..23 default 20, notification kind daily_digest, SSE caption.updated {subjectKind, subjectId, cameraId}. Migration 0006_captions_fts.sql: external-content FTS5 captions_fts (porter unicode61 remove_diacritics 2, prefix '2 3') with ai/ad/au triggers and a rebuild; virtual tables are exempt from STRICT and strictify-sql.ts skips them (it also now sees CREATE TABLE behind leading comments). The new shared schemas each need a fixture in packages/shared/test/api-summaries-fixtures.ts (api.test.ts requires a fixture per exported schema).
