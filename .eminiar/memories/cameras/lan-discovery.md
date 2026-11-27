---
name: cameras/lan-discovery
kind: fact
tags: [cameras, network]
related: []
created: 2026-11-27T12:52:00.264Z
updated: 2026-11-27T13:34:38.618Z
---

Camera discovery on the home LAN (2026-11-27, nmap). Real hosts, MACs, router layout and the Camera Account username are NOT recorded here (public repo, see privacy/public-repo-no-network-details); they live only in the gitignored config/cameras.local.yaml (chmod 600) and the router's client list. Placeholders: garden-1 "Garden 1" = <garden-1-host>, garden-2 "Garden 2" = <garden-2-host>, router = <router> (a TP-Link Deco mesh), account = <camera-account>. Before the Tapo app "Camera Account" (Advanced Settings) existed, both cameras exposed only the Tapo HTTPS control port 443 (self-signed TP-Link cert) plus one other vendor port; RTSP 554 and ONVIF 2020 were closed. After the user created the Camera Account, RTSP 554 and ONVIF 2020 opened on both. ffprobe verified (both identical): stream1 H.264 Main 2880x1620 @25 fps; stream2 H.264 Main 640x360 @25 fps; audio on both streams pcm_alaw (G.711 A-law) 8000 Hz mono. Reserve the camera IPs on the router (DHCP reservation) if not done yet.
