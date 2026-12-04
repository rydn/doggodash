---
name: identity/routes-held-out-and-crops
kind: decision
tags: []
related: [file:apps/server/src/identity/routes.ts, file:apps/server/src/identity/queries.ts, file:apps/server/src/identity/export.ts, file:apps/server/src/identity/evaluation.ts, file:apps/server/src/identity/crops.ts, file:apps/server/src/activity/routes.ts, file:apps/server/src/analytics/queries.ts]
created: 2026-12-04T12:21:39.937Z
updated: 2026-12-04T12:21:39.937Z
---

Phase 4 identity/activity routes (swarm run 20261204-fc4d4d task #144 T11, 2026-12-04): apps/server/src/identity/{routes,queries,evaluation,export,crops}.ts, apps/server/src/activity/{queries,routes}.ts; analytics/queries.ts fills TrackSummary.identity (dog/cat only, from track_identities effective_*) and the dogId/identity filters.
- Held-out: one SQL predicate heldOutAt(camera, ts) in identity/queries.ts (identity_spans held_out=1, camera NULL covers all, [start,end)). Crop lists without status=all drop held-out crops; with status=all they are flagged and prediction is null (blind). Crop labels inside held-out spans are refused 400 held_out_span (deletes allowed). Review omits `prediction` for held-out spans.
- Export: ANY selection touching a held-out span answers 400 held_out_span before writing or auditing: held-out spanIds, a non-held-out span overlapping a held-out one on the same camera, or a from/to range overlapping any held-out span. The exporter re-checks (HeldOutSpanError) and selects rows with NOT heldOutAt. Output <data>/exports/identity-dataset-<stamp>[-n]/embeddings.jsonl rows {embeddingId, trackId, model (base name before ':'), lighting, vector base64 f32 LE, identityLabel, dogId, postureLabel, crop, heldOut:false} + crops/<embeddingId>.jpg; only the current gallery model.
- Evaluation recomputes predictions with the current gallery and leave-one-out (gallery members from the identity service's snapshot().members, else the design-4 rules in galleryClassOf); only complete spans; unknown counts as wrong. Tuning: tracks with dog/not_ours correction outside held-out spans, embeddings in held-out spans skipped, default grid 5x5.
- Crop images: path from the row only, must match CROP_PATH_PATTERN and realpath strictly inside cropsDir (symlinks escaping are 404), streamed with cache-control private, max-age=86400.
- Routes use services.analytics.identity (snapshot, gallery, rebuild, setCorrection/clearCorrection; IdentityError -> 404/400 with its code); without it they fall back to a database-built gallery and a direct track_identities write (tests detach the service to avoid the 2 s debounce). Audit rows (ids only): dog.create/update, identity.label/.label.clear/.label.batch, identity.correct/.correct.clear, identity.span.create/update/delete, identity.export.
- Spread crop order: rank within track over the camera/time/lighting selection, then newest track; cursor s~rank~trackStart~trackId, so labelling a page does not shift the next.
