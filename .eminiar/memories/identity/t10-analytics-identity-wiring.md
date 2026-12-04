---
name: identity/t10-analytics-identity-wiring
kind: decision
tags: []
related: [file:apps/server/src/analytics/index.ts, file:apps/server/src/analytics/daemon-config.ts, file:apps/server/src/analytics/prune.ts, file:apps/server/src/identity/prune.ts, file:apps/server/src/config.ts, file:apps/server/src/retention/index.ts]
created: 2026-12-04T12:14:39.015Z
updated: 2026-12-04T12:14:39.015Z
---

Phase 4 T10 (swarm run 20261204-fc4d4d task #143, 2026-12-04): how analytics drives identity.
- createAnalytics creates the IdentityService (createIdentity) and exposes it as AnalyticsService.identity. It also passes it to createIngest as the in-frame hook, calls identity.afterCommit(outcome) after every stored frame and identity.setModel(hello.embedModel ?? null) on every hello. Identity starts and stops with the area, including when analytics.enabled is false.
- dd-daemon.json `embedder` block is null when analytics.embedder is "off". Otherwise it is {embedder:{kind:dinov2,path,sha256}|{kind:fake}, postureHead, cropDir=paths.cropsDir, ep=embed_ep, intraThreads:1}, matching crates/dd-daemon config.rs EmbedderDaemonConfig. cropsDir is created at launch and chmod 0700.
- DetectionSettings.embed = settings.analytics.identity.embed, with enabled = identity.enabled && embed.enabled. Per-camera overrides.embed replace values key by key.
- SettingsStore keeps "analytics.identity" as a single row (like analytics.audio); partial patches are merged with mergeIdentitySettings.
- analyticsStatus().embed = embedStatusOf(hello.embedModel, health.embed). It is null while disconnected. inferP50/P95 are nearest-rank percentiles of health.embed.inferMs.
- Prune: identity/prune.ts. Embeddings older than sampleRetentionDays are deleted file first, except labelled ones, those of corrected tracks and those inside an identity span covering the camera. trackPruneGuard() keeps tracks with labelled crops, a correction or an overlapping span. crop_labels is FK RESTRICT, so a labelled track's cascade would fail anyway. A pruned track's crops are unlinked before its row. Orphan crops older than a day are swept at most daily (in-memory last-sweep per dir). pruneAnalytics gets an optional cropsDir, which retention passes.
