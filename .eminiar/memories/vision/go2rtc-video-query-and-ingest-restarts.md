---
name: vision/go2rtc-video-query-and-ingest-restarts
kind: fact
tags: [go2rtc, ffmpeg, dd-ingest, phase2]
related: [file:crates/dd-ingest/src/supervise.rs, file:crates/dd-ingest/src/args.rs, file:crates/dd-ingest/tests/lavfi.rs, file:crates/dd-ingest/src/clock.rs]
created: 2026-12-04T01:43:44.464Z
updated: 2026-12-04T01:43:44.464Z
---

Verified 2026-12-04 (task #63 P4, dd-ingest) against go2rtc 1.10.0 (.dev-data/bin) in front of `pnpm fake-camera`, with the server's rtsp default_query "video&audio": appending `?video` to the loopback restream URL (rtsp://127.0.0.1:<rtsp_port>/<cam>_sub?video) makes go2rtc offer only the H.264 track (ffprobe sees 1 stream; /api/streams lists the consumer with medias ["video, sendonly, ANY"]; the plain URL gives video + pcm_alaw). The producer still pulls audio from the camera (one session shared by all consumers). So the daemon needs no `-an` fallback, though dd-ingest passes `-an -sn -dn` anyway. Outage behaviour seen through go2rtc: when the upstream drops, frames stop at once, ffmpeg (-timeout 5 s) logs "Failed reading RTSP data: Operation timed out" about 5 s later and keeps running for about 6 s more before "Error during demuxing" (exit 0). While the camera is unreachable, go2rtc answers a new DESCRIBE with 404 Not Found (ffmpeg exits 8 at once). dd-ingest (crates/dd-ingest/src/supervise.rs) restarts on the first "Failed reading RTSP data", then backs off 1/2/4/8 s (up to 20 s), and the stream was analysing again about 4 s after the camera came back. The startup burst: the first frame arrives about 1.5 s after spawn, then about 12 frames at once, which the min-offset anchor in clock.rs absorbs. A manual check is in crates/dd-ingest/tests/lavfi.rs `rtsp_restream_from_env` (set DD_INGEST_TEST_RTSP).
