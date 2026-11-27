# Camera probe results (0.2 / 0.3 / 0.5 / 0.6)

- Date: 2026-12-03 (real UTC). The host clock read 2026-11-27, see "Host clock" below.
- Machine: Mac mini M4 Pro, macOS 26.5.1, ffmpeg/ffprobe 8.0.1 (Homebrew).
- Cameras: 2x Tapo C530WS, firmware 1.4.x (exact build kept out of the public repo) (`garden-1`, `garden-2`).
- Commands: `camera-probe probe --duration 60`, `camera-probe onvif --events 60` (no `--move`),
  `camera-probe offline-check`. Fixtures: `fixtures/<id>.json`, `fixtures/<id>.onvif.json`.
- Not run yet (left for the user to run deliberately): `sessions` (app closed and app open), `onvif --move`,
  the 10 minute bitrate run and the 0.6 WAN-block test.

## Streams (ffprobe over RTSP/TCP, identical on both cameras)

| Stream | Video | Audio |
| --- | --- | --- |
| stream1 | H.264 Main, 2880x1620, declared 25 fps | pcm_alaw (G.711 A-law), 8000 Hz, mono |
| stream2 | H.264 Main, 640x360, declared 25 fps | pcm_alaw, 8000 Hz, mono |

ONVIF lists the encoder settings as main (frameRateLimit 25, bitrateLimit 3584 kbps, govLength 25),
sub (frameRateLimit 25, bitrateLimit 256 kbps) and a third `jpegStream` profile (stream8, 640x360 at 1 fps).

## Bitrate (60 s, daytime, main and sub read concurrently)

| Camera / stream | Video avg kbps | Peak / min per 10 s | Measured fps | Keyframe interval | Audio kbps | Total | GiB/day |
| --- | --- | --- | --- | --- | --- | --- | --- |
| garden-1 main | 1610 | 1837 / 1252 | 19.9 | 2.5 s | 64 | 1674 | 16.8 |
| garden-1 sub | 96 | 116 / 71 | 19.9 | 2.5 s | 64 | 160 | 1.6 |
| garden-2 main | 1393 | 1608 / 1062 | 20.1 | 2.5 s | 64 | 1457 | 14.7 |
| garden-2 sub | 57 | 68 / 41 | 20.2 | 2.5 s | 64 | 121 | 1.2 |

Findings:
- Both streams deliver about 20 fps, not the 25 fps that the SDP and ONVIF declare. The keyframe interval is
  about 2.5 s (about 50 frames), not the 1 s that `govLength 25` suggests. Recording segment boundaries
  and inference frame sampling should use the measured values.
- Recording both main streams 24/7 takes about 31 GiB/day, so 30 days needs about 1 TB. The night/IR and
  motion figures are still open: re-run with `--duration 600` at night and during activity.

## ONVIF

- Port 2020, ONVIF 2.20 services: device, media (ver10), events, analytics, imaging, PTZ, deviceIO.
  There is no Media2 (Profile T).
- PTZ: GetPresets works (3 on garden-1, 4 on garden-2), and GetStatus returns the position, but
  `moveStatus.panTilt` is always `UNKNOWN`. The camera does not report whether it is moving, so phase 2
  cannot detect motion from ONVIF state and must infer it (by timing after a command, or position changes).
- Advertised event topics (GetEventProperties, fixed set): CellMotionDetector/Motion, TamperDetector/Tamper,
  IntrusionDetector/Intrusion, LineCrossDetector/LineCross, PeopleDetector/People and
  TPSmartEventDetector/TPSmartEvent.
- PullPoint events do not work yet. CreatePullPointSubscription succeeds and returns a subscription at
  `http://<camera>:1025+/event-N_N`. Authenticated GetEventProperties and Unsubscribe on that address
  return 200. Every PullMessages request, however, gets an immediate TCP close ("socket hang up",
  about 10-20 ms) with any timeout or message limit, sent alone or by the `onvif` library. An
  unauthenticated PullMessages gets a proper `ter:NotAuthorized` fault. Open item: check whether the
  camera only serves PullMessages when detection is enabled in the Tapo app, or try WS-BaseNotification
  (Subscribe with a push consumer).

## Clock / offline-check

- Both cameras use NTP and report the correct UTC time (it matches time.apple.com and HTTP Date headers).
- The **host Mac's clock was 545,614 s (about 6.3 days) behind** at probe time, so `offline-check` fails with
  "drift 545614 s". Fix the Mac's time sync before 0.6 and before any recording, because segment
  timestamps come from the host.
- RTSP answers `OPTIONS` with `RTSP/1.0 200 OK` without authentication, so this check needs no credentials.
