---
name: web/ui-primitives
kind: decision
tags: []
related: [file:apps/web/src/components/ui/index.ts, file:apps/web/src/styles/global.css, file:apps/web/index.html, file:apps/web/public/manifest.webmanifest]
created: 2026-12-07T15:37:32.474Z
updated: 2026-12-07T15:37:32.474Z
---

apps/web design-system primitives (swarm run 20261207-c82778 task #185 T1, 2026-12-07): components/ui/ (index.ts barrel, one ui.module.css) holds Icon (hand-written 24px SVGs, IconName union), Button/IconButton (+cx helper), Card/CardHeader, Chip/FilterChips (role=group aria-pressed), SegmentedControl (button role=radio, roving focus), Sheet (native <dialog data-ui-sheet>, showModal when available else `open` property; renders null when closed), EmptyState, Skeleton (aria-hidden, data-skeleton), MiniBars (inline SVG, colour via style.color + fill=currentColor, visually-hidden table), time.ts (pure relativeTime/formatClock/formatAbsolute/toMs, hand-built English labels, local time) + useNow/RelativeTime (shared ticking store per interval via useSyncExternalStore, paused while hidden), Toast (module-level store, useToast works without provider, ToastHost mounted once, max 3). Full API on blackboard key "ui-api" of that run. Tokens in styles/global.css; global button min-height is var(--tap) (44px). PWA metadata: index.html + public/manifest.webmanifest, icon.svg, apple-touch-icon.png (no service worker). Biome: test harness components must be module-level (noComponentHookFactories).
