---
name: architecture/camera-ingest-go2rtc-sole-client
kind: decision
tags: [architecture, cameras, go2rtc, security]
related: []
created: 2026-11-27T12:41:35.802Z
updated: 2026-11-27T12:41:35.802Z
---

go2rtc is the only process that connects to each Tapo C530WS camera (plain RTSP with the Tapo "Camera Account" on :554, stream1 main / stream2 sub). Every other consumer (ffmpeg recorder, Rust vision and audio readers) reads go2rtc's loopback restream at rtsp://127.0.0.1:8554/<cam>_main|_sub. Why: Tapo cameras have an undocumented concurrent-session limit and forum reports show failures with just the app plus one RTSP client. go2rtc's tapo:// source is not used for ingest because it needs the TP-Link cloud password; it is reserved for optional talk-back. go2rtc and the Rust daemon bind to 127.0.0.1; only the authenticated Node app is exposed. See docs/implementation_plan.md.
