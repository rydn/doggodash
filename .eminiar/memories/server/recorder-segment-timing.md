---
name: server/recorder-segment-timing
kind: decision
tags: [recorder, ffmpeg, phase1]
related: [file:apps/server/src/recorder/indexer.ts, file:apps/server/src/recorder/dirs.ts, file:apps/server/src/recorder/camera.ts, file:apps/server/src/recorder/probe.ts]
created: 2026-12-03T22:38:19.427Z
updated: 2026-12-04T01:07:19.312Z
---

Recorder (apps/server/src/recorder, T8, 2026-12-04). Facts verified against ffmpeg 8.0.1: (1) `-segment_list pipe:1 -segment_list_type csv` prints only the BASENAME of each closed segment ("HH-MM-SS.mp4,start,end"), not the day dir, so dirs.ts resolveClosedSegment looks in today's then yesterday's UTC dir. (2) Fragmented MP4 (empty_moov+frag_keyframe) has no nb_frames; fps falls back to avg_frame_rate. (3) The first segment of every ffmpeg run contains the media ffmpeg buffered while probing the RTSP input (~4 s with the fake camera), so its file name is later than its real start and it overlaps the next segment by seconds. Decision: the indexer pulls a predecessor of the same run_id back (start_ms/end_ms shifted so it ends at the successor's start) when the overlap exceeds 2000 ms; start_ms of a run's first row can therefore be earlier than its file name. (4) The rtsp demuxer option in ffmpeg 8 is `-timeout <us>` (socket I/O); the main-stream probe while degraded uses ffprobe -timeout 5000000 reading one video packet. Watchdog (updated by task #53) = probe every 3 s, unhealthy when the open file has not grown for 12 s; the recorder also restarts ffmpeg on "Failed reading RTSP data" or a DTS-warning burst, and the pull-back of a run's first segment is capped at 10 s (task #54) — see server/recorder-input-loss-and-durations. Degraded: only after failing for degradeAfterMs (default 60 s), then 5 consecutive runs without a closed segment, or no segment for max(5 min, 2*segment+30 s), switches main->sub; sub failing too goes back to main and blocks sub for one probe interval (10 min).
