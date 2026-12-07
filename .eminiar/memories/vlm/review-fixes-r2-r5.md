---
name: vlm/review-fixes-r2-r5
kind: decision
tags: []
related: [file:apps/server/src/vlm/index.ts, file:apps/server/src/vlm/frames.ts, file:apps/server/src/vlm/queries.ts, file:apps/server/src/vlm/search.ts, file:apps/server/src/vlm/egress.ts, file:apps/server/src/vlm/providers/gemini.ts, file:apps/server/src/vlm/routes.ts]
created: 2026-12-07T22:02:49.666Z
updated: 2026-12-07T22:02:49.666Z
---

VLM review fixes (swarm run 20261207-ec5d04 tasks #246-#249, 2026-12-08). Kill switch: settings onChange aborts the in-flight job when captionsOn(next.vlm) is false OR the provider changed; runJob re-checks on() && provider unchanged right after prepare and again right before provider.caption (job restored, attempts unchanged). Gemini frames: each frame cropped to the track sample box nearest that frame time grown 30% (frames.ts trackFrameCrops/boxCrop); if any crop has area > WHOLE_FRAME_AREA (0.5) or there is no box, Gemini skips no_crop unless gemini.sendWholeFrames. Local keeps the union crop (trackCrop). Held-out: captionHeldOutSql('bark', camera, start, end, subjectId?) = audio held-out span OR the bark's attributed track (bark_episodes.track_id) is held out by the track identity rule; with no subjectId the episode is matched by camera_id+start_ms. Barks are never hidden, only captions/egress. Daily cap: GeminiProvider reserves one in-memory slot per HTTP attempt before sending (check+reserve with no await between), released after the egress row is written; egressUsageSince().calls = sum of attempts, so retries count and a retry stops at the cap (ProviderUnavailableError, job restored). /api/vlm/test: in-memory in-flight counter added to the audit-row count for the 10/h limit; vlm.test('gemini') throws 409 gemini_not_acknowledged while gemini.acknowledgedMs is null.
