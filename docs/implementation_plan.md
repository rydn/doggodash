# DoggoDash: Implementation Plan

A private, local video recording system for two TP-Link Tapo C530WS cameras, growing into an analytics system that turns the dogs' movement, barking and other events into statistics.

- **Status:** plan only. No code has been written. User decisions are recorded in section 7.
- **Date:** 2026-11-27.
- **Research:** eminiar swarm run `20261127-daada9`. Six researchers, one source-verification pass and one critic. Findings are on the run's blackboard. Sources are listed at the end of this document.

---

## 1. Goals and constraints

| | |
|---|---|
| **Privacy** | Everything runs on the LAN. No cloud services, no cloud accounts in the data path, no telemetry. Remote access only through a VPN. |
| **Languages** | Node + TypeScript for the app. Rust for video/audio processing and AI inference. Python only offline, for model export, fine-tuning and test fixtures. Never at runtime. |
| **Storage** | SQLite for all relational data (user decision). Video segments live on disk; SQLite indexes them. |
| **Cameras** | 2 × Tapo C530WS: 5 MP (2880×1620), pan 340° / tilt 90°, 2.4 GHz Wi-Fi 6, RTSP on 554, ONVIF Profile S on 2020. |
| **Phase 1** | Live viewing and recording. Analytics come later and must not require re-architecting phase 1. |

---

## 2. Key findings that shape the plan

### Cameras
- **Local access works without the cloud.** RTSP: `rtsp://USER:PASS@IP:554/stream1` (main, 2K) and `/stream2` (sub, low-res). ONVIF Profile S on port 2020 gives PTZ, presets and events.
- **Credentials.** Both use a *Camera Account* created once in the Tapo app. It is not the TP-Link cloud login.
- **Concurrent session limit: 2 video streams per camera.** TP-Link's FAQ says each camera "supports up to 2 simultaneous video streams", whether from the Tapo app or RTSP. go2rtc's main and sub stream use both slots, so the Tapo app's live view and any `tapo://` talk-back session compete with them. **Design rule: exactly one process talks to each camera, and it opens at most two streams.**
- **Audio.** Most likely G.711 A-law, 8 kHz, mono. This comes from C520WS and TD25 reports and is not yet probed on a C530WS. 8 kHz caps audio content at 4 kHz, which affects bark-model accuracy.
- **Codec.** The spec sheet says H.264. Other Tapo models switched to H.265-only after firmware updates.
- **Firmware regressions recur.** Reported problems include ONVIF PTZ breakage, RTSP "connection refused" after weeks, SEI errors on stream1, and freezes at full resolution while the app is open. Pin firmware and monitor stream health.
- **Storage rule.** TP-Link's "two of three" rule (Tapo Care, SD card, NVR/ONVIF) can silently disable RTSP recording. Turn off Tapo Care. Do not combine SD recording with Tapo Care.
- **`tapo://` (go2rtc's proprietary source) needs the TP-Link cloud password.** Use it only if two-way audio is wanted, and then only with the password hash.

### Recording and streaming
- **Do not adopt a full NVR.** Frigate, Viseron and ZoneMinder each bring their own pipeline, database and UI in Python or PHP, which would fight the Rust analytics. Scrypted's NVR is paid. Moonfire is GPLv3 and H.264-only. Use them as design references.
- **Use go2rtc (MIT, Go, single binary) as the only camera client.** It restreams over loopback RTSP to every other consumer. It also serves live view over WebRTC (sub-second), MSE or HLS.
- **Record with ffmpeg `-c copy`** (no re-encode) into 60 s segments, supervised by Node. `fluent-ffmpeg` is archived and deprecated, so use `child_process.spawn` with argument arrays.
- **Browser H.265 support.** Safari plays it, Chrome/Edge 136+ play it depending on hardware, and Firefox does not. Prefer H.264 on the camera.
- **Container versus audio.** MP4/fMP4 does not reliably carry G.711. The audio must be transcoded to AAC, or segments written as MPEG-TS or MKV. This is a day-one spike.
- **Disk.** About 10.8 GB/day per 1 Mbps. Both cameras at 2–4 Mbps H.264 use about 43–86 GB/day, so 30 days takes about 1.3–2.6 TB. This is an estimate; measure real bitrates in phase 0.

### Vision (verified against primary sources)
- **Detector: RF-DETR N/S/M (Apache-2.0).** COCO AP 48.4 / 53.0 / 54.7. ONNX, OpenVINO and CoreML exporters, and supported in the Rust `usls` crate. The XL, 2XL, Atto, Femto and Pico sizes use Roboflow's PML licence. Avoid them.
- **Avoid these licences:**
  - Ultralytics YOLOv8/11/12/26/27: AGPL-3.0.
  - YOLO-NAS weights, DEIMv2, DeepLabCut SuperAnimal: non-commercial.
  - MegaDetector MDv1000: GPL/AGPL inference code.
  - DINOv3: custom licence.
- **Fallback detectors:** RT-DETRv2/v4 and D-FINE (Apache-2.0).
- **Tracking:** ByteTrack (MIT). BoT-SORT adds camera-motion compensation.
- **Telling the two dogs apart:** DINOv2 embeddings (Apache-2.0) on each dog crop, nearest-centroid or kNN against a labelled gallery, an "unknown" state, and one vote per track. A community project reports 90% accuracy with 5–10 crops per pet using a similar approach.
- **Activity:**
  - Start with track kinematics (stationary, walking, running) plus a small posture classifier on DINOv2 features (lying, sitting, standing).
  - Later add RTMPose-m AP-10K keypoints (Apache-2.0, official ONNX).
  - Eating, digging and toileting need the user's own labelled clips. No ready model exists.
- **Local VLM captions (optional):**
  - Qwen3-VL 2B/4B (Apache-2.0, official GGUF), SmolVLM2 (Apache-2.0) or Moondream 2 (Apache-2.0), served by llama.cpp or MLX.
  - Moondream 3 is BSL and Qwen2.5-VL-3B is research-only. Avoid both.

### Audio
- **AudioSet classes to use, mapped by mid not index:** Bark `/m/05tny_`, Yip `/m/07r_k2n`, Howl `/m/07qf0zm`, Bow-wow `/m/07rc7d9`, Growling `/m/0ghcn6`, Whimper (dog) `/t/dd00136`, Dog `/m/0bt9lr`.
- **Model:** EfficientAT mn10_as (MobileNetV3, 47.1 mAP, 32 kHz) as the primary, YAMNet (16 kHz, tiny) as the easy start. Both cost a few percent of one CPU core per stream.
- **8 kHz input is out of distribution.** Bark and howl should survive because most of their energy is below 4 kHz. Whine and growl will degrade. The fix is a small classifier head trained on band-limited data and the user's own labelled clips.
- **Episodes.** A community Tapo + YAMNet project uses windows of about 1 s with a 0.5 s hop. A bout starts at 3 of 5 positive windows and ends after about 4 s of negatives. Episodes under 1 s are dropped and gaps under 5 s merged.
- **Attributing a bark to a specific dog** with one mono microphone is best effort. Fuse it with vision, and store a confidence plus "unattributed".

### Runtime architecture
- **No Python at runtime.** RTSP, decoding, inference, tracking and audio all run in Rust.
- **Rust runs as a separate daemon, not a napi-rs addon.** A native crash must not kill the web app. It talks to Node over HTTP + WebSocket (axum, with TypeScript types generated by `ts-rs`). Frames never cross the boundary, only events.
- **Decoding: `ffmpeg-sidecar`** (an ffmpeg child process with hardware decode: VideoToolbox, QSV/VAAPI or NVDEC), sampling 2–5 fps from the substream. `retina` (pure-Rust RTSP) is the upgrade path.
- **Inference: `ort`** (ONNX Runtime bindings, 2.0.0-rc.x; no stable 2.0 yet) with CoreML, OpenVINO or CUDA/TensorRT execution providers. `usls` pins an exact ort release candidate, so the two must agree.
- **Docker on macOS cannot reach the Apple GPU or Neural Engine.** On a Mac host, the Rust daemon runs natively under launchd.
- **Load.** 2 cameras × 5 fps is about 10 inferences per second. Any candidate host handles that easily. Frigate's figures for a small detector: M1 9 ms, N100 30 ms, RTX 3050 10 ms.

### Prior art
- **No open-source project combines NVR, multi-camera and multi-dog analytics.** The closest projects are small 2026 repos, each covering one piece:
  - **OpenPetCam:** detector plus a verifier model trained on the user's own camera, and a timeline.
  - **gd-25/ubuntu:** Tapo audio, YAMNet and bark episodes.
  - **pet-report:** Frigate plus a VLM producing a journal, with user corrections.
  - **cat-id:** pet identity from embeddings, with an "unknown" state.
- **Lessons:**
  - Identity is the hard part.
  - Rest time must come from "present and stationary" segments, because still dogs stop being re-detected.
  - Every statistic must link to its clip and be correctable.
  - Store heartbeats so a dead camera is never read as "no activity".
  - PTZ movement breaks zones and heatmaps.

---

## 3. Target architecture

```
                 ┌──────────────────────── host (LAN only) ─────────────────────────┐
 Tapo C530WS #1 ─┤ RTSP :554                                                        │
 Tapo C530WS #2 ─┤   ▼  (one session per camera stream)                             │
                 │ ┌────────┐  loopback RTSP 127.0.0.1:8554                         │
                 │ │ go2rtc │──────────┬──────────────────┬───────────────┐         │
                 │ └───┬────┘          │                  │               │         │
                 │     │ WebRTC/MSE    ▼                  ▼               ▼         │
                 │     │        ffmpeg segmenter   Rust daemon (vision) Rust daemon │
                 │     │        (-c copy, 60 s)    substream 2-5 fps    (audio PCM) │
                 │     │        supervised by Node RF-DETR→ByteTrack→  log-mel→     │
                 │     │               │           DINOv2 ID→activity  EfficientAT  │
                 │     │               ▼                  │ events (WS/HTTP, idempotent)
                 │     │        /recordings/<cam>/<date>/ ▼               ▼         │
                 │     │               │          ┌──────────────────────────────┐  │
                 │     └───────────────┼─────────▶│ Node app (Fastify + TS)      │  │
                 │      ONVIF PTZ :2020│          │ • SQLite (WAL, single writer)│  │
                 │      (from Node) ◀──┘ index    │ • segment index, retention   │  │
                 │                                │ • events, rollups, stats API │  │
                 │                                │ • auth, PTZ, health, notify  │  │
                 │                                └──────────────┬───────────────┘  │
                 └───────────────────────────────────────────────┼──────────────────┘
                                                                 ▼
                                                React + Vite UI (live, timeline, stats)
                                                remote access only via WireGuard/Tailscale
```

**Rules**
1. **go2rtc is the only client of each camera.** Everything else reads go2rtc's loopback restream. This keeps the camera session count at most 2 (main plus sub) regardless of how many consumers exist.
2. **Node owns SQLite and is its only writer.** The Rust daemon sends events with idempotency keys and spools them to disk if Node is down.
3. **Only the Node app is exposed on the LAN, behind authentication.** go2rtc and the Rust daemon bind to 127.0.0.1. The browser reaches go2rtc live video through a Node reverse proxy.
4. **Every analytic is tied to a camera pose.** It carries the PTZ preset id, and frames captured while the camera moves are skipped.

### Repository layout (planned)

```
doggodash/
├─ apps/
│  ├─ server/          Node + TS (Fastify): API, SQLite, recorder supervisor, retention, PTZ, auth
│  └─ web/             React + Vite: live view, timeline playback, stats dashboards, labelling
├─ packages/
│  ├─ shared/          TS types (incl. ts-rs generated types from Rust), zod schemas
│  └─ db/              Drizzle schema + committed SQL migrations
├─ crates/
│  ├─ dd-ingest/       ffmpeg-sidecar frame/PCM readers, PTZ-motion gating
│  ├─ dd-vision/       detector trait, RF-DETR (ort), ByteTrack, DINOv2 ID, posture
│  ├─ dd-audio/        log-mel (realfft), audio tagger (ort), episode builder
│  └─ dd-daemon/       axum service: WS event stream, control API, spool
├─ models/             ONNX files + MODELS.md (source, licence, input spec, sha256)
├─ tools/              offline Python: ONNX export, fine-tuning, mel parity fixtures
├─ deploy/             go2rtc.yaml template, launchd/systemd units, compose file
└─ docs/
```

pnpm workspaces for the TypeScript packages and a Cargo workspace for the Rust crates.

---

## 4. Phases

Each phase ends in something usable. Detailed task breakdowns are written at the start of each phase.

### Phase 0: Groundwork and spikes (about 1 week)

Goal: replace every unverified assumption that affects phase 1 with a measurement.

| # | Spike | Output |
|---|---|---|
| 0.1 | **Camera setup:** create the Camera Account, give each camera a DHCP reservation, disable Tapo Care, disable auto-track and patrol, choose H.264 if the option exists, note firmware versions. | `docs/cameras.md` |
| 0.2 | **Probe streams:** run `ffprobe` on stream1 and stream2 of both cameras. Record codec, resolution, fps, bitrate (over 10 min), audio codec and sample rate. | Committed fixtures, `docs/cameras.md` |
| 0.3 | **Session limit:** the documented limit is 2 video streams. Confirm it with `camera-probe sessions`, then test whether a `tapo://` talk-back session or the Tapo app's live view counts as a third stream while go2rtc holds main + sub. | Confirms rule 1; decides how talk-back and app viewing coexist |
| 0.4 | **Recording container (critical: audio is kept in all recordings):** does a G.711 track survive `-c copy` into fMP4? Compare video copy + `-c:a aac` (preferred) with MPEG-TS. Check playback with sound in Safari, Chrome and Firefox, and CPU cost of the audio transcode. | Decision on segment format |
| 0.5 | **ONVIF from Node:** with the `onvif` npm package, test ContinuousMove, GotoPreset, GetStatus (is it moving?) and event PullPoint. Check which motion and pet topics exist. | Decision on PTZ adapter |
| 0.5b | **Mac mini as a server:** auto-login, launchd KeepAlive, disable automatic OS update restarts, power-failure restart, disk choice for about 1–1.5 TB of footage. Install Tailscale. | `docs/host.md` |
| 0.6 | **Offline network test:** block WAN for the cameras and cold-reboot them. Do they rejoin Wi-Fi and keep RTSP? Is NTP time correct? | Decision on firewall policy |
| 0.7 | **Inference on the Mac mini:** RF-DETR N and S ONNX through `ort` on the CoreML execution provider versus CPU at 2 × 5 fps. Record latency, CPU usage and how much of the graph CoreML actually runs. | Detector confirmation (input to phase 2) |
| 0.8 | **Scaffold the repository:** pnpm and Cargo workspaces, lint and format (Biome or ESLint + Prettier; rustfmt + clippy), CI, licence policy and the `MODELS.md` template. | Empty, building monorepo |

**Exit:** real stream specs recorded, segment format chosen, host chosen, repository builds.

### Phase 1: Live viewing and recording (about 3–4 weeks)

Goal: a reliable, private NVR for the two cameras with live view, continuous recording, timeline playback and PTZ.

**1A. Ingest**
- go2rtc as a supervised sidecar, with its config generated by Node from SQLite camera records.
- Secrets in a mode-0600 file and never in logs. go2rtc API and RTSP bound to 127.0.0.1.
- Main and sub stream per camera. Optional `ffmpeg:` audio transcode source in go2rtc if phase 0.4 needs it.
- Talk-back: a `tapo://` backchannel source per camera using the TP-Link cloud password *hash* (never the plaintext), stored in the 0600 secrets file. Video still comes from plain RTSP.

**1B. Recorder**
- One ffmpeg process per camera reading `rtsp://127.0.0.1:8554/<cam>_main`, copying video (`-c:v copy`) and keeping audio in every segment, with the segment muxer at 60 s. The format comes from phase 0.4: fMP4 with audio transcoded to AAC (expected), or MPEG-TS.
- Node supervises each process. Exponential backoff on restart. A watchdog on segment file growth. Health heartbeats.
- When a segment closes, Node indexes it in `recording_segments`: camera, start, end, path, bytes, codec and a `has_gap` flag.
- Degraded mode: record the substream if the main stream keeps failing, which a firmware report suggests can happen.

**1C. Retention and storage**
- Continuous footage kept 14 days. From phase 2, segments containing dog events are kept 90 days. Both are settings.
- A free-space guard deletes the oldest segments first when the disk drops below a threshold, whatever their age.
- Expected disk use: about 0.6–1.2 TB for 14 days of both cameras at 2–4 Mbps, plus event footage. Confirm with phase 0.2 bitrates.
- Disk usage dashboard: GB/day per camera and the projected number of days left.

**1D. Live view**
- WebRTC through go2rtc's player, falling back to MSE.
- Grid of both cameras showing the substream. Click for the main stream.
- Node proxies go2rtc's signalling so the browser never reaches go2rtc directly.

**1E. Playback**
- Timeline per camera: a canvas scrubber over the segment index that shows gaps.
- Plays segments over HTTP range requests or a generated HLS VOD playlist.
- Export a clip: concatenate segments and trim with `-c copy`.

**1F. PTZ**
- `PtzAdapter` interface implemented with the `onvif` npm package: move, stop, go to preset, save preset, status.
- UI joystick and preset buttons.
- Every PTZ move is logged to `camera_pose_log`, which phase 2 analytics need.

**1G. Talk-back**
- Push-to-talk button in the live view. The browser microphone goes over WebRTC to go2rtc, which sends it to the camera speaker through the `tapo://` backchannel.
- Available only to the authenticated admin. Every talk-back session is logged.
- If phase 0.3 shows talk-back counts as a third stream, talk-back opens its session only while the button is held, and the UI warns that the sub stream (or the Tapo app) may drop for that time.

**1H. Platform**
- Fastify app, SQLite through better-sqlite3 and Drizzle with committed migrations, a backup before each migration, and a nightly `VACUUM INTO` backup.
- Authentication: one admin account with an argon2 password hash and a session cookie, served on the LAN. Optional Caddy for TLS.
- Camera health: online/offline, fps, bitrate and last-segment age, debounced so flaps don't spam. Alert through a self-hosted ntfy server on the Mac mini when a camera goes offline.
- Remote access through Tailscale only. The app binds to the LAN and Tailscale interfaces; nothing is port-forwarded.
- Deploy on the Mac mini: launchd plists for the Node app, go2rtc, ntfy and (from phase 2) the Rust daemon. All run natively; Docker is not needed.

**Phase 1 data model (initial)**
`cameras`, `camera_streams`, `camera_presets`, `camera_pose_log`, `recording_segments`, `stream_health`, `users`, `sessions`, `settings`.
All tables STRICT, timestamps as UTC integer milliseconds. Pragmas: WAL, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`, `auto_vacuum=INCREMENTAL`.

**Exit criteria**
- 7 days of continuous recording on both cameras with under 1% gap time, and automatic recovery from camera reboots and Wi-Fi drops.
- Live view under 1 s latency on the LAN and over Tailscale, in Safari and Chrome, with audio.
- Push-to-talk reaches each camera speaker.
- Scrub to any minute in the retention window and play it within 2 s.
- Retention keeps disk usage under budget without manual action.

**Phase 1 results (real cameras, 2026-12-04, `apps/server/test/real/results.md`)**
- 15.5-minute soak on both cameras: 17 segments each, gap time 0.47% on garden-1 (one 3.5 s gap caused by a deliberate go2rtc restart) and 0.21% on garden-2. Segments are H.264 2880×1620 at 20 fps with AAC 16 kHz audio, 57.5–62.6 s long.
- Storage: 1.55 and 1.39 Mbit/s, about 16.8 and 15.0 GB per day, so about 445 GB for 14 days of both cameras.
- Live view works through the authenticated proxy on main and sub streams; at most 2 sessions per camera, all held by go2rtc. go2rtc restarts recover in about 1.3 s.
- PTZ round trip on garden-1 returned exactly to its preset; camera clocks are within ±0.6 s of the host.
- Known limits: the MSE fallback plays video without sound because browsers cannot decode G.711 over MSE (WebRTC carries the audio). The free-space guard's default `min_free_gib: 100` deletes footage on a disk with less free space than that, so size the footage disk accordingly or lower the setting. Talk-back is untested until a cloud password hash is configured.

### Phase 2: Vision analytics foundation (about 3–4 weeks)

Goal: detect and track dogs, people and other animals, store them as events, and link events to recordings.

- **Rust daemon (`dd-daemon`):**
  - Reads each camera's substream from go2rtc loopback through `ffmpeg-sidecar` with hardware decode at 2–5 fps, scaled to the model's input size. Raised to about 10 fps while a dog track is active.
  - Detector: RF-DETR N or S ONNX through `ort`, using the execution provider chosen in phase 0.7. It sits behind a `Detector` trait so RT-DETRv2 or D-FINE can be swapped in.
  - Tracker: ByteTrack (a Rust port, or the `usls` `mot` feature).
  - Motion gating: Node pushes PTZ status. Frames are skipped while the camera moves, and tracks reset after a move.
  - Event stream to Node over WebSocket: `track.start`, `track.update` (1 Hz sample), `track.end`, `health`. Each carries a UUID idempotency key, and events are spooled to disk while Node is unreachable.
- **Node:**
  - Ingests events into `tracks`, `track_samples` and `events_in` (an idempotency log).
  - Links each track to its recording segments.
  - Event-aware retention: segments with dog events are kept longer than empty footage.
- **UI:** event markers on the timeline, an event list with thumbnails (a cropped main-stream frame), and filters by class and camera.
- **Zones:** polygons drawn per camera *preset*, so zones survive the camera returning to a preset.
- **Filters** (from Frigate's experience): minimum score, a median-of-history threshold, minimum and maximum area, zone inertia, and a "stationary" state so resting dogs aren't lost.

**Exit:** dogs detected and tracked in daylight with acceptable false positives on a labelled sample of the user's footage. The precision and recall target is set after measuring a baseline in the first week.

**Phase 2 status (2026-12-04): implemented and soaked on the real cameras; small-dog detection and the exit criterion open**
- Built: `dd-daemon` (`crates/dd-daemon` with `dd-ingest` and `dd-vision`) as a child of the Node server; RF-DETR N through `ort`, analysing on the CPU at once and switching to CoreML once compiled; an in-house ByteTrack with a stationary state, the Frigate-style filters, zones per preset and PTZ gating; a spooled WebSocket protocol with idempotent ingest into `tracks`, `track_samples`, `track_zones`, `events_in` and `analytics_coverage`; footage around dog tracks kept 90 days; thumbnails, the event list, timeline markers, the zone editor and the analytics health card and settings in the web app; `deploy/install.sh` builds the daemon and installs it with the model (sha256 checked).
- Changed from the plan above: software decode (the 640x360 substream costs little; `analytics.hwaccel` keeps VideoToolbox as an option), 5 fps normally and 10 fps while a dog is tracked, an own ByteTrack instead of `usls`. The daemon reads go2rtc's loopback RTSP without authentication, like the recorder, because go2rtc 1.10.0 cannot authenticate loopback clients (an authenticated stream for both is a later hardening item). Talk-back pauses analysis of that camera, so the camera's 2-session limit still holds.
- Measured on the dev Mac (M4 Pro): CoreML compiles in about 32 s on the first start and loads from its cache (483 MB) in about 6 s, with a memory peak of about 1.8 GB; about 17 ms per frame on CoreML; about 14 % of one core and 0.7 GB with the two synthetic cameras. The release binary links ONNX Runtime statically.
- Real-camera soak (40 min, both cameras, dev Mac; `apps/server/test/real/results-phase2.md`): no gaps beyond a deliberate daemon restart, dd-daemon about 19 % of one core and 0.52 GB steady, inference p95 under 50 ms, warm CoreML restart in 5.8 s. No dog appeared, so detection quality was measured by pasting a dog into real frames: on the 640x360 substream RF-DETR N finds a dog only from about 20 % of frame height, while a dog mid-lawn is about 8–15 %. Lower thresholds cannot help (small dogs score 0) and RF-DETR S adds little.
- Phase 2b (small dogs) is below.
- Open: the soak on the Mac mini, a soak with the dog outside by day and by night, and the exit criterion's baseline on a labelled sample of real footage.

**Phase 2b status (2026-12-04): small-dog detection implemented on synthetic and fake-camera footage; real-dog soak open**
- Built: a second reader per camera on go2rtc's `<cam>_main` (no extra camera session; go2rtc shares the recorder's main connection). It decodes on VideoToolbox and scales on the GPU (`scale_vt`) to 1280x720, falling back to the CPU scaler. It feeds:
  - a 2x2 tile pass (704x396 tiles, 10 % overlap, bicubic to 384) whose detections are merged across seams;
  - follow-crops (3x the box, 192–720 px, 5 fps, up to 2 per camera) on dog tracks smaller than 0.22 of frame height.
- Guard rails:
  - Node sends the main URL only after the recorder has been on the main stream for 30 s, and withdraws it when the recorder degrades.
  - The main pass runs on CoreML only.
  - A governor skips tiles above 75 % busy and crops above 90 %.
  - A track seen only on the main stream must move within 60 s, or its spot is masked for 30 min; PTZ moves clear the masks.
  - Dog and cat share one track with a vote on the class; `track.updated` reports a change of class.
- Fixed on the way:
  - the recorder flushes each fMP4 fragment (`flush_packets=1`), so quiet scenes no longer trip the 12 s stall watchdog;
  - ffmpeg children are spawned one at a time, fixing a pipe leak on macOS;
  - a re-sent startup preset no longer ends tracks.
- Measured (`apps/server/test/real/results-phase2b.md`):
  - synthetic dogs on real-sized frames are found down to about 8–10 % of frame height on crops, with tiles matching native-resolution tiles;
  - with two fake cameras at full load the daemon uses about 47 % of one core and 1.5 GB in total, mostly the main-stream ffmpegs;
  - a tile pass takes about 73 ms, adding 17–26 ms median latency to substream frames.
- Open:
  - a soak with the real dog outside (needs the user's go-ahead) and on the Mac mini;
  - cats seen only on the substream are labelled but not followed when the main pass is off.

### Phase 3: Audio and bark detection (about 2–3 weeks)

Can run in parallel with phase 4 once phase 2's daemon exists.

- **Audio ingest:** a second `ffmpeg-sidecar` per camera reading go2rtc loopback, producing mono 16-bit PCM resampled to the model rate. No extra camera session.
- **Record a labelled sample first:** 1–2 weeks of audio with the user tagging real barks, howls and whines. This is used to choose the model and calibrate thresholds.
- **Pipeline:**
  1. Energy and spectral-flux gate.
  2. Log-mel computed in Rust with `realfft` and a hand-written filterbank matching the model's preprocessing exactly.
  3. YAMNet first, then EfficientAT mn10_as once its ONNX export spike succeeds.
  4. Fine-tuned head on band-limited (4 kHz) data.
- **Episode builder:** hysteresis with 3 of 5 windows to open and about 4 s of quiet to close. Drop episodes under 1 s and merge gaps under 5 s. Record start, end, kind, bark count, peak score and confidence, and save a 5–10 s clip.
- **Attribution:** join each episode to vision tracks within ±N seconds and assign a dog with a confidence, otherwise "unattributed".
- **Privacy:** audio stays in continuous recordings by user decision, so it follows the same 14-day retention. Bark analysis runs in memory on the live stream and does not need extra copies. A per-camera mute setting is kept for later.
- **Parity tests:** compare Rust mel features and scores against a Python reference on fixture clips in CI.

**Exit:** bark episodes per hour match the user's manual count within an agreed tolerance on a held-out day.

**Phase 3 status (2026-12-04): bark detection implemented and tested on synthetic audio; the user's labelled sample and the exit criterion open**
- Built:
  - `crates/dd-audio`: YAMNet's front end in Rust (realfft in f64, 64 HTK mel bands 125–7500 Hz, 0.96 s patches every 0.48 s); an energy and spectral-flux gate over a rolling 60 s noise floor; an onset detector for bark counts; YAMNet through `ort` (one CPU-only session); an optional per-kind logistic head on YAMNet's embeddings; the episode builder (3 of 5 windows to open, 4 s quiet and a 5 s merge gap to close, 30 min cap with continuations).
  - `dd-daemon` reads each camera's audio from go2rtc as `?audio` on the stream the recorder has held for 30 s (main, or sub while degraded), so it adds no camera session. One `dd-audio` thread serves all cameras with batched inference. Protocol v3 adds spooled `audio.state`, `bark.start` and `bark.end`.
  - Node: `bark_episodes`, `audio_labels`, `audio_label_spans` and `audio_coverage` (migration `0002_audio`); attribution to dog tracks (visible, other_camera or unattributed) and cross-camera duplicates; talk-back ends an open episode as `paused`; label spans keep their footage; routes for episodes, waveforms, labels, the per-hour evaluation and the dataset export.
  - Web: a Barks tab with an episode drawer in Events, a bark lane on the timeline, the labelling page `/audio/label` with the evaluation panel, and audio in the health card, settings and per-camera overrides.
  - Tools: `tools/export-yamnet` (pinned and deterministic; sha256 in `models/MODELS.md`), `tools/audio-reference` (a numpy reference and 13 synthetic fixtures, checked in CI), `tools/bark-head` (the head trainer), the `bark-replay` CLI for threshold sweeps, and the fake camera's `--audio barks` scene. `deploy/install.sh` installs `yamnet.onnx`, sha256 checked. It is optional: without it audio shows `no_model`.
- Changed from the plan above:
  - The pipeline came first, not the labelled sample. The labelling page is how the user's sample gets made. Until then the thresholds are defaults (bark 0.35, others 0.3).
  - EfficientAT mn10_as is deferred. It would sit behind the same tagger trait.
  - No clips are saved. An episode stores an 8 s clip window that plays from the continuous recordings, and the clip export saves it.
  - Bark episodes do not extend retention by default (`protectBarkFootage` off); attributed barks are covered by their dog track's 90 days.
  - The fake camera's bark scene repeats every 44 s, the dog-walk cycle, not every 60 s.
- Measured (dev Mac, synthetic audio only):
  - Parity: the Rust log-mel matches the numpy reference within 2e-4 on every fixture. YAMNet's ONNX export matches the Keras model within 7.8e-5. The Rust YAMNet scores match the reference within 2e-3.
  - `audio.int.test.ts` (two fake cameras, real `dd-daemon`, tone tagger):
    - every 44 s cycle gives exactly 2 episodes per camera, with bark counts 6 and 3 (exact in both cycles);
    - bout A is `visible` on the dog's camera and `other_camera` on the other; bout B is `unattributed`;
    - one episode of each cross-camera pair is marked as the other's duplicate;
    - a talk-back pause ends the open episode as `paused`, and listening resumes after it;
    - the audio follows the recorder to the sub stream while it is degraded, and back again;
    - no camera ever had more than its 2 sessions.
  - Real YAMNet on the same scene: inference p95 3–8 ms per call (two runs), the gate open for 13–15 % of windows, and no episode in two cycles.
  - CPU for two cameras, from two runs that each switched audio on and off twice for 44 s each:
    - the two ffmpeg audio readers use 2.4–2.7 % of one core;
    - the daemon's own audio work is within the noise of the vision load (−0.6 % and +0.5 %);
    - the whole audio path is therefore about 2–3 % of one core, at the 3 % budget, and most of it is ffmpeg;
    - even with every window passing the gate, inference would add at most 1.6–3.4 %.
- Open:
  - The user's labelled sample: complete label spans on `/audio/label`, with one whole day held out. Then the exit criterion, measured with `/api/audio/evaluation`.
  - The tolerance (default per hour: max(1, 20 % of the manual count)) and `protectBarkFootage` (default off) are the user's decisions.
  - YAMNet does not hear the synthetic barks as dogs: every kind score on the fixtures is ≤ 0.013, and the marker bursts raise no episode. Real detection quality stays unmeasured until real barks are labelled. The planned fix for the 8 kHz camera audio is a head trained on the user's labels.
  - The attribution window: its 5 s default joins any bark within 5 s of a dog track. The integration scene uses 1 s, because its "dog absent" bout is only 2 s after the dog leaves.
  - A soak on the real cameras (audio CPU, PTZ motor noise, the talk-back voice) and on the Mac mini.

### Phase 4: Dog identity and activity (about 3–4 weeks)

- **Identity gallery:**
  - The UI shows track crops and the user labels them "Dog A", "Dog B" or "not our dog".
  - DINOv2-S embeddings are computed in Rust. Nearest-centroid with a minimum score and a minimum margin, otherwise "unknown". One majority vote per track.
  - Separate galleries for day and IR night.
- **Correction loop:** every per-track identity is correctable in the UI. Corrections are stored next to the model output, never overwriting it, and feed both gallery updates and rebuilt rollups.
- **Activity:**
  - Kinematics: speed in body lengths per second, bounding-box aspect ratio, and stationary time.
  - A posture head on DINOv2 features (lying, sitting, standing, other), trained offline on labelled crops and exported to ONNX.
  - Stored as `activity_segments` (dog, camera, pose, start, end, state).
- **Zone visits:** `zone_visits` per dog, with dwell time and transitions.
- **Interaction:** "playing" when both dogs are close and moving fast relative to each other.

**Exit:** dog identity at least 90% correct per track on a held-out week, measured with the labelling UI. Below that, add a coloured collar as a fallback cue.

**Phase 4 status (2026-12-04): identity and activity implemented and tested on a synthetic two-dog scene; the user's labels and the exit criterion open**
- Built:
  - `dd-vision` embed module: DINOv2-S through `ort` (CLS after the final LayerNorm, L2-normalised, 384 floats), letterboxed crops with a margin, day/IR lighting from the frame's colour (mean chroma), an optional posture head (a softmax over the embedding), and a colour-statistics fake embedder for tests. `tools/export-dinov2` exports the model reproducibly from a pinned Hugging Face revision (sha256 in `models/MODELS.md`, Rust parity within 1e-8).
  - `dd-daemon` embeds crops of confirmed dog tracks on its own thread, from frames it already decodes (main frames, sub frames when there is no main pass), so no extra camera session. It sends a burst of 5 at 2 s, then every 10 s while moving or 30 s at rest, at most 24 per track and 2 per second overall. It skips crops at the frame edge, under 64 px or overlapping another dog, writes the crop JPEG (directories 0700, files 0600) and sends `track.embedding` (protocol v4). Samples carry speed in body lengths per second.
  - Node: tables `dogs`, `track_embeddings`, `crop_labels`, `track_identities`, `identity_spans`, `activity_segments`, `zone_visits` and `interactions` (migration `0003_identity`).
    - Nearest-centroid matching per lighting, with a minimum score, a minimum margin and a majority vote per track; otherwise "unknown". A lighting is used only when every dog has 3 crops in it.
    - The gallery comes from crop labels and corrections, rebuilt after every change, and past tracks are re-identified.
    - Corrections are stored next to the matcher's answer and move the track's activity.
    - Activity segments, playing and zone visits with transitions.
    - Held-out spans are excluded in SQL from the gallery, the tuning sweep and the export.
    - The evaluation counts unknown as wrong.
  - Web: Dogs, crop labelling `/identity/label` (keyboard first), blind review and evaluation `/identity/review`, identity in the event drawer and list, an activity lane on the timeline, identity settings and the embedder in the health card.
  - `deploy/install.sh` installs `dinov2-s.onnx`, sha256 checked. It is optional: without it the embedder shows `no_model`. `docs/identity.md` is the user guide.
- Changed from the plan above: the posture head is a JSON softmax over the DINOv2 embedding (`tools/posture-head`, trained on the user's posture labels), not a separate ONNX model; no head ships until there are labels. Labelled crop JPEGs are kept forever, so a later model change can re-embed them.
- Measured (dev Mac, synthetic footage only; `apps/server/test/real/results-phase4.md`):
  - `identity.int.test.ts`, with the real `dd-daemon`, the fake embedder and the two-dogs scene:
    - crops arrive and every track stays unknown ("gallery incomplete") until crops are labelled;
    - one cycle of labelled crops identifies every track of the next cycle that has 2 or more crops, and the browser gets `track.identity`;
    - a correction moves the track's segments to the other dog and back;
    - zone visits record a transition (with a 2 s visit gap);
    - a held-out span is blind, refuses crop labels and every export touching it, and does not change the gallery;
    - IR crops never use the day gallery;
    - the camera keeps its 2 sessions.
  - DINOv2-S on the CPU: 26.5 ms p50 and 28–35 ms p95 per crop. Its CPU is within the noise of a one-minute sample, about 1 % of one core at this scene's 0.3 crops/s and at most about 6 % at the 2/s cap. It adds about 110 MB RSS. It separates the two synthetic dogs: leave-one-out 100 % of the crops in three runs, and 15/15 tracks of the next cycle.
  - The fake embedder (colour) cannot tell the dogs apart in greyscale: IR margins are 0.006–0.008, below `minMargin` 0.05, so IR tracks stay unknown unless the margin is lowered.
- Found on the way (not fixed in phase 4):
  - The tracker breaks fast play (±0.6 BL at 1.25 Hz) into fragments, including two simultaneous tracks of the same dog and one switch from dog A to dog B two body lengths away. Fragments rarely get a crop. So a held-out cycle scored accuracy 0.31–0.50 while every identified track was right.
  - **Playing is not detected** in the scene's play phase. The daemon's speed is an EWMA (1 s) of the velocity, which cancels back-and-forth motion, and samples about every 0.8 s alias the 1.25 Hz oscillation. `running` is never reached in the 0.4 s-leg ping-pong run for the same reason. The suite keeps playing as an expected failure.
  - The tracker does not confirm a dog running 3 BL/s at 5 fps (found by T3 in its unit tests); at the idle 5 fps a fast dog may pass without a track.
  - The default `visitGapMs` (30 s) merges a dog's visits across short absences, so a zone transition needs the dog away for 30 s.
  - Fixed: `dd-daemon` sent the fake embedder's sha256 as "fake", and Node's schema refused the whole hello. It now sends 64 zeros.
- Open:
  - The user's labels: crops by day and IR on `/identity/label`, then a held-out week reviewed blind. Then the exit criterion with `/api/identity/evaluation?heldOut=true`.
  - The user's decisions:
    - whether unknown counts as wrong (default yes, coverage shown beside it);
    - which tracks count (all dog tracks, or only those with enough crops; see the fragments above);
    - which week is held out;
    - crop retention (labelled crops kept forever, about 10 KB each);
    - the thresholds after tuning (minScore 0.5, minMargin 0.05, minShare 0.6), the speeds and the playing distance;
    - whether to train the posture head;
    - the coloured-collar fallback, which does not help in IR.
  - The real-dog soak (open since phase 2b), needed before any real-footage number, including DINOv2's day/IR separation of the two real dogs and the embed CPU on the Mac mini (CoreML `embed_ep: auto` unmeasured).
  - The tracker and activity gaps above: fast play fragments tracks, and playing and running are not detected in fast oscillating motion.

### Phase 5: Statistics and dashboards (about 2–3 weeks)

- **Rollups:** `rollup_minute`, updated as episodes and segments close; `rollup_day`, rebuilt nightly and for days touched by a correction; `heat_grid`, a 64×36 grid per camera preset, split day and night. Dashboards read rollups only.
- **Statistics:**
  - Per dog per day: active, resting and visible minutes, rest-to-active ratio, longest rest, first and last activity, distance proxy.
  - Zones: time, visits, dwell and transitions.
  - Barking: episodes and seconds per hour as a calendar heatmap, longest bout, kinds, and how much is attributed to each dog.
  - Heatmaps per camera pose, time both dogs are visible together, and dog–person co-occurrence.
  - Baselines over 7 and 28 days, with anomaly flags computed from the median and median absolute deviation, for example "barking 3× usual tonight".
  - Data quality shown beside each statistic: camera uptime, share of tracks identified, number of corrections.
- **Charts:** ECharts for heatmaps, calendars and polar charts; uPlot for long time series. Every data point links to the clip behind it.
- **Notifications:** the self-hosted ntfy server, reached over Tailscale, for anomalies, long barking bouts, cameras offline and unknown animals.
- **Retention of analytics data:** episodes, segments and rollups are kept forever. Raw 1 Hz samples are kept 30 days and health data 90 days, deleted in batches followed by incremental vacuum.

**Phase 5 status (2026-12-04): statistics, dashboards and alerts implemented and tested on synthetic data; real-dog numbers wait for the identity labels**
- Built:
  - Migration `0004_stats`: `rollup_minute`, `rollup_day`, `heat_grid` (64×36 deflated grid per camera, preset, day, day/night and dog) and `rollup_dirty`. Dog keys: 0 camera/household, -1 unknown, -2 hidden (held-out, uncorrected), -3 other animals, -4 person (heat only), > 0 a dog.
  - Server area `apps/server/src/stats`: idempotent builders (minutes, day, heat) recomputed from the source tables, never incremented. Corrections mark minutes and days dirty through the event bus. The jobs are a minute pass every 30 s (closed minutes, 2 min lag), today every 10 min, heat hourly, and the nightly run at 02:50. Days are local days in `stats.timezone` (default the host zone), DST aware. Per-source horizons keep stored values when retention already pruned the source.
  - Baselines at read time: median/MAD over the previous 7 and 28 valid days, with high/low flags (z ≥ 3.5, 2× the median, absolute floors). Data quality (uptime, analysed, listening, identified, grade) is returned beside every statistic.
  - Ten routes under `/api/stats` (overview, days, bark calendar, series, heat, heat snapshot, zones, baselines, status, rebuild).
  - Alerts on the existing notify outbox: long bark bout, unknown animal, unusual barking tonight/today, and the day summary. Each kind has a toggle, a per-hour cap and optional quiet hours. Notify gained a dedupe window and a rate limit.
  - Retention: big-table deletes are batched, with an incremental vacuum after the hourly prune. The prune is held back for days still waiting for a rebuild.
  - Web: a lazy `/stats` route with Overview, Activity, Barks and Places tabs (ECharts 6.1.0 tree-shaken, uPlot 1.6.32). Every point links to the events or the timeline. There is a Statistics card on the Health page with a rebuild button, and statistics fields in Settings. The CSP is unchanged and strict.
  - `docs/stats.md` is the user guide, including the defaults for the open decisions U1–U10.
- Measured (dev Mac, synthetic only; `apps/server/test/real/results-phase5.md`):
  - On a day far busier than real, one camera-day of minutes builds in 35 ms, the day rollup in 11 ms and the heatmaps in 45 ms, so about 125 ms per day for both cameras. Rebuilding 30 days takes 3.8 s.
  - `rollup_minute` takes about 340 KB a day (124 MB a year). Its camera rows alone, one per camera and minute even with no dog, take about 94 MB a year, more than the design's 40–80 MB estimate. `rollup_day` takes about 3 MB a year and `heat_grid` about 1 MB.
  - `stats.int.test.ts` runs the real `dd-daemon` on the two-dogs scene with bark audio:
    - the identified minute lands in `rollup_minute` about 2 minutes after it ended, equal to the union of each dog's segments;
    - the browser gets `stats.updated`;
    - a correction moves the minutes to the other dog within seconds and back;
    - the today job fills the overview;
    - a continuation chain of bark episodes sends exactly one long-bark alert to a fake ntfy.
  - The Stats chunk (774 kB, 261 kB gzip) is loaded only on `/stats`; the main chunk has no chart code.
  - Chrome showed no CSP violation on any tab, including the chart tooltips. Safari was not checked.
- Open:
  - **A time zone change between restarts is not detected.** Days built before the change keep the old zone's boundaries until "Rebuild statistics" is run. The guide says so, but nothing warns.
  - Fixed in the review: raising retention after a prune could rebuild pruned days from a few protected tracks. The prunes now record a per-source "pruned through" watermark (`stats.prunedThrough`), and horizons never start before it.
  - **The Events page reads `from`/`to` days in the browser zone.** Stats links name the right day in `stats.timezone`, but if the browser zone differs the Events page shows a shifted window.
  - **The together pairs are shown only for the last day of a range.** The Places tab's pairs table comes from the overview of the range's last day, not from the whole range.
  - **The heatmap shows all dogs when the filter is Unknown or Hidden.** `heat_grid` has no rows for keys -1 and -2, so the Places heatmap falls back to all dogs (dog key 0) and says so in a note.
  - **`rollup_minute` is larger than estimated** (above). U4 (keep it forever) stays the default; thinning, or not storing empty camera minutes, is a later option.
  - The user's decisions U1–U10: the defaults are listed in `docs/stats.md`.
  - Real numbers need the identity labels and the real-dog soak (open since phase 2b and phase 4). Until then most real time would land under Unknown.
  - Safari CSP check.

### Phase 6: Advanced (optional, as needed)

- **Pose keypoints:** RTMPose-m AP-10K ONNX added to the activity features.
- **Behaviour model:** a temporal head (GRU or a small transformer over DINOv2 embeddings across 2–4 s) for eating, digging and toileting, trained on the user's clips with VLM output as weak labels.
- **VLM captions:** Qwen3-VL 2B/4B or SmolVLM2 through llama.cpp or MLX, run on event clips only. Captions are annotations, never the source of truth.
- **Fine-tune RF-DETR** on the user's own footage, especially IR night frames, offline in Python.
- **Integrations:** a Home Assistant MQTT discovery bridge publishing dog presence, bark counts and camera health as entities.
- **Model exploration:** since the project is for personal use, models under non-commercial or custom licences (DINOv3, DEIMv2, RF-DETR XL/2XL) may be benchmarked against the permissive defaults.
- **Smarter retention:** keep active-object footage longest, like Frigate's retention modes.

### Phase 7: Extended camera controls (about 2–3 weeks)

Independent of the analytics phases. It needs only phase 1, so it can be scheduled straight after phase 1 or alongside phase 2.

Goal: control everything the Tapo app can control, from DoggoDash, locally.

**Why a separate API.** ONVIF on these cameras only covers streams, PTZ, presets and events, and its "is moving" status always reads UNKNOWN. Everything else goes through the Tapo **local control API**: JSON over HTTPS on port 443, batched with `multipleRequest`. pytapo (Python, MIT) and the Home Assistant Tapo integration document the method names. DoggoDash ports the needed subset to TypeScript; Python is not used at runtime.

**7A. Spike: authentication and capability discovery (read-only)**
- Log in with the Camera Account first. If firmware 1.4.x rejects it, try `admin` plus the cloud password, then the SPAKE2+ login newer firmware uses. Both of those need the TP-Link cloud password, so record which method works before choosing.
- Call `getBasicInfo` and the batched read-only getters (pytapo's `getMost` list) on both cameras. Save the scrubbed responses as fixtures. Never call a setter in the spike.
- Check whether "Third-Party Compatibility" in the Tapo app must be on.
- Outcome: the list of controls this model and firmware actually support.

**7B. `TapoControl` client in `apps/server`**
- TypeScript client: session login, token refresh, request signing and encryption as pytapo implements them, `multipleRequest` batching, typed method wrappers, and error codes mapped to readable messages.
- Credentials come only from the secrets file. Every request and response logged is redacted.
- A capability map per camera, filled from 7A, so the UI shows only controls the camera supports.
- Unit tests run against the 7A fixtures. Integration tests that touch a real camera are opt-in.

**7C. Controls, grouped as in the UI**

| Group | Controls |
|---|---|
| Privacy | Privacy mode on/off (lens covered, streams stop), privacy zones and lens mask |
| Lights and night | Night vision mode (auto, IR, full colour), spotlight on/off and intensity, LED indicator |
| Alarm | Manual siren start/stop, siren type, volume and duration, automatic alarm config and schedule |
| Detection (on-camera) | Motion detection on/off and sensitivity, person/pet/vehicle detection toggles, line crossing, intrusion, tamper |
| Movement | Auto-track on/off, patrol on/off and schedule, movement step angle, PTZ calibration, preset save and delete |
| Image | Flip, lens distortion correction, HDR/WDR, anti-flicker frequency |
| Audio | Microphone volume, mute and noise cancelling, speaker volume |
| Device | Reboot, time sync, automatic reboot schedule, firmware version, automatic firmware update off, SD card status and format, on-camera recording plan |

**7D. Safety rules**
- Destructive or loud actions need a confirmation step: siren, SD format, reboot and factory-level settings.
- Every control change is written to an `audit_log` table: who, when, which camera, old value, new value.
- Before changing a setting, read and store its current value so it can be restored.
- Settings that would break DoggoDash are protected and shown with a warning: turning on Tapo Care with the SD card, auto-track or patrol while analytics expect a fixed preset, and automatic firmware update.

**7E. Schedules and automations**
- Time-based schedules per camera, for example privacy mode while people are home, or night vision mode by time of day.
- Rule hooks from analytics events once phases 2–5 exist, for example "move to preset when a dog is detected at the gate" or "flash the spotlight on a long barking bout". Off by default.
- Analytics pause automatically while a control moves the camera, because ONVIF cannot report movement.

**7F. Talk-back improvements** (builds on phase 1G)
- Play stored audio clips through the camera speaker (for example a recall sound), in addition to push-to-talk.
- Respect the 2-stream limit from phase 0.3.

**Exit criteria**
- Every control supported by the 7A capability map works from the UI on both cameras and survives a camera reboot.
- Every change appears in the audit log and can be undone.
- No control call leaves the LAN, and no credential appears in any log.

---

## 5. Cross-cutting decisions

| Area | Decision | Why |
|---|---|---|
| Camera ingest | Plain RTSP with the Camera Account, only through go2rtc; `tapo://` backchannel for talk-back only | Session limit; the cloud credential is used only as a hash for talk-back |
| Recording | ffmpeg `-c copy` segments supervised by Node; format from phase 0.4 | No transcode cost; simple; full control |
| Live view | go2rtc WebRTC with MSE fallback, proxied through Node | Sub-second latency; go2rtc stays private |
| Node ↔ Rust | Separate daemon; HTTP + WebSocket; ts-rs types | Crash isolation; independent deploys |
| Inference | `ort` with the host's execution provider; exact version pin | Covers CoreML, OpenVINO and CUDA from one codebase |
| Detector | RF-DETR N/S (Apache-2.0); fallback RT-DETRv2 / D-FINE | Best licence-clean accuracy |
| Dog identity | DINOv2 embeddings, gallery, per-track vote, "unknown" | Works with few labels; correctable |
| Audio | YAMNet, then EfficientAT, plus a fine-tuned head; hysteresis episodes | Cheap; handles 8 kHz input with fine-tuning |
| Database | SQLite (WAL, single writer), better-sqlite3, Drizzle | User decision; simple to back up |
| Host | Mac mini, all services native under launchd | User decision; CoreML acceleration |
| Remote access / alerts | Tailscale; self-hosted ntfy | User decision; nothing exposed to the internet |
| Extended camera controls | Tapo local control API (HTTPS 443) ported to TypeScript, capability map per camera, audit log | ONVIF covers only PTZ, presets and events on these cameras |
| Backend / frontend | Fastify + TS / React + Vite + TanStack Query | Mature; good typing |
| Python | Offline only, under `tools/` | Model export, training and parity fixtures |
| Licences | Personal use. Permissive models are the defaults; non-commercial and custom-licence models may be evaluated. AGPL Ultralytics is still avoided. `MODELS.md` records every model's licence | Keeps the option of switching back to permissive-only if the project is ever shared |

---

## 6. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Tapo limit of 2 video streams per camera | Streams refused; talk-back or app viewing kicks a stream | go2rtc is the only client and opens at most 2; talk-back session only while talking; measured in phase 0.3 |
| Tapo control API changes with firmware (new login methods) | Phase 7 controls stop working | Capability map, fixtures per firmware, firmware pinned, controls degrade to read-only |
| Remote siren or privacy toggles misused | Noise, neighbours, blind cameras | Confirmations, audit log, admin-only, protected settings |
| Firmware update breaks RTSP, ONVIF or the codec | Recording stops | Pin firmware, no auto-update, health alerts, stream fixtures, degraded substream mode |
| G.711 audio doesn't fit fMP4 | Silent or broken recordings | Phase 0.4 spike; AAC transcode or MPEG-TS |
| 8 kHz audio lowers classifier accuracy | Missed or false barks | Fine-tune on band-limited own data; per-camera thresholds |
| CoreML runs RF-DETR partly on CPU | Slow inference on a Mac | Phase 0.7 benchmark; fallback detector; CPU is still enough at 10 inferences per second for small models |
| `ort` / `usls` release-candidate churn | Build breaks | Exact version pins; thin own wrapper around ort |
| PTZ movement invalidates zones and heatmaps | Wrong statistics | Presets, pose log, skip frames while moving, zones per preset |
| Two dogs look alike, or IR at night | Wrong per-dog statistics | Per-track vote, "unknown" state, separate IR gallery, correction UI, collar fallback |
| Neighbours' dogs, TV, wind | False barks | Vision fusion, "not our dog" label, thresholds, review UI |
| Disk fills | Recording stops | Free-space guard, event-aware retention, usage dashboard |
| Continuous household audio (kept by user decision) | Privacy | 14-day retention; recordings reachable only by the authenticated admin over LAN or Tailscale |
| TP-Link cloud password hash stored for talk-back | Credential exposure | Hash only, 0600 secrets file, never logged; disabled with one setting |
| Unauthenticated go2rtc and daemon ports | LAN exposure | Bind to 127.0.0.1; one authenticated app; VPN-only remote access |
| macOS host running headless 24/7 | Downtime after OS updates | launchd KeepAlive, auto-login, disable auto-update restarts; or a Linux host |

---

## 7. Decisions (made by the user on 2026-11-27)

| Decision | Choice | Effect on the plan |
|---|---|---|
| Relational storage | SQLite | Node is the only writer; better-sqlite3 + Drizzle |
| 24/7 host | Mac mini (Apple Silicon) | Everything runs natively under launchd; CoreML benchmark in phase 0.7; server hardening in 0.5b |
| Audio | Keep audio in all recordings | Phase 0.4 container spike is critical; AAC transcode of audio expected |
| Retention | 14 days continuous, dog events longer (90 days) | About 0.6–1.2 TB disk; free-space guard always applies |
| Remote access | Tailscale | No port forwarding; app bound to LAN and Tailscale |
| Licensing | Personal use; any licence may be evaluated | Permissive defaults stay; non-commercial models allowed for benchmarking; AGPL still avoided |
| Talk-back | Yes, plan for it | Phase 1G; cloud password hash in the secrets file; phase 0.3 tests the extra session |
| Extended camera controls | Add a phase | Phase 7, schedulable right after phase 1 |
| Tapo Care | Turned off on both cameras | Removes the storage-rule conflict with RTSP |
| Home Assistant | Later, optional | Phase 6 MQTT bridge |
| Alerts | Self-hosted ntfy | ntfy runs on the Mac mini, reached over Tailscale |

**Still open:** the login method for the Tapo control API, settled by spike 7A.

**Detector settled by phase 0.7:** RF-DETR Nano on the CoreML execution provider (MLProgram format, all compute units), with plain CPU as the fallback. On the M4 Pro it takes about 16 ms per frame and about 18% CPU at 2 cameras × 5 fps, against 34 ms and 163% CPU on CPU alone. Nano's 384 px input matches the 640×360 substream. Notes for phase 2: CoreML sessions take 20–34 s to start and peak near 2 GB, so cache compiled models; set ort's device policy to prefer CPU unless CoreML is requested explicitly, because ort's macOS default picks a CoreML format that fails on RF-DETR (`spikes/inference-bench/results.md`).

**Settled by phase 0 so far:** recordings use fragmented MP4 with video copied and audio transcoded to AAC (`spikes/recording-container/results.md`). Both cameras deliver H.264 Main at 2880×1620 and 640×360 with G.711 A-law 8 kHz audio, and main video averages about 1.4–1.6 Mbit/s in daytime (`spikes/camera-probe/results.md`).

**Confirmed by the user's phase 0 tests:**
- The stream limit is 2 per camera: main + sub work, and a third session is refused. go2rtc holding main + sub uses both slots.
- ONVIF ContinuousMove, Stop and GotoPreset work, and the position updates, but the moving state always reads UNKNOWN. Phase 1F tracks movement itself by polling position until it stops changing.
- ONVIF event subscription fails on this firmware. On-camera events are left to phase 7 (Tapo control API).
- Browser playback with sound works for fMP4 + AAC, which is the recording format.
- Patrol, auto-tracking and automatic firmware updates are off, and the camera IPs are reserved.

---

## 8. Sources

**Cameras**
- TP-Link ONVIF/RTSP FAQ: https://www.tp-link.com/en/support/faq/4465/
- TP-Link FAQ on simultaneous streams and the storage rule: https://www.tp-link.com/cz/support/faq/2742/
- pytapo (local control API reference): https://github.com/JurajNyiri/pytapo
- Home Assistant Tapo integration (control list, auth notes): https://github.com/JurajNyiri/HomeAssistant-Tapo-Control
- C530WS product page: https://www.tp-link.com/en/home-networking/cloud-camera/tapo-c530ws/
- C530WS downloads: https://www.tp-link.com/en/support/download/tapo-c530ws/
- go2rtc Tapo source: https://github.com/AlexxIT/go2rtc/tree/master/internal/tapo
- TP-Link community firmware and RTSP threads: topics 744616, 843644, 804690, 865578, 759928, 648604 on community.tp-link.com
- `onvif` npm package: https://github.com/agsh/onvif

**Recording and streaming**
- go2rtc: https://github.com/AlexxIT/go2rtc (MIT, v1.10.0)
- MediaMTX: https://github.com/bluenviron/mediamtx (MIT)
- Frigate: https://github.com/blakeblackshear/frigate and https://docs.frigate.video
- Moonfire NVR: https://github.com/scottlamb/moonfire-nvr
- fluent-ffmpeg (archived): https://github.com/fluent-ffmpeg/node-fluent-ffmpeg

**Vision**
- RF-DETR: https://github.com/roboflow/rf-detr (1.12.1)
- DINOv2: https://github.com/facebookresearch/dinov2
- DINOv3 licence: https://github.com/facebookresearch/dinov3
- usls: https://github.com/jamjamjon/usls
- ort: https://github.com/pykeio/ort and https://ort.pyke.io/perf/execution-providers
- RTMPose / MMPose: https://github.com/open-mmlab/mmpose/tree/main/projects/rtmpose
- rtmlib: https://github.com/Tau-J/rtmlib
- ByteTrack: https://github.com/ifzhang/ByteTrack
- MegaDetector MDv1000: https://github.com/agentmorris/MegaDetector
- Ultralytics licence: https://www.ultralytics.com/license
- Qwen3-VL: https://github.com/QwenLM/Qwen3-VL
- SmolVLM2: https://huggingface.co/HuggingFaceTB/SmolVLM2-2.2B-Instruct
- llama.cpp multimodal: https://github.com/ggml-org/llama.cpp/blob/master/docs/multimodal.md

**Audio**
- YAMNet class map: https://github.com/tensorflow/models/tree/master/research/audioset/yamnet
- EfficientAT: https://github.com/fschmid56/EfficientAT
- PANNs: https://arxiv.org/abs/1912.10211
- mel_spec crate: https://docs.rs/mel_spec

**Rust and runtime**
- retina: https://github.com/scottlamb/retina
- ffmpeg-sidecar: https://github.com/nathanbabcock/ffmpeg-sidecar
- Frigate hardware benchmarks: https://docs.frigate.video/frigate/hardware/
- Frigate Apple Silicon detector: https://github.com/frigate-nvr/apple-silicon-detector

**Prior art and stack**
- OpenPetCam: https://github.com/crimeacs/OpenPetCam
- pet-report: https://github.com/bolt12/pet-report
- gd-25/ubuntu: https://github.com/gd-25/ubuntu
- cat-id: https://github.com/JackNorthman/cat-id
- better-sqlite3: https://github.com/WiseLibs/better-sqlite3
- node:sqlite: https://nodejs.org/api/sqlite.html
- Drizzle with SQLite: https://orm.drizzle.team/docs/get-started-sqlite
- Litestream: https://github.com/benbjohnson/litestream
