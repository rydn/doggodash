---
name: vision/phase2b-offline-tiles-crops-check
kind: fact
tags: [phase2b, tiles, crops, rfdetr, resize]
related: [file:apps/server/test/real/results-phase2b.md, file:apps/server/test/real/synthetic-dog.py, file:apps/server/test/real/offline-detect.py, file:crates/dd-vision/src/tiling.rs, file:crates/dd-ingest/src/args.rs]
created: 2026-12-04T05:02:28.592Z
updated: 2026-12-04T05:02:28.592Z
---

Phase 2b offline check, T8 (swarm run 20261204-f70dd2 task #94, 2026-12-04). Fake-lawn lavfi backgrounds plus the public-domain dog photo; no recordings read, no cameras contacted. Results are in apps/server/test/real/results-phase2b.md (offline section). Reproduce with `synthetic-dog.py --fake-lawn`.

Canvas tiles lose detections near the cliff (12% dog height):
- canvas_tiles_n (the daemon's path: main -> 1280x720 bilinear, then 704x396 tiles -> 384 bilinear, tiling.rs merge) vs P16's native main tiles: 9/18 vs 13/18 at main 2560x1440, 11/18 vs 17/18 at 2304x1296. Equal at 16-20%.
- Cause: the two-step bilinear resize is softer. On a paired 54-placement grid it costs a mean score of 0.09-0.11 at 10-12% (22/54 vs 30/54 at 12%).
- The merge is not the cause: the merge_tiles port and IoU dedupe were identical, and the centre-seam 4-way join scored 6/6 from 12%.
- A bicubic canvas->384 tile step recovers all of it (31/54); flags=area for the canvas recovers most (26/54).

Crops:
- Square crops (3x box, 192-720) confirm 8-10% dogs that no tile pass sees (10%: 21/24 vs 1/24).

RF-DETR N position sensitivity:
- Near the size cliff, scores jump with sub-patch position: the same 8% dog scores 0.00-0.94 over +-0.4 box crop offsets, and a 3 px shift moves the score by up to 0.4.
- So counts over few positions are noisy, and crop tracks should tolerate isolated misses.
