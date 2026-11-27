---
name: project/user-choices-2026-11-27
kind: decision
tags: [decisions, host, audio, retention, licensing]
related: []
created: 2026-11-27T12:45:04.753Z
updated: 2026-11-27T12:45:04.753Z
---

User decisions for DoggoDash made on 2026-11-27 (recorded in docs/implementation_plan.md section 7):
- 24/7 host: Mac mini (Apple Silicon). All services (Node app, go2rtc, ntfy, Rust daemon) run natively under launchd; CoreML execution provider for inference.
- Audio: keep audio in ALL continuous recordings (not just event clips). G.711 must be handled in the segment format, likely AAC transcode of audio with video copied.
- Retention: 14 days continuous footage; segments with dog events kept 90 days; free-space guard always applies.
- Remote access: Tailscale only, no port forwarding.
- Licensing: personal use; non-commercial/custom-licence models may be evaluated, permissive models remain defaults, AGPL Ultralytics still avoided.
- Talk-back: yes, planned in phase 1 via go2rtc tapo:// backchannel using the TP-Link cloud password HASH in a 0600 secrets file; video still from plain RTSP.
- Home Assistant: later, optional (phase 6 MQTT bridge).
- Alerts: self-hosted ntfy on the Mac mini.
- Storage: SQLite (see storage/sqlite-relational).
