---
name: web/admin-pages-mobile
kind: decision
tags: []
related: [file:apps/web/src/pages/storage/Storage.module.css, file:apps/web/src/pages/settings/index.tsx, file:apps/web/src/pages/stats/Places.tsx, file:apps/web/src/pages/stats/index.tsx]
created: 2026-12-07T15:59:00.374Z
updated: 2026-12-07T15:59:00.374Z
---

Mobile pass of stats/storage/health/settings/auth (swarm run 20261207-c82778 task #193 T9, 2026-12-07, apps/web). Tables stay real <table>s (tests and AT rely on rows/columnheaders) and become cards under 640px with CSS only: cells carry data-label (shown via td::before content: attr(data-label)), first cell class rowTitle, full-width cells class full; rules live in pages/storage/Storage.module.css (shared by health and settings) and stats/BarksPlaces.module.css. Stats tabs are a SegmentedControl radiogroup "Statistics view" (no ARIA tablist). Places range fields: phone "Filters" button -> bottom Sheet "Filters" with the same controls, inline toolbar from 640. Settings: one form "Settings" of section cards with a sticky save bar (bottom calc(var(--tabbar-h) + var(--safe-bottom)) below 1024px, 0 above) showing "Unsaved changes"/"No changes"/"Saved.". Checkbox-label 44px rule uses :where() so the .classes inline checkboxes (also used by the camera page) keep their layout. Stats chart heights are still set by Activity/Barks/Overview tsx props.
