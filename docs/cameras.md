# Cameras: setup checklist and probe results (phase 0.1)

Two TP-Link Tapo C530WS pan/tilt cameras on the home LAN behind a mesh router.
This file is the checklist for setting them up for local-only use and the place where the
probe results are written down. Plan reference: `docs/implementation_plan.md`, section 2
("Cameras") and phase 0.1.

**Never write the Camera Account password into this file, a commit, a log or a chat.** It lives
only in `config/cameras.local.yaml` (gitignored, `chmod 600`), read through
`loadCameraConfig()` in `@doggodash/shared`. Template: `config/cameras.example.yaml`.

## Inventory

This repository is public, so real hosts, MACs, the account name and exact firmware builds are
not written here. They live in `config/cameras.local.yaml` (and the router's client list).
`pnpm check-private` (part of `pnpm check`) fails if any of them reach a committed file.

| Id (config) | Name | Host | Firmware (ONVIF, 2026-11-27) | DHCP reservation |
|---|---|---|---|---|
| `garden-1` | Garden 1 | `<garden-1-host>` | 1.4.x | not yet |
| `garden-2` | Garden 2 | `<garden-2-host>` | 1.4.x | not yet |

- Router: `<router>` (mesh). Real addresses: see `config/cameras.local.yaml`.
- Camera Account username: `<camera-account>` (same account name on both cameras). Username and
  password: in the local config only.
- Ports: RTSP 554 (`/stream1` main, `/stream2` sub), ONVIF 2020. Both open on both cameras.

## Checklist

Done items were confirmed on 2026-11-27.

### Access

- [x] **Find the camera IPs.** Found with an nmap scan of the LAN; both answer on 554 and 2020
      (hosts recorded in `config/cameras.local.yaml`).
- [x] **Create the Camera Account** in the Tapo app on each camera (Camera Settings >
      Advanced Settings > Camera Account). Username `<camera-account>`. This is separate from the
      TP-Link cloud login. See the TP-Link ONVIF/RTSP FAQ:
      https://www.tp-link.com/en/support/faq/4465/
- [x] **Password set** for the Camera Account (use a long random one, unique to the cameras),
      stored only in `config/cameras.local.yaml` with mode 600 (the loader refuses
      group/other-readable files).
- [x] **Local config filled in**: `config/cameras.local.yaml` with ids `garden-1` and
      `garden-2`.
- [x] **RTSP works with the Camera Account** on both cameras, main and sub (verified with
      ffprobe over TCP, see the results below).
- [x] **DHCP reservation on the router** (done by the user) for both cameras (Deco app > More > Advanced > Address
      Reservation), using the MACs from the router's client list. Keep the current IPs so
      `config/cameras.local.yaml` does not change. Do not copy the MACs into the repository.

### Camera settings in the Tapo app

- [x] **Codec is H.264**: the cameras already send H.264 Main on both streams, so there was
      nothing to switch. Re-check after every firmware update (other Tapo models went
      H.265-only after updates).
- [x] **Tapo Care off** (no cloud recording subscription or trial active) on both cameras. Done by the user.
- [ ] **SD card / storage rule.** TP-Link's "two of three" rule (Tapo Care, SD card,
      NVR/ONVIF) can silently stop RTSP. With Tapo Care off, SD recording may stay on as a
      fallback, but never combine SD recording with Tapo Care. Note per camera: SD card
      present? recording mode?
- [x] **Auto-tracking off** (it moves the camera and fights the PTZ presets). Done by the user on both cameras.
- [x] **Patrol off** (scheduled pan/tilt tours). Done by the user.
- [ ] **Privacy mode off** and no privacy schedule (it blanks the stream).
- [x] **Firmware version confirmed in the app** and auto-update turned off (auto-update off, done by the user), so firmware only
      changes on purpose (see "Firmware" below). ONVIF already reports the same 1.4.x build on
      both; confirm it matches the app and record the date (exact build: local notes only).

### Measurements still to do

- [x] **Session-limit test** (`sessions`), once with the Tapo app closed and once with it open.
      Fill in the table below. This decides how strictly the "go2rtc is the only client" rule
      has to hold.
- [x] **PTZ move test** (`onvif --move`): a short ContinuousMove, Stop, then GotoPreset. It
      physically moves the camera, so check nothing is in the way. Phase 0.5.
- [ ] **10-minute bitrate** per camera (`bitrate`); the numbers below are from 60 s samples.

## Running the probe

The commands come from `tools/camera-probe` (see its README). Run them from the repository root;
the config path `config/cameras.local.yaml` is relative to the working directory.

```sh
alias camera-probe='pnpm exec tsx tools/camera-probe/src/cli.ts'

camera-probe probe --dry-run                     # shows what would run, credentials redacted
camera-probe probe --camera garden-1             # ffprobe main+sub + bitrate, writes a fixture
camera-probe bitrate --camera garden-1 --duration 600
camera-probe sessions --camera garden-1 --label app-closed   # Tapo app closed on every phone
camera-probe sessions --camera garden-1 --label app-open     # Tapo app open on the live view
camera-probe onvif --camera garden-1             # info, profiles, presets, PTZ status, events
camera-probe onvif --camera garden-1 --move      # ALSO moves the camera
camera-probe offline-check                       # see docs/offline-test.md
```

Keep real-camera runs few and short: each one is an RTSP session against a camera with a small,
unpublished session limit. Fixtures land in `spikes/camera-probe/fixtures/<id>.json` and
`<id>.onvif.json` (credentials and secrets redacted); raw JSON goes to `tools/camera-probe/out/`.

## Results

### Streams (ffprobe over TCP, 2026-11-27)

Both cameras are identical.

| Stream | Path | Video | Audio |
|---|---|---|---|
| main | `/stream1` | H.264 Main, 2880x1620, 25 fps, keyframe about every 2.5 s | G.711 A-law (`pcm_alaw`), 8000 Hz, mono, 64 kbit/s |
| sub | `/stream2` | H.264 Main, 640x360, 25 fps | G.711 A-law (`pcm_alaw`), 8000 Hz, mono |

ONVIF profiles: `profile_1` 2880x1620 (bitrate limit 3584 kbit/s), `profile_2` 640x360
(256 kbit/s), `profile_3` 640x360 (512 kbit/s). One PTZ configuration shared by all profiles.

### Bitrate (60 s samples, 2026-11-27; repeat with 10 min)

| Camera | Main total avg (video avg / peak) | Main GiB/day | Sub total avg | Sub GiB/day |
|---|---|---|---|---|
| garden-1 | 1674 kbit/s (1610 / 1837) | 16.8 | 160 kbit/s | 1.6 |
| garden-2 | 1457 kbit/s (1393 / 1608) | 14.7 | 121 kbit/s | 1.2 |

Daytime garden scenes; night and windy scenes will differ. At these rates 14 days of both main
streams is roughly 0.45 TB, under the plan's 0.6 to 1.2 TB estimate.

### Session limit

Run by the user on garden-1 with the Tapo app closed. It matches TP-Link's documented limit of 2 simultaneous streams.

| Camera | Tapo app | Max concurrent RTSP sessions that kept delivering frames | First refused / stalled at | Notes |
|---|---|---|---|---|
| garden-1 | closed | 2 (main + sub) | 3 | The third session (main) was refused with "Operation not permitted" and the other two stalled while it tried. |
| garden-1 | open | not run | | Expected to leave only 1 RTSP slot while the app views live. |
| garden-2 | closed | not run | | Same model and firmware; assumed identical. |
| garden-2 | open | not run | | |

Consequence: go2rtc's main + sub uses both slots. Opening the Tapo app's live view, or a talk-back session, will displace one of them.

### ONVIF / PTZ

| Camera | Presets | ContinuousMove works | GotoPreset works | GetStatus shows moving | Event topics |
|---|---|---|---|---|---|
| garden-1 | 3 | yes (pan x −0.329 → −0.278, Stop held at −0.266) | yes (returned to preset 1) | no, always `UNKNOWN`; position does update | subscription fails (`socket hang up` on every pull) |
| garden-2 | 4 | not run | not run | `UNKNOWN` | subscription fails |

Movement must therefore be tracked by DoggoDash itself (command sent, then position polled until it stops changing). ONVIF event pull does not work on this firmware; on-camera events will come from the Tapo control API (phase 7) or not at all.

## Recording container (phase 0.4)

`spikes/recording-container/results.md` recommends **fMP4 with video copied (`-c:v copy`) and
audio transcoded to AAC 64 kbit/s**. G.711 A-law cannot be written into MP4 at all, MPEG-TS
with `-c copy` silently drops the audio, and fMP4 H.264 + AAC is the only option that plays
natively in Safari, Chrome and Firefox. MKV with the original `pcm_alaw` is the fallback if raw
audio is ever needed. The A-law 8 kHz audio confirmed above is exactly the case the spike tested.
Browser check by the user: variants (b) fMP4 + AAC and (d) MKV with pcm_alaw both played with good sound. This confirms (b) as the recording format.
The spike used a synthetic source; it still has to be re-run against go2rtc and these cameras in phase 1.

## Firmware

- Current: 1.4.x, the same build on both cameras (from ONVIF GetDeviceInformation; the exact
  build string is kept out of this public repository).
- Policy: pin it. Turn off auto-update and update only on purpose, one camera first, then re-run
  `probe` and `onvif` and compare with the fixtures. Firmware regressions on Tapo cameras have
  broken ONVIF PTZ, RTSP and codecs before (plan section 2).
- Updating needs internet access for the camera; see "Temporarily allowing WAN" in
  `docs/offline-test.md`.
- Downloads and release notes: https://www.tp-link.com/en/support/download/tapo-c530ws/
- Product page: https://www.tp-link.com/en/home-networking/cloud-camera/tapo-c530ws/
