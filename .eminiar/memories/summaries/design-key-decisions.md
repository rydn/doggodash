---
name: summaries/design-key-decisions
kind: decision
status: proposed
tags: [summaries, phase6, design]
related: [file:docs/summaries-design.md, file:apps/server/src/retention/tiers.ts, file:apps/server/src/vlm/queries.ts, file:apps/server/src/stats/sources.ts, file:packages/shared/src/api/captions.ts]
created: 2026-12-07T20:40:35.579Z
updated: 2026-12-07T20:40:35.579Z
---

Summaries-in-the-UI design (swarm run 20261207-ec5d04 task #230, 2026-12-07), full text docs/summaries-design.md, blackboard "summaries-design". Three parts: recording activity, caption search, daily digest. Contracts in new packages/shared/src/api/summaries.ts under /api/summaries (not /api/recordings/:cameraId/..., where a static segment would shadow a camera id): cameras/:cameraId/recording (buckets with max tier, min keptUntilMs = end + retentionDaysForTier, keptBy), window (what happened in <=26h: recording facts, dogs by dogKeySql incl. -2 hidden, barks via stats episodesIn, behaviours via listBehaviourSegments, <=5 notable captions), recording-days (per camera x local day, one statement per day with yields, closed days cached 10 min), digest (stats overview() + window per camera, deterministic English text, no VLM calls). Caption search: GET /api/captions/search over an FTS5 external-content table captions_fts (migration 0006, triggers, rebuild); MATCH built from tokens only, captionHeldOutSql in the same statement; Events gets a third Captions tab and never filters Tracks/Barks tabs. SSE caption.updated. Tier for a window uses withDogSpans with an optional scope (unscoped SQL unchanged). Evening digest notification kind daily_digest, toggle notify.dailyDigest default off, stats.digestHour default 20, dedupe digest:<day>. Captions appear in summaries only while vlm.enabled (consistent with #228; open question for the user). Breakdown S1 contracts+migration, S2 server recording/window/days, S3 server caption search, S4 server digest+notify, S5 web timeline/drawers/storage, S6 web captions tab+SSE, S7 web home cards+/digest+settings.
