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

### Small dog

```sh
pnpm fake-camera --light --scene dog-walk-small                    # 12% of the frame height
pnpm fake-camera --light --scene dog-walk-small --dog-height 0.1   # any size, either scene
```

`dog-walk-small` runs the same timeline with the dog at 12% of the frame height, walking along
the middle of the frame and resting at the frame centre: the cross where dd-daemon's 2x2
main-stream tiles overlap, so every tile sees a cut piece of the dog and the tile merge has to join
them. RF-DETR N scores a dog this small 0 on the 640x360 sub stream (its size cliff is 16-20% of
the frame height; `apps/server/test/real/results-phase2b.md`), so only the main-stream tile and
crop pass finds it. `--dog-height F` (or `dogWalk.heightFraction`) sets the dog's height as a
fraction of the frame height, `0 < F <= 1`, for either scene.

## Two-dogs scene

```sh
pnpm fake-camera --light --scene two-dogs                 # fake-1: two dogs on the lawn
pnpm fake-camera --light --scene two-dogs --ir-after 120  # greyscale (IR mode) after 120 s
```

For identity and activity tests (phase 4): the same public-domain photo twice, dog A as it is and
dog B mirrored and recoloured (`hflip,hue=h=180:s=0.7`, a blue-grey dog), each about 30% of the
frame height (0.305, see `src/two-dogs.ts` for why). The cycle is 60 s of Unix time, so a test
knows where each dog is without labels: `twoDogsAt(Date.now())`, `dogX("A", secondsIn)`,
`dogAtX(unixMs, x)`, `dogSpeed`, `boxOverlap` (`src/two-dogs.ts`). Positions are the dog's centre as
a fraction of the frame width; BL is a dog's box width (about 0.217 W).

| Seconds | A | B |
| --- | --- | --- |
| 0-4 | walks in from the left (0.44 BL/s) | walks in from the right |
| 4-10 | stands, 1.25 BL left of B | stands |
| 10-22 | plays: +-0.6 BL at 1.25 Hz, opposite phase to B (relative speed up to 9 BL/s, boxes never touch) | the same, mirrored |
| 22-40 | rests centre-left (0.26 W) | walks right at 0.35 BL/s, leaves at ~27 s, back in from the right at 34 s |
| 40-46 | runs back and forth in the left third (2.6 BL/s) | runs back and forth in the right third |
| 46-46.5 | runs out left | runs out right |
| 46.5-60 | absent | absent |

`--ir-after S` (or `twoDogs: { image, irAfterS }`) turns the whole picture greyscale S seconds after
the cameras are built (`hue=s=0`), like a camera's IR mode. `apps/server/test/real/two-dogs-check.py`
checks offline, on synthetic frames only, that RF-DETR N finds both dogs in colour and in greyscale
at poses along this timeline.

The photo is not committed. It is fetched once into `.dev-data/fixtures/dog.jpg` (gitignored) and
checked against a pinned sha256 (`src/fixtures.ts`); offline or on a mismatch the scene tests skip
and `--scene` exits with the reason.
Photo: [Golden Retriever Dukedestiny01 drvd.jpg](https://commons.wikimedia.org/wiki/File:Golden_Retriever_Dukedestiny01_drvd.jpg),
Wikimedia Commons, derivative of "Dukedestiny01.jpg" by Janneke Vreugdenhil. Licence: **public
domain** (re-checked on the Commons file page on 2026-12-04: LicenseShortName "Public domain",
Copyrighted False). It is the photo phase 0's inference bench used (RF-DETR N: dog, 0.97).

`apps/server/test/integration/analytics.int.test.ts` and `analytics-small.int.test.ts`
(`RUN_INT=1`) run the server with the real dd-daemon and model against the two scenes with
`--max-sessions 2`.

## Bark scene

```sh
pnpm fake-camera --light --scene dog-walk --audio barks   # --audio works with or without a scene
```

`--audio barks` (`src/audio-scenes.ts`) replaces both cameras' sine with synthetic marker bursts
(1 kHz + 2 kHz, 150 ms, 8 ms ramps: the daemon's tone tagger signal) over -60 dBFS noise. The
schedule is wall-clock aligned and shares the dog-walk cycle (44 s, Unix seconds mod 44), so it
lines up with the dog phases (`BARK_SCENE`, `expectedBarkEpisodes()`):

| Seconds | Audio | Dog |
| --- | --- | --- |
| 12.0-15.15 | bout A: 6 bursts, 0.6 s apart | resting in view |
| 38.0-39.35 | bout B: 3 bursts, 0.6 s apart | absent (gone since 34 s) |
| otherwise | noise only | |

With a gate hold of 3 s a correct pipeline reports two episodes per cycle: A with 6 barks
(attributed to the dog track), B with 3 (unattributed). The gate is a per-frame `volume`
expression on a pts shifted to Unix time, like the video's RTCSTART shift. No recordings
anywhere: the audio is generated.

## How it is built

A second go2rtc (the pinned binary, loopback, no WebRTC) runs the `exec:` ffmpeg sources on
127.0.0.1:18555. In front of it a small RTSP proxy on :18554 adds what go2rtc cannot fake: auth
(go2rtc never challenges loopback clients), an optional session limit (`--max-sessions 2`, the
camera's limit; off by default) and the faults below. Generated files go to
`.dev-data/fake-camera/`.

## Faults

```sh
curl -X POST 127.0.0.1:11985/faults -d '{"camera":"fake-1","kind":"drop","seconds":20}'
curl -X POST 127.0.0.1:11985/faults -d '{"camera":"fake-1","kind":"drop","seconds":60,"stream":"main"}'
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

With `"stream": "main"` (or `"sub"`) a fault hits only that stream's RTSP sessions and ONVIF stays
up: a main stream that fails while the sub keeps working, which sends the recorder into its
degraded mode (recording the sub stream). Without `stream` it hits the whole camera.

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

`startFakeCamera({ ports, runDir, dogWalk: { image, scene?, heightFraction? } })` (or `twoDogs: { image, cameras?, irAfterS? }`) starts everything (go2rtc and ffmpeg needed); pass other
ports to run beside a `pnpm fake-camera`. `pnpm --filter @doggodash/fake-camera test` runs the
unit tests; `RUN_INT=1` adds the end-to-end test with go2rtc and ffmpeg.
