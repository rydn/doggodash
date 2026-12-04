---
name: server/recorder-input-loss-and-durations
kind: decision
tags: []
related: [file:apps/server/src/recorder/stderr.ts, file:apps/server/src/recorder/camera.ts, file:apps/server/src/recorder/indexer.ts, file:apps/server/src/recorder/probe.ts, file:apps/server/src/recorder/index.ts, file:apps/server/src/recorder/args.ts]
created: 2026-12-04T01:05:02.680Z
updated: 2026-12-04T01:05:02.680Z
---

Recorder robustness (tasks #53/#54, 2026-12-04). (1) ffmpeg does NOT exit when go2rtc's upstream drops: it logs "Failed reading RTSP data: Operation timed out" and continues on go2rtc's resumed session (no gap row, audio "invalid dropping" flood, container duration blown up by audio PTS jumps). So the recorder (apps/server/src/recorder/stderr.ts + camera.ts) restarts ffmpeg once per run on that line, or on >=20 timestamp-jump warnings in 5 s once the run is 15 s old. ffmpeg stderr is logged by the recorder, rate limited (5 identical lines/min per number-normalised key, then a "repeated" count); the supervisor's stderr level for recorders is silent. RTSP -timeout is 5 s; watchdog 3 s / stall 12 s; recorder backoff maxMs 20 s, resetAfterMs 30 s (so repeated blips do not grow the gap); degradeAfterMs 60 s (failed starts switch to sub only after failing that long: a Wi-Fi blip fails main and sub alike). (2) The indexer uses the video stream duration, not the container's. It clamps to maxSegmentMs = segment_seconds*1000 + 15 s, caps the run-start pull-back at 10 s (a bigger overlap cuts the earlier row instead) and stores gap_before_ms >= 0.
