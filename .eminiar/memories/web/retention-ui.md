---
name: web/retention-ui
kind: decision
tags: []
related: [file:apps/web/src/pages/settings/RetentionFields.tsx, file:apps/web/src/pages/settings/index.tsx, file:apps/web/src/pages/storage/index.tsx, file:apps/web/test/retention.test.tsx]
created: 2026-12-07T18:53:11.688Z
updated: 2026-12-07T18:53:11.688Z
---

Phase 6 retention UI (swarm run 20261207-ec5d04 task #211 T6, 2026-12-07, apps/web). Editor lives in settings (pages/settings/RetentionFields.tsx, card "Footage retention" inside the one Settings form with the sticky save bar), not on the storage page. Retention draft is RetentionSettings | null: null = nothing saved (custom false), defaults follow the draft retentionDays (today's behaviour). Save does PATCH /api/settings first, then PATCH /api/storage/retention (eventRetentionDays bounds modeDays), each step setQueryData on success. retentionProblem mirrors server (1..3650 ints, modeDays >= continuousDays, checkRetentionSettings vs the DRAFT analytics.eventRetentionDays) and runs whenever the draft is non-null. Mode "all" shows one days field and sets continuousDays = modeDays. "Keep today's behaviour" sets null (not custom) or defaultRetentionSettings(retentionDays) with all overrides removed (there is no API to reset to null). activeClasses picker only shows when a profile uses active_objects. Storage page: card "Footage by tier" (storageTiersQuery key ["storage","tiers"]), table per camera with tier bytes (data-label), stacked bar in the camera cell, describeProfile rule, "Kept for (estimate)" = projectedDays as "about N days", guard reachedTier line (error colour at rank >= dog), unsummarised note; summary tiles add "Waiting to be sorted" (summariserBacklog) and guardTier in the last run tile. Tests: apps/web/test/retention.test.tsx.
