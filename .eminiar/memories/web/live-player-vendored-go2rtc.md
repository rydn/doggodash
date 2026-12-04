---
name: web/live-player-vendored-go2rtc
kind: decision
tags: []
related: [file:apps/web/src/vendor/go2rtc/README.md, file:apps/web/src/components/live/dd-live.ts]
created: 2026-12-03T22:07:47.444Z
updated: 2026-12-03T22:07:47.444Z
---

Web live view (phase 1, 2026-12-03): apps/web vendors go2rtc v1.10.0 www/video-rtc.js and video-stream.js (MIT, LICENSE and README with upstream sha256s in apps/web/src/vendor/go2rtc). The only change is that pcConfig.iceServers is set to [] because upstream lists public STUN at Cloudflare and Google. The app's <dd-live> element (src/components/live/dd-live.ts) subclasses VideoRTC directly, not video-stream.js, and sets iceServers [] again, so a re-vendor cannot quietly bring STUN back. It handles visibility with a listener it can remove, emits "dd-status" events (loading, playing via webrtc or mse, talking, error), and has destroy() for immediate teardown. It only connects through the server WS proxy (apiRoutes.live.ws / talkWs), never to go2rtc directly. Other web conventions: tsconfig is NodeNext, so relative imports use .js; CSS module classes are accessed as styles["x"]; on macOS, file names must not differ only by case (joystick.ts next to Joystick.tsx broke tsc).
