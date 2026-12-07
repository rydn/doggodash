---
name: web/mobile-ui-overhaul-design
kind: decision
status: proposed
tags: [web, ui, mobile, design]
related: [file:docs/ui-design.md, file:apps/web/src/api/events.ts, file:apps/web/src/router.tsx, file:apps/web/src/components/Shell.tsx, file:apps/web/src/styles/global.css, file:apps/web/src/pages/timeline/PlaybackPlayer.tsx, file:apps/web/src/components/live/LivePlayer.tsx]
created: 2026-12-07T15:28:31.154Z
updated: 2026-12-07T15:28:31.154Z
---

Mobile-first UI overhaul design (swarm run 20261207-c82778 task #184, 2026-12-07), full text docs/ui-design.md. Key decisions: (1) live event feed uses the existing SSE /api/events + React Query invalidation (feed queries live under analytics.trackList / audio.episodeList / system.notifications keys); no new transport; api/events.ts only gains an sseStatus store for a 60 s polling fallback. (2) No server/contract changes; optional later APIs: tracks?corrected=false, bark episode attribution PUT, queue counts. (3) Dog tagging is a per-TRACK queue (/dogs/tag) using PUT /api/identity/tracks/:id/correction (corrections feed the gallery); crop labeller stays as the detailed tool. (4) Bark review queue /barks/review labels episodes via POST /api/audio/labels; Barks hub /barks uses inline-SVG MiniBars (no ECharts in the main bundle). (5) Routes: / = HomePage dashboard, LivePage moved to /live. (6) Phones: bottom tabs Home/Live/Events/Dogs/Barks + More sheet; desktop left rail. Breakpoints 640/1024/1440. (7) Primitives in components/ui; CSP style-src 'self' means CSS modules, React style props only (CSSOM), no inline <style>/style attributes. (8) Live tiles: one unmuted tile app-wide (audio-focus store), only on-screen tiles stream; PlaybackPlayer gains optional muted/volume/controls and retries muted when unmuted autoplay is refused.
