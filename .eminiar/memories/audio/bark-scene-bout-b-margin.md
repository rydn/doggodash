---
name: audio/bark-scene-bout-b-margin
kind: decision
tags: [flaky-test, audio, attribution, fake-camera]
related: [file:tools/fake-camera/src/audio-scenes.ts, file:tools/fake-camera/test/audio-scene.test.ts, file:apps/server/test/integration/audio.int.test.ts, file:apps/server/src/audio/attribution.ts]
created: 2026-12-04T19:13:41.309Z
updated: 2026-12-04T19:13:41.309Z
---

Bark scene timing (task #183, swarm run 20261204-cccd19, 2026-12-04). audio.int 'finds exactly two episodes per cycle' flaked: bout B came out 'visible' (fake-1) / 'other_camera' (fake-2). The flake was in the scene timing and predates phase 5: HEAD 4753877 failed 1 of 3 runs. Measured: the leaving dog's fake-1 track ends (end_ms = last sighting, frame arrival time) at 34.35-34.49 s into the 44 s cycle, not ~33 s. The bout B episode start (first positive window centre - 240 ms, so up to ~0.7 s before the first burst) moves with the audio window phase, which shifts 160 ms per cycle, and landed anywhere in 35.37-35.84 s with B at 36 s. attribute() counts a track when track.endMs + windowMs >= ep.startMs (window 1 s in the suite, and the schema minimum is 1), so any cycle where B started at or before ~35.45 s was attributed. The edge was hit exactly: track end 34455 vs episode start 35455 gave other_camera, and 35456 gave unattributed. Fix: BARK_SCENE bouts moved together by +2 s (A at 12 s, B at 38 s), so the gaps between bouts (22.85 s and 16.65 s) did not change; stats.int's long-bark chain needs both under 23 s. Guards in tools/fake-camera/test/audio-scene.test.ts: b.startS - absentS >= 4, cycleS - boutEnd(B) >= 4, and both gaps < 23. Margin after the fix is ~1.9 s; all 38 B episodes over 3 runs were unattributed. The bark suite now waits one more cycle before the talk-back test (B closes ~44.4 s in), so runtime is ~270-320 s, up from ~211 s.
