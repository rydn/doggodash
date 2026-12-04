---
name: dev/fake-camera-design
kind: decision
tags: [fake-camera, go2rtc, testing, dev]
related: [file:tools/fake-camera/src/rtsp-proxy.ts, file:tools/fake-camera/src/fake-camera.ts, file:tools/fake-camera/src/clock.ts, file:tools/fake-camera/src/onvif-server.ts, file:scripts/dev.mjs]
created: 2026-12-03T22:13:09.396Z
updated: 2026-12-03T22:13:09.396Z
---

Synthetic cameras for dev/tests (tools/fake-camera, phase 1 T4, 2026-12-04). A second go2rtc 1.10.0 (loopback, RTSP 127.0.0.1:18555, API 127.0.0.1:11984, webrtc/srtp/rtmp disabled) runs exec: ffmpeg sources; a Node RTSP proxy on 127.0.0.1:18554 sits in front. Why the proxy: go2rtc never challenges loopback RTSP clients (even with rtsp username/password/local_auth), and it cannot cut a single consumer: DELETE /api/streams only refuses new consumers, and killing the exec ffmpeg makes go2rtc restart it while consumers stay connected. So the proxy does Digest/Basic auth (dev/dev), an optional per-camera session limit (453) and faults: drop (cut sessions, close new ones, ONVIF sockets closed), refuse (503 for new sessions), freeze (RTP discarded, RTSP replies still pass). Control API 127.0.0.1:11985 (POST /faults {camera,kind,seconds}, GET /status). Homebrew ffmpeg 8 has no drawtext (no freetype): the burned-in UTC clock is seven-segment drawbox filters with enable expressions, with timestamps shifted to Unix time via setpts=PTS+RTCSTART/(1000000*TB); filter graphs are passed as files with ffmpeg's `-/filter_complex <file>` to avoid go2rtc argument-splitting issues. libx264 ultrafast needs `-x264-params cabac=1` to report Main profile like the cameras. Fake ONVIF on 12020/12021 mimics the C530WS: MoveStatus always UNKNOWN, no zoom, clock 6 days off, PullPoint hangs up.
