---
name: cameras/phase0-user-test-results
kind: fact
tags: [cameras, phase0]
related: []
created: 2026-11-27T13:53:01.310Z
updated: 2026-12-03T21:28:33.171Z
---

Phase 0 user tests (real date 2026-12-03): session limit confirmed at 2 per camera (garden-1, Tapo app closed: main+sub OK, third session refused "Operation not permitted"). ONVIF ContinuousMove/Stop/GotoPreset work and position updates, but PTZ moveStatus is always UNKNOWN, so DoggoDash must detect movement by polling position. ONVIF event PullPoint fails (socket hang up) on firmware 1.4.x. Browser playback with sound OK for fMP4+AAC (recording format) and MKV. Camera IPs reserved on the router; patrol off; firmware auto-update off; Tapo Care off; auto-tracking OFF on both cameras (done by the user 2026-12-03). The Mac's clock was fixed by the user on 2026-12-03 (sntp offset ~0 s); offline-check then passed on both cameras with -0.6 s drift. Dates written before that (2026-11-27 in file names, memories and docs) are 6.3 days early.
