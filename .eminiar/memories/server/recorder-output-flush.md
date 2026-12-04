---
name: server/recorder-output-flush
kind: decision
tags: [recorder, ffmpeg, watchdog, fmp4]
related: [file:apps/server/src/recorder/args.ts, file:apps/server/test/recorder/flush.test.ts, file:apps/server/src/recorder/camera.ts, file:apps/server/test/real/results-phase2b.md]
created: 2026-12-04T09:10:35.467Z
updated: 2026-12-04T09:10:35.467Z
---

Recorder ffmpeg must flush each fMP4 fragment: `-segment_format_options movflags=+frag_keyframe+empty_moov+default_base_moof:flush_packets=1` (SEGMENT_FORMAT_OPTIONS in apps/server/src/recorder/args.ts; task #108, swarm run 20261204-f70dd2, 2026-12-04). Why: ffmpeg 8 writes the segment muxer's file through a 256 KiB AVIO buffer, so without the flush the open file grows in 256 KiB steps (sizes 28 + n*262144), not once per keyframe. At a low bitrate (a quiet scene, about 20 KB/s) one step takes more than 12 s, and the recorder's 12 s file-growth watchdog restarted a healthy ffmpeg. The media was in the buffer and was flushed on the kill, so the "stalled" files looked complete. A top-level `-flush_packets 1` does NOT reach the segment's inner mp4 muxer; it has to go in segment_format_options. Ruled out: the daemon's main reader on the same go2rtc producer (stalls happened with no main reader too), go2rtc backpressure, and the fake camera (it only made the low bitrate). Evidence: an A/B harness with old and fixed args on the same go2rtc stream. Old args: up to 6 gaps over 12 s in 32 min; fixed args: max gap 2.6 s. Segments were byte-identical. A 30 min fake-perf.ts repeat had 0 stalls. Regression test: apps/server/test/recorder/flush.test.ts (real ffmpeg; fails without the option).
