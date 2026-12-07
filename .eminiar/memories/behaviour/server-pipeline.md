---
name: behaviour/server-pipeline
kind: decision
tags: []
related: [file:apps/server/src/behaviour/index.ts, file:apps/server/src/behaviour/scorer.ts, file:apps/server/src/behaviour/windows.ts, file:apps/server/src/identity/ingest.ts, file:apps/server/src/activity/derive.ts, file:apps/server/src/analytics/index.ts]
created: 2026-12-07T18:52:57.404Z
updated: 2026-12-07T18:52:57.404Z
---

Phase 6 behaviour server (swarm run 20261207-ec5d04 task #212 T7, 2026-12-07), apps/server/src/behaviour/*: codec (f16 vectors, 17x3 f32 pose blobs), ingest (purpose "behaviour" -> behaviour_samples, called from identity/ingest.ts; never track_embeddings, identity never votes on it; speed from track_samples within 2 s), windows (pure; 1 s grid, slot = sample nearest middle of each 1/stepHz slot, >= windowSteps-1 present steps, consecutive gap <= period + 750 ms; only PRESENT steps are sent/exported, matching the trainer's GRU over present steps; kinematics and box-normalised pose per blackboard behaviour-head), scorer (Node assembles windows, daemon scores via behaviour.score; 1 request in flight, <=64 windows, <=4 req/10 s; new head sha -> everything re-scored, rows replaced on PK (track,start)), segments (hysteresis enterScore x enterWindows consecutive windows, leave < leaveScore or a gap; only current-head windows; dogId follows track.identity events), labels/export/evaluation/review, prune (own hourly task, keeps samples within a label +-4 s). The service lives in analytics (services.analytics.behaviour, like identity), gets hello head + send + behaviour.result there. Held-out identity spans: export refuses (counted heldOutRefused), evaluation uses them, segments route and trackDetail.behaviours exclude segments overlapping them, review items there are blind and chosen without looking at scores. Segment changes emit activity.updated. activity_segments.head_down_ratio / pose_coverage computed in activity/derive.ts (nose below mean of neck+shoulders with score > 0.3).
