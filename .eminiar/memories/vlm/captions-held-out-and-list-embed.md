---
name: vlm/captions-held-out-and-list-embed
kind: decision
tags: []
related: [file:apps/server/src/vlm/queries.ts, file:apps/server/src/analytics/queries.ts, file:apps/server/src/audio/queries.ts, file:apps/web/src/components/captions/CaptionBlock.tsx, file:apps/server/src/behaviour/export.ts, file:apps/web/src/pages/behaviour/BehaviourCard.tsx]
created: 2026-12-07T20:00:49.692Z
updated: 2026-12-07T20:00:49.692Z
---

Captions held-out rule and list embedding (swarm run 20261207-ec5d04 tasks #225/#228, 2026-12-07). apps/server/src/vlm/queries.ts holds the one held-out rule for captions: captionHeldOutSql(kind, camera, start, end) (track: held-out identity_spans of its camera or NULL camera; bark: held-out audio_label_spans of its camera; zero-length = start ms, open = +inf), isCaptionHeldOut, visibleCaptionOf (GET /api/captions returns caption null in held-out time; the job is still returned), captionSummariesOf (one batched IN query). listTracks / listEpisodes take opts {captions}; routes pass services.vlm.vlmSettings().enabled, so with the VLM off no caption query runs and every item has caption: null (never absent). The web FeedCaption is presentational (blind + known) and never fetches per row; the drawer CaptionBlock still fetches GET /api/captions. Captions never hide a track or bark. Behaviour export (#220) writes the dataset-level poseModel on every row (pose-less steps keep pose null) because tools/behaviour-head/train.py refuses mixed pose models. Behaviour card box (#226) is placed with boxOnStage (behaviour-queue.ts) inside the contained video using loadedmetadata videoWidth/videoHeight.
