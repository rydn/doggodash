---
name: live/webrtc-all-interfaces
kind: decision
tags: [live, webrtc, security, go2rtc]
related: []
created: 2026-12-03T21:44:33.471Z
updated: 2026-12-03T21:44:33.471Z
---

User decision (2026-12-03): live view uses go2rtc WebRTC with the media listener bound on all interfaces at :8555 (TCP+UDP), chosen over LAN+Tailscale-only binding and over MSE-only. go2rtc API (1984) and RTSP restream (8554) remain loopback-only; WebRTC sessions are set up only through the authenticated Node WebSocket proxy; no public STUN (ice_servers: []). MSE is the player's fallback. The bind address stays configurable in server config.
