---
name: ptz/movement-detection-and-deadman
kind: decision
tags: [ptz, onvif, phase1]
related: [file:apps/server/src/ptz/camera.ts, file:apps/server/src/ptz/onvif-adapter.ts, file:apps/server/src/ptz/index.ts]
created: 2026-12-03T22:24:27.083Z
updated: 2026-12-03T22:24:27.083Z
---

PTZ implementation (apps/server/src/ptz, phase 1 T11, 2026-12-04). Because ONVIF MoveStatus is always UNKNOWN on the Tapo C530WS, CameraPtz detects movement by polling GetStatus position every 250 ms after a command: a move ends after 3 consecutive polls changing < 0.002 on every axis, but only once the head has visibly moved or 2 s (startGraceMs) have passed since the command (a goto may start late; a goto to the current spot still ends), or 30 s after the last command. A held joystick (repeated POST move) never settles on its own; the deadman sends Stop 1200 ms after the last repeat. Only a changed velocity vector sends a new ContinuousMove (repeats only re-arm the deadman), and no ONVIF Timeout is sent with ContinuousMove because the real firmware was only tested without it. Stop bypasses the command queue and invalidates queued moves (generation counter); a move that was in flight when Stop arrived is followed by a second Stop. Presets: the camera is the source of truth; camera_presets is re-synced on connect, before and after SetPreset, and after RemovePreset (missing tokens are soft-deleted). OnvifPtzAdapter resets its connection on transport errors but keeps it on SOAP faults (OnvifSoapFaultError).
