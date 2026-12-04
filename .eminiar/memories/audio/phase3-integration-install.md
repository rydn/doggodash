---
name: audio/phase3-integration-install
kind: decision
tags: [audio, phase3, integration, deploy]
related: [file:apps/server/test/integration/audio.int.test.ts, file:deploy/install.sh, file:deploy/lib/common.sh, file:deploy/test.sh, file:deploy/README.md, file:docs/implementation_plan.md, file:README.md]
created: 2026-12-04T11:13:58.690Z
updated: 2026-12-04T11:13:58.690Z
---

Phase 3 T13 (swarm run 20261204-9eedd9 task #123, 2026-12-04): integration, install and docs for bark detection.
- apps/server/test/integration/audio.int.test.ts (RUN_INT=1; `cargo build --release -p dd-daemon` first). Ports: bark suite fake 19454/19455/12884/12885/onvif 12920-21, server go2rtc 37984/40054/40055, analytics 22296. YAMNet suite fake 19554/19555/12984/12985/13020-21, go2rtc 38984/40154/40155, analytics 22396. (19254/19354/36984/22196 belong to test/real/fake-perf.ts.)
- Bark suite: two fake cameras with audio "barks", dog walk on fake-1, audio_tagger tone, audioGateHoldMs 3000, recorder timings like the small-dog suite. It sets analytics.audio.attributionWindowS = 1, because with the 5 s default bout B (36 s) is within 5 s of the leaving dog's lastSeen (~33 s) and of the next cycle's walk-in, so it would be "visible". Cases: listening + 2 go2rtc main consumers (recorder + audio) + 1 sub, two camera sessions; 2 cycles × exactly 2 episodes per camera (counts were exactly 6 and 3), A visible on fake-1 / other_camera on fake-2, B unattributed, one of each cross-camera pair is a duplicate; talk pause ends the episode as paused, coverage paused_talk then listening; degrade to sub (sub consumers 3, main 0, 1 camera session) and back.
- Episode endMs is the last positive window (~13.6 s for bout A), not last + quiet.
- YAMNet suite (when models/yamnet.onnx or DD_YAMNET_MODEL exists) runs on the BARK scene, not a plain sine. A steady sine never opens the energy/flux gate (the floor follows it, gateOpenRatio 0), so a sine run would test only the gate. On the bursts YAMNet scores about 14 % of windows and raises 0 episodes. Inference p95 3–8 ms.
- Audio CPU (2 cameras, vision at 2 fps, audio switched on and off twice for 44 s each): ffmpeg audio readers 2.4–2.7 % of one core; the daemon delta is within noise (−0.6 / +0.5 %). Total about 2–3 %; worst case with every window scored adds ≤ 1.6–3.4 % inference.
- analytics.int.test.ts needed no consumer-count change: its temp data_dir has no yamnet.onnx, so audio is no_model and no reader starts.
- deploy: lib/common.sh gains shared_sha256/yamnet_sha256/optional_model_source. install.sh --audio-model FILE (default <repo>/models/yamnet.onnx) goes to <data_dir>/models/yamnet.onnx with YAMNET_SHA256 checked before the build. A missing default only warns (audio no_model); a missing --audio-model is an error; another sha is always refused. deploy/test.sh checks that the YAMNet sha agrees in shared, MODELS.md and the example config, and covers every path.
