---
name: vision/go2rtc-rtp-discontinuity-burst
kind: fact
tags: [dd-ingest, go2rtc, timestamps, bug, phase2b]
related: [file:crates/dd-ingest/src/args.rs, file:crates/dd-ingest/src/clock.rs, file:crates/dd-ingest/src/reader.rs, file:apps/server/src/analytics/daemon-config.ts, file:apps/server/test/integration/analytics.int.test.ts]
created: 2026-12-04T05:51:21.267Z
updated: 2026-12-04T06:15:15.916Z
---

Bug found by Phase 2b T7 (swarm run 20261204-f70dd2, 2026-12-04; filed as task #97). It sits between go2rtc and dd-ingest.

What happens:
- The daemon reads `<cam>_sub?video` (video only). If it is the go2rtc producer's first consumer, go2rtc opens the camera source for video only.
- A later consumer that wants audio (the recorder in degraded mode, a live view) makes go2rtc reopen the source underneath the daemon's still-running RTSP session.
- The daemon's ffmpeg logs `RTP: PT=60: bad cseq ...` and sees a PTS jump of hours.
- Its `-vf fps=10` filter fills the jump with duplicate frames at about 10,000 frames/s for about 40 s (391,865 frames measured).
- dd-ingest FrameClock's monotonic `last_ts + 1` rule turns that burst into frame timestamps 70-100 s AHEAD of the wall clock. Every later frame gets last+1 until real time catches up.

Seen in the stack:
- frozen-frame detections over "minutes" of timestamp;
- tracks whose start_ms lies 7-98 s after Node stored them (start_ms > created_ms);
- clusters of 1-sample tracks lasting a few ms;
- the small-dog suite's clock test failing with "expected 87582 to be less than 2000".

Isolated repro (fake camera + go2rtc + the daemon's sub argv, no doggodash code):
- A video-only reader, then B with video+audio: burst.
- B video-only: no burst.
- A without `?video` (still `-an`): no burst.
- A with `-use_wallclock_as_timestamps 1` before `-i`: the bad cseq is still logged, but no burst (a steady 10 fps).

The same session-continuation also happens when go2rtc reconnects a camera blip shorter than the 5 s RTSP timeout.

Fixed (task #97): `-use_wallclock_as_timestamps 1` is now an input option (before -i) of the RTSP sub and main commands (crates/dd-ingest/src/args.rs). FrameClock::timestamp now returns Option<i64> and drops frames instead of stamping them ahead. A token bucket allows BURST_SECS = 2 s of frames at once, then at most MAX_RATE_FACTOR = 2 x fps, and no frame is stamped more than one frame interval ahead of its arrival. Dropped frames still count in frames_decoded but are never sampled. The anchor logic is unchanged: it uses frame numbers, not the PTS.

Validated end to end (2026-12-04, scratch build with only the args.rs flag added): the small-dog integration suite passed 6/6, and its clock test passed with the frame clock at most -36 ms ahead. Without the flag the same test reported 87,582 ms ahead.
