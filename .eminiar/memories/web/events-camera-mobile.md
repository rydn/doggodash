---
name: web/events-camera-mobile
kind: decision
tags: []
related: [file:apps/web/src/pages/events/list-parts.tsx, file:apps/web/src/pages/events/sheet-focus.ts, file:apps/web/src/pages/events/index.tsx, file:apps/web/src/pages/camera/CameraPage.tsx]
created: 2026-12-07T15:52:13.743Z
updated: 2026-12-07T15:52:13.743Z
---

Events and camera pages mobile pass (swarm run 20261207-c82778 task #191 T8, 2026-12-07, apps/web). Events: Tracks/Barks switch is a SegmentedControl (role radio), not tabs. Filters use FilterPanel (pages/events/list-parts.tsx): quick FilterChips always visible, full fields inline from 640px, and a "Filters" button with an active-count badge (filters.ts filterCount) opens a bottom Sheet holding the same fields on phones (the Sheet only renders while open, so the fields exist once otherwise). EventDrawer/BarkDrawer render inside the ui Sheet (bottom full-height sheet below 1024px, side drawer from 1024px). The dialog is named by its heading. Escape is handled by the Sheet, so the drawers' window Escape listeners were removed. Close-button focus comes from pages/events/sheet-focus.ts useFocusSheetClose, called in the component that renders the Sheet so it runs after the Sheet's open effect. Camera page: LiveView has a full-bleed stage on phones, IconButton "Unmute"/"Mute" (onAudioAvailable / onUnmuteRefused with a toast) and "Full screen". The Live/Analytics tabs stay role tab. Zones show a note below 640px. PTZ joystick and talk button are large on phones.
