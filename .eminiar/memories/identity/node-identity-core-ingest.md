---
name: identity/node-identity-core-ingest
kind: decision
tags: []
related: [file:apps/server/src/identity/index.ts, file:apps/server/src/identity/ingest.ts, file:apps/server/src/identity/gallery.ts, file:apps/server/src/identity/identities.ts, file:apps/server/src/identity/settings.ts, file:apps/server/src/activity/derive.ts, file:apps/server/src/analytics/ingest.ts]
created: 2026-12-04T12:17:59.644Z
updated: 2026-12-04T12:17:59.644Z
---

Phase 4 Node identity core (swarm run 20261204-fc4d4d task #142 T9, 2026-12-04). apps/server/src/identity/{index,ingest,gallery,identities,settings}.ts + activity/derive.ts.
- analytics/ingest.ts takes an optional `identity: IdentityIngestHook` (IdentityService implements it). At the END of each frame transaction (and of each one-by-one fallback tx, and closeStaleTracks) it calls hook.inFrame(savepoint, {embeddedTracks, endedTracks, startedTracks}) inside tx.transaction (a SAVEPOINT) wrapped in try/catch: a bug in identity/activity never loses or un-acks a frame; per-track failures go to a retry set processed by afterCommit().
- track.embedding: unknown track skipped, duplicate embeddingId ignored, vector decoded and length/finite-checked, cropPath stored as given only if it matches CROP_PATH_PATTERN (else NULL, never rebuilt). Embeddings arriving after track.end (embed thread lags) are stored, the track is re-voted and its segments rebuilt.
- Stored model key = "fake" | "<name>:<sha12>" (settings.modelKey, from hello.embedModel via setModel); before a hello the gallery uses the newest embedding's model.
- track_identities rows only for dog-group (dog, cat) tracks; created pending at track.start.
- auto_* and correction never overwrite each other; effective = correction ?? auto; identity changes move activity_segments/interactions dog ids and rebuild zone visits of old+new dog in the same tx.
- Gallery held-out exclusion is in SQL (NOT EXISTS identity_spans held_out, camera NULL = all, inclusive bounds); mutation-checked in test/identity/gallery.test.ts.
- Gallery rev lives in settings row "identity.galleryRev" (not a SettingsStore leaf, which ignores unknown keys).
- Zone visit rebuild for a dog grows its window to a fixpoint (rows/visits within visitGap of edges); a visit after the window keeps its stored from_zone_id (known imprecision).
- The service writes no audit rows; the correction route (T11) audits "identity.correct".
