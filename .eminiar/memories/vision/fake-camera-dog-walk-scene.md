---
name: vision/fake-camera-dog-walk-scene
kind: decision
tags: [fake-camera, testing, rfdetr]
related: [file:tools/fake-camera/src/scenes.ts, file:tools/fake-camera/src/fixtures.ts, file:tools/fake-camera/src/go2rtc-config.ts, file:apps/server/test/integration/analytics.int.test.ts]
created: 2026-12-04T02:57:53.408Z
updated: 2026-12-04T02:57:53.408Z
---

Fake-camera dog-walk scene (phase 2 P14, swarm run 20261204-137eb2 task #72, 2026-12-04). `pnpm fake-camera --scene dog-walk` / startFakeCamera({dogWalk:{image, cameras?}}) puts it on fake-1 (main+sub). Background is a plain lawn colour (0x4a6b3a) instead of testsrc2 and the photo is 35% of frame height: measured with RF-DETR N CPU on 640x360, at 25% height the dog scored 0.48-0.79 (testsrc2 background, below the 0.7 confirm threshold) and at 35% on the lawn 0.80-0.95. The 44 s cycle is wall-clock aligned (overlay expressions use mod(t,44) with t = Unix seconds from the existing RTCSTART setpts), so main/sub agree and tests compute the phase with dogWalkPhase(Date.now()): 0-8 walk in, 8-21 rest, 21-26 hidden (dropout), 26-30 rest, 30-34 walk out, 34-44 absent. Visibility is done by parking x at W: overlay's timeline `enable` had no effect in this graph. Photo: Wikimedia Commons Golden_Retriever_Dukedestiny01_drvd.jpg, public domain (re-checked 2026-12-04), sha256 74cd09d6d360041ff3763af1abcb0a809200a26f784e3baf81321c60b676eb31, fetched at test time to .dev-data/fixtures/dog.jpg (tools/fake-camera/src/fixtures.ts ensureDogPhoto; offline or mismatch -> skip reason). Integration test apps/server/test/integration/analytics.int.test.ts uses ports fake 19054/19055/12484/12485/12520, server go2rtc 34984/39754/39755, analytics 21996, execution_provider cpu, one camera, --max-sessions 2; the talk-back step emulates the talk upstream with an extra ffmpeg RTSP session right after pauseForTalk + releaseSub (the fake has no tapo backchannel).
