---
name: identity/review-fixes-r1-r6-server
kind: decision
tags: []
related: [file:apps/server/src/activity/derive.ts, file:apps/server/src/identity/index.ts, file:apps/server/src/identity/gallery.ts, file:apps/server/src/identity/queries.ts, file:apps/server/src/identity/prune.ts]
created: 2026-12-04T12:34:04.614Z
updated: 2026-12-04T12:34:04.614Z
---

Phase 4 review fixes, server side (swarm run 20261204-fc4d4d, tasks #150, #151, #152, #155 and the server part of #153, 2026-12-04):
- Activity derive never erases history. replaceSegments and replaceInteractions keep the existing rows when a track (or the other track of a pair) has no samples left; samples are pruned at sampleRetentionDays (30), tracks are kept for 365 days. The identity re-derive job also skips tracks that started before now - sampleRetentionDays (endedDogTracks minStartMs), so partly pruned tracks are never truncated.
- Re-identify job: startReidentify bumps reidentifyGen BEFORE checking enabled, and tick() stops when identity is disabled. Without this, the job spins forever, because a disabled identity never writes gallery_rev.
- Held-out rule: there is ONE predicate, queries.heldOutAt, with spans [start, end). The service gallery (gallery.ts galleryRows) excludes embeddings with heldOutAt(ts), plus correction vectors of tracks whose START is held out. This is the same rule as queries.galleryClassOf. The prune span guard deliberately stays inclusive (<= end_ms), because keeping extra rows is safe.
- trackIdentityDetail is blind for a held-out track without a correction: auto and effective read as pending/null and every per-crop prediction is null.
- The identity embedding prune deletes the row first (the full label/correction/span guard is repeated in the DELETE ... RETURNING crop_path), then unlinks the crop files of the rows it removed. Orphan files from crashes or failed unlinks are left to the daily sweep.
