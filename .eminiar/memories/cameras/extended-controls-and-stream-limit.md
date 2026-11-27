---
name: cameras/extended-controls-and-stream-limit
kind: decision
tags: [cameras, controls, phase7, limits]
related: []
created: 2026-11-27T13:20:21.190Z
updated: 2026-11-27T13:20:21.190Z
---

Added by the user's request (real date 2026-12-03): Phase 7 "Extended camera controls" in docs/implementation_plan.md, schedulable right after phase 1. ONVIF on the C530WS covers only streams/PTZ/presets/events (PTZ MoveStatus always UNKNOWN), so other controls (privacy mode, LED, night vision, spotlight, siren, on-camera detection, auto-track, patrol, image, audio, reboot, time sync, SD, firmware) use the Tapo local control API (JSON over HTTPS 443, multipleRequest), ported to TypeScript from pytapo's method list; Python not at runtime. Login: try the Camera Account first; newer firmware may need admin + TP-Link cloud password or SPAKE2+ (spike 7A decides). Safety: confirmations for siren/format/reboot, audit_log of every change, protected settings. Also verified: TP-Link FAQ 2742 says each camera supports at most 2 simultaneous video streams (app or RTSP), so go2rtc main+sub uses both slots; talk-back and Tapo app viewing may displace one. Tapo Care is now OFF on both cameras.
