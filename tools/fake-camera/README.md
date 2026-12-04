# @doggodash/fake-camera

Two synthetic cameras (`fake-1`, `fake-2`) on 127.0.0.1 for development and tests, shaped like
the Tapo C530WS. They never touch a real camera. `config/cameras.dev.yaml` points at them.

```sh
deploy/install-go2rtc.sh --dest .dev-data/bin/go2rtc   # once
pnpm fake-camera            # or: pnpm fake-camera --light   (1280x720 main streams)
pnpm dev                    # fake cameras + server + web (scripts/dev.mjs)
```

| What | Where |
| --- | --- |
| RTSP (user `dev`, password `dev`, Digest or Basic) | `rtsp://dev:dev@127.0.0.1:18554/fake-1-main`, `fake-1-sub`, `fake-2-main`, `fake-2-sub` |
| ONVIF (any WS-Security header accepted) | `127.0.0.1:12020` (fake-1), `127.0.0.1:12021` (fake-2) |
| go2rtc API (consumers per stream) | `http://127.0.0.1:11984/api/streams?src=fake-1-main` |
| Control API (faults, status) | `http://127.0.0.1:11985` |

Streams: H.264 Main, 20 fps, keyframe every 2.5 s, G.711 A-law 8 kHz mono; main 2880x1620,
sub 640x360. A burned-in UTC clock (`HH:MM:SS.t`) in the top-left corner shows wall-clock time
for timeline checks. A stream's ffmpeg runs only while someone consumes it (go2rtc `exec:`).

## Dog-walk scene

```sh
pnpm fake-camera --scene dog-walk   # fake-1 shows a dog walking on a lawn; fake-2 is unchanged
```

`fake-1` (both streams) swaps the test pattern for a plain lawn and overlays a dog photo, about a
third of the frame high (at a quarter RF-DETR N scored it below the 0.7 confirm threshold). The
cycle is 44 s, aligned to wall-clock time (Unix seconds mod 44), so main and sub agree and tests
can tell the phase from the clock (`dogWalkPhase(Date.now())`, `src/scenes.ts`):

| Seconds | Dog |
| --- | --- |
| 0-8 | walks in from the left to the middle |
| 8-21 | rests in the middle (a track becomes stationary after 10 s) |
| 21-26 | hidden in place: a 5 s detector dropout a stationary track must survive |
| 26-30 | rests again |
| 30-34 | walks out to the right |
| 34-44 | absent (the track ends) |

The photo is not committed. It is fetched once into `.dev-data/fixtures/dog.jpg` (gitignored) and
checked against a pinned sha256 (`src/fixtures.ts`); offline or on a mismatch the scene tests skip
and `--scene dog-walk` exits with the reason.
Photo: [Golden Retriever Dukedestiny01 drvd.jpg](https://commons.wikimedia.org/wiki/File:Golden_Retriever_Dukedestiny01_drvd.jpg),
Wikimedia Commons, derivative of "Dukedestiny01.jpg" by Janneke Vreugdenhil. Licence: **public
domain** (re-checked on the Commons file page on 2026-12-04: LicenseShortName "Public domain",
Copyrighted False). It is the photo phase 0's inference bench used (RF-DETR N: dog, 0.97).

`apps/server/test/integration/analytics.int.test.ts` (`RUN_INT=1`) runs the server with the real
dd-daemon and model against this scene with `--max-sessions 2`.

## How it is built

A second go2rtc (the pinned binary, loopback, no WebRTC) runs the `exec:` ffmpeg sources on
127.0.0.1:18555. In front of it a small RTSP proxy on :18554 adds what go2rtc cannot fake: auth
(go2rtc never challenges loopback clients), an optional session limit (`--max-sessions 2`, the
camera's limit; off by default) and the faults below. Generated files go to
`.dev-data/fake-camera/`.

## Faults

```sh
curl -X POST 127.0.0.1:11985/faults -d '{"camera":"fake-1","kind":"drop","seconds":20}'
curl 127.0.0.1:11985/faults            # active faults
curl -X DELETE 127.0.0.1:11985/faults  # end all now (?camera=fake-1&kind=drop to narrow)
curl 127.0.0.1:11985/status            # sessions, go2rtc consumers, faults, PTZ position
curl -X POST 127.0.0.1:11985/ptz/fake-1/move -d '{"x":0.5,"y":0,"seconds":2}'  # "Tapo app" move
```

- `drop`: the camera falls off the network. Open RTSP sessions are cut, new connections are
  closed without a reply, ONVIF requests get their socket closed.
- `refuse`: new RTSP sessions get `503`; open sessions keep playing.
- `freeze`: sessions stay open and keep-alives are answered, but no media flows (a recorder's
  file stops growing).

## ONVIF quirks copied from the real cameras

`GetStatus` always reports `MoveStatus` `UNKNOWN` (poll the position), there is no zoom axis,
the device clock is 6 days off (do not use the library's `timeShift`), PullPoint event
subscriptions hang up. Pan speed is 0.2 generic units/s at velocity 1; `GotoPreset` takes 2 s.
Presets start as `Viewpoint 1..3` (tokens `1`..`3`).

## In tests

```ts
import { fakeCameras, PtzSimulator, startOnvifServer } from "@doggodash/fake-camera";
const ptz = new PtzSimulator({ now: () => clock });               // fake clock
const onvif = await startOnvifServer({ camera: fakeCameras()[0]!, rtspPort: 18554, ptz, port: 0 });
// ... onvif 1.1.1 against 127.0.0.1:onvif.port, then: await onvif.close();
```

`startFakeCamera({ ports, runDir, dogWalk: { image } })` starts everything (go2rtc and ffmpeg needed); pass other
ports to run beside a `pnpm fake-camera`. `pnpm --filter @doggodash/fake-camera test` runs the
unit tests; `RUN_INT=1` adds the end-to-end test with go2rtc and ffmpeg.
