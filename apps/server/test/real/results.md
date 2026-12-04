# Real-camera results (T15 part B)

Run on 2026-12-04 against garden-1 and garden-2 (Tapo C530WS) with the user's go-ahead. This
file is scrubbed: no addresses, MACs, usernames or firmware builds.

Setup: the full server stack (`bootServer`, every real area) with go2rtc 1.10.0 from
`.dev-data/bin` on 127.0.0.1:1984/8554 (WebRTC on loopback only), one ffmpeg recorder per camera
(60 s segments), a temp data dir and a temp recordings dir, `config/cameras.local.yaml` used in
place. Before each run: no other go2rtc/ffmpeg/ffprobe process, nothing connected to the
cameras' RTSP port, ports 1984/8554/8555 free. Script: `apps/server/test/real/real-cameras.ts`
(see its header for how to run it).

Two 16-minute soaks were run:

- Soak 1: live, PTZ and go2rtc restart checks passed, but every closed segment was deleted by the
  free-space guard: the temp dir was on the internal disk, which had less free space than the
  default `min_free_gib: 100`. This is the guard working as designed, not a recorder fault. The
  script now sets the guard to 0 for its temp dir.
- Soak 2 (numbers below): the same checks without the PTZ move. The PTZ round trip was done once,
  in soak 1.

## Recording (soak 2, 15.5 min of footage per camera)

| | garden-1 | garden-2 |
|---|---|---|
| Segments (all main stream) | 17 (2 ffmpeg runs) | 17 (2 ffmpeg runs) |
| Gap % (uncovered time / span) | 0.47 % | 0.21 % |
| Gaps flagged (> 2 s) | 1 (3.46 s, from the go2rtc restart) | 0 (the restart gap was under 2 s) |
| Interior segment duration, min / mean / max (sd) | 57.53 / 59.84 / 62.56 s (1.19 s) | 60.00 / 60.03 / 60.06 s (0.02 s) |
| First and last segment of a run | 27-60 s (cut at the next minute boundary, or by shutdown) | same |
| Video | h264 2880x1620, 20.00 fps | h264 2880x1620, 20.00 fps |
| Audio in segments | AAC 16 kHz in every segment | AAC 16 kHz in every segment |
| Average bitrate | 1.55 Mbit/s | 1.39 Mbit/s |
| Storage | 16.8 GB/day | 15.0 GB/day |

Both cameras together: about 31.8 GB/day, so about 445 GB for the default 14 days of retention
(daytime garden scenes; night and motion will change this).

garden-1's segment lengths spread more widely than garden-2's (its keyframes are less regular),
and one segment was 62.56 s, just over the 62.5 s bound in design-6.

## Live view (through the server's authenticated WS proxy)

| | garden-1 | garden-2 |
|---|---|---|
| MSE sub, 10 s | 132 kB, first fragment 38-50 ms | 89-93 kB, first fragment 89-122 ms |
| MSE main, 10 s (while the recorder also reads main) | 1.9-2.0 MB | 1.6-1.8 MB |
| MSE codecs offered | `avc1.4D0029` (video only) | `avc1.4D0029` (video only) |
| WebRTC offer -> SDP answer | yes | yes |

MSE carries no audio: the cameras send G.711 A-law, which MSE cannot play, and go2rtc does not
transcode it. Live audio needs WebRTC (PCMA) or a transcoded stream.

## Camera sessions

- RTSP sessions per camera, sampled every 15 s over both soaks (lsof): at most 2, all from
  go2rtc, never from another process. With the recorder on main plus live viewers on main and sub
  at the same time, each camera had exactly 2 sessions (main + sub).
- go2rtc `/api/streams` during the live checks: one producer per stream (`<id>_main`, `<id>_sub`),
  and viewers share it.

## Recovery after restarting go2rtc (SIGTERM once, half way through)

- go2rtc back (supervisor restart): 1.26 s (both soaks).
- Both recorders' ffmpeg exited with go2rtc and were restarted by their supervisors. garden-1's
  first restart came before go2rtc's RTSP port was up (ffmpeg exit code 195), so it backed off
  once more. That is why garden-1 got a 3.46 s gap and garden-2 one under 2 s.
- Recording continued on main for both cameras afterwards. Nothing else needed a restart.

## PTZ round trip (garden-1, soak 1)

- The camera started on preset "Viewpoint 1" (3 presets synced).
- A 0.3 s pan at velocity 0.5, then Stop: the head moved 0.071 pan units and the movement
  detector reported "stopped" 1.9 s after the command.
- Going back to "Viewpoint 1": 2.05 s, ending exactly on the starting position (error 0.0000 pan
  and tilt).
- Pose log: startup/system, move_start/user, move_end/user, goto_preset/user, move_end/user.
- At the end both cameras were on their original presets. garden-2 was never moved.

## Clocks

ONVIF `GetSystemDateAndTime` compared with the host clock at the start and end of each soak:
the offset stayed within ±0.6 s for both cameras (−0.6 to +0.1 s). The drift over 16 min was
−0.41 s to +0.54 s, which is below ONVIF's 1 s resolution, so there is no measurable drift. The
cameras' clocks agree with the host. Segment times come from the host clock in any case.

## Other

- Talk-back: not tested (no cloud password hash is configured).
- Logs: no camera address, username or password appeared in the server log. The only warnings
  came from the deliberate go2rtc restart (3x "child exited", 1x "go2rtc stream API unreachable").
- The recorder state shows "recording" as soon as ffmpeg is spawned (0 ms after boot), before
  any media arrives. The watchdog covers stalls, but the state means "ffmpeg running", not "bytes
  flowing".
