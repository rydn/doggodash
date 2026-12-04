---
name: web/identity-keys-and-label-page
kind: decision
tags: []
related: [file:apps/web/src/api/keys.ts, file:apps/web/src/api/events.ts, file:apps/web/src/api/dogs.ts, file:apps/web/src/pages/identity-label/index.tsx, file:apps/web/src/pages/identity-label/label-keys.ts, file:apps/web/src/pages/dogs/index.tsx]
created: 2026-12-04T12:16:20.376Z
updated: 2026-12-04T12:16:20.376Z
---

Phase 4 web identity (swarm run 20261204-fc4d4d task #145 T12, 2026-12-04, apps/web).
- The dogs list query key is ["identity","dogs"] (queryKeys.identity.dogs()). queryKeys.dogs.list() is an alias of the same key. Everything about identity lives under the ["identity"] prefix and everything about activity under ["activity"]. Activity lanes use ["activity","lanes",cameraId,from,to].
- SSE: track.identity invalidates analytics.tracks, identity.track(id), identity.crops, identity.review and activity.lanes(cameraId). identity.gallery invalidates gallery, crops, evaluation and tuning. activity.updated invalidates ["activity"]. Identity spans and dogs are refreshed only by their mutations.
- apps/web/src/api/dogs.ts keyedDogs() is the single source of the 1..9 key order (active dogs, sortOrder then id, max 9). Both the labelling and the review page use it.
- Labelling page (/identity/label): refetched crop pages are merged into the visible tiles (mergePage) instead of replacing them, so a labelled crop does not vanish from an "unlabelled" page mid-session. Enter after labelling everything reloads the first unlabelled page; "Skip page" follows nextCursor. Undo always restores through POST /api/identity/crops/labels with the previous labels (a null label clears both identity and posture). Shift+digit fetches ?trackId=&status=all and labels every non-held-out crop of the track.
