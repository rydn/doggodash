---
name: vlm/caption-search-and-updates
kind: decision
tags: []
related: [file:apps/server/src/vlm/search.ts, file:apps/server/src/vlm/index.ts, file:apps/server/src/vlm/routes.ts, file:apps/server/src/analytics/routes.ts, file:apps/server/src/audio/routes.ts, file:apps/server/test/vlm/search.test.ts]
created: 2026-12-07T21:19:50.693Z
updated: 2026-12-07T21:19:50.693Z
---

Caption search and caption.updated (swarm run 20261207-ec5d04 task #233 S3, 2026-12-07). apps/server/src/vlm/search.ts: the FTS5 MATCH is built only from captionSearchTokens() as "tok"* AND-joined and bound as a parameter (never raw ?q); held-out exclusion is a CASE over subject_kind using captionHeldOutSql per kind in the same statement; keyset cursor (start_ms, id) row value, newest first. Reads never gate on VLM state: search and the track/episode list embeds (analytics/routes.ts, audio/routes.ts pass captions:true) show existing captions when the VLM is off; held-out stays hidden. Generation in vlm/index.ts gates on captionsOn() (enabled && provider !== "off"), so tests enabling captions must also set provider "local" (a fresh DB defaults provider to "off"). caption.updated {subjectKind, subjectId, cameraId}, no text, is emitted after a caption write and on deleteCaption; bulk prune does not emit.
