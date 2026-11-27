---
name: cameras/tapo-c530ws-measured
kind: fact
tags: []
related: [file:tools/camera-probe/src/cli.ts, file:spikes/camera-probe/results.md]
created: 2026-11-27T13:15:01.374Z
updated: 2026-11-27T13:34:33.713Z
---

Tapo C530WS measurements (fw 1.4.x, cameras garden-1 and garden-2, real date 2026-12-03, from tools/camera-probe; fixtures are in spikes/camera-probe/fixtures, write-up in spikes/camera-probe/results.md).
- stream1: H.264 Main 2880x1620. stream2: H.264 Main 640x360. Both carry pcm_alaw 8 kHz mono (64 kbps).
- The SDP and ONVIF declare 25 fps and govLength 25, but the streams actually deliver about 20 fps with a keyframe every ~2.5 s.
- Daytime 60 s averages: main video 1.4-1.6 Mbit/s, sub video 57-96 kbit/s. Main streams take ~15-17 GiB/day per camera.
- ONVIF on port 2020 (2.20): device, media ver10 (no Media2), events, analytics, imaging, PTZ, deviceIO. Profiles are mainStream, minorStream and jpegStream (stream8, 1 fps).
- PTZ GetStatus moveStatus is always UNKNOWN, so motion state is not available from ONVIF.
- Advertised event topics: Motion, Tamper, Intrusion, LineCross, People, TPSmartEvent.
- PullPoint does not work: CreatePullPointSubscription works (address on port 1025+), but every PullMessages gets an immediate socket hang up. GetEventProperties and Unsubscribe on that address succeed.
- RTSP OPTIONS and ONVIF GetSystemDateAndTime both work without authentication.
- The onvif npm 1.1.1 Onvif.timeShift value is bogus (~1.8e12 ms); measure clock drift from GetSystemDateAndTime instead.
