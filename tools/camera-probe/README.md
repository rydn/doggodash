# @doggodash/camera-probe

Phase 0 camera measurements (implementation plan 0.2, 0.3, 0.5 and 0.6), driven by
`config/cameras.local.yaml`, which `@doggodash/shared` loads and validates. Run it from the repo root:

```sh
pnpm --filter @doggodash/camera-probe probe -- <command> [options]
# or
pnpm exec tsx tools/camera-probe/src/cli.ts <command> [options]
```

Prerequisites: `ffmpeg`/`ffprobe` on PATH (Homebrew), the camera config (copy
`config/cameras.example.yaml`, then `chmod 600`), and the Tapo "Camera Account" enabled on each camera.

| Command | What it does | Output | Runtime |
| --- | --- | --- | --- |
| `probe` | ffprobe of stream1 and stream2 over TCP: codec, profile, resolution, fps, pixel format, audio codec, sample rate and channels. It then reads packets for `--duration` s (default 600; main and sub concurrently) and reports the average, peak and minimum kbps per 10 s window, the packet rate, the GOP length and GiB/day. | `spikes/camera-probe/fixtures/<id>.json` | ~duration per camera |
| `bitrate` | Only the packet/bitrate measurement. | `tools/camera-probe/out/` | duration per camera |
| `sessions --camera <id>` | Opens 1..`--max` concurrent RTSP readers (`--mix main,sub`), holds each step for `--hold` s and stops at the first refused or stalled session. Run it with the Tapo app closed (`--label app-closed`), then with live view open in the app (`--label app-open`). | `out/` | ~30 s per step |
| `onvif` | GetDeviceInformation, GetServices, GetProfiles, GetStreamUri, GetPresets, PTZ GetStatus, GetEventProperties (advertised topics), camera clock, and a PullPoint subscription for `--events` s (default 60). `--move` (alias `--allow-move`) also does a 1 s ContinuousMove, then Stop, then GotoPreset to the first preset. It moves the camera, so it is never on by default. | `spikes/camera-probe/fixtures/<id>.onvif.json` | ~events s per camera |
| `offline-check` | For the 0.6 WAN-block test: RTSP `OPTIONS` (unauthenticated), ONVIF `GetSystemDateAndTime` (unauthenticated) and the camera clock against the host. `--repeat N --interval S`, `--max-drift` (default 5 s). Exits 1 on any failure. | `out/` | seconds |

Common flags: `--camera <id>` (repeatable; default all), `--input <rtsp-url|file>` (probe, bitrate and
sessions without the config, e.g. against a local file), `--config <path>` (or `$DOGGODASH_CAMERAS`),
`--dry-run` (prints the ffmpeg/ffprobe command lines with credentials redacted), and `--help`.

Secrets: every log line and child-process stderr goes through `redact()`. Fixtures are also
scrubbed of camera hosts (replaced with `camera-host`), serial numbers and hardware ids. URLs that
carry credentials are only built in memory with `rtspUrl()`.

Tests: `pnpm --filter @doggodash/camera-probe test` (unit tests: no cameras, ffmpeg or network);
`RUN_INT=1` adds an ffmpeg integration test that runs against a synthetic file.
