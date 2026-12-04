---
name: vision/real-camera-detection-size-limit
kind: fact
tags: [rfdetr, real-cameras, tuning]
related: [file:apps/server/test/real/results-phase2.md, file:apps/server/test/real/analytics-soak.ts, file:apps/server/test/real/offline-detect.py, file:apps/server/test/real/synthetic-dog.py]
created: 2026-12-04T04:05:39.819Z
updated: 2026-12-04T04:05:39.819Z
---

P16 real-camera analytics soak (swarm run 20261204-137eb2 task #73, 2026-12-04, garden-1/garden-2, 40 min, M4 Pro dev machine; results in apps/server/test/real/results-phase2.md). No dog appeared, so 0 tracks and 0 detections >= 0.25 on the daemon's path in 239 grabbed frames (no false positives). Dog-size sweep (public-domain photo pasted on real frames, apps/server/test/real/synthetic-dog.py): RF-DETR N on the 640x360 sub stretched to 384 scores a dog at about 0.9 OR NOTHING, and the edge is 16-20 % of frame height (0/18 placements at 16 %, 15/18 at 20 %, 18/18 >= 0.86 at 25 %). Lowering minScore or the threshold therefore cannot recover small dogs. 2x2 main-stream tiles with N move the limit to about 12 % (17/18). S on the sub helps only at 16 %. S on tiles adds a static "cat" false positive (garden statue, 0.66). On these garden views a mid-lawn dog is about 8-15 % of frame height, so main-stream tiles or track-guided crops are the proposed fix. Steady cost, 2 cams x 5 fps CoreML: dd-daemon 18.6 % CPU / 0.52 GB, whole stack 29 % / 0.96 GB. CoreML cold compile 31 s (peak RSS 2.0 GB), warm start 5.8 s. Bugs: #76 (EP swap not reported when detect() consumes it), #77 (health rssBytes is peak RSS).
