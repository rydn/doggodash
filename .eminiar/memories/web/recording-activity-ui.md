---
name: web/recording-activity-ui
kind: decision
tags: []
related: [file:apps/web/src/pages/timeline/timeline-recording-math.ts, file:apps/web/src/pages/storage/tier-style.ts, file:apps/web/src/components/summaries/FootageLine.tsx, file:apps/web/src/pages/timeline/HourSheet.tsx, file:apps/web/src/pages/storage/RecordingActivityCard.tsx]
created: 2026-12-07T21:10:04.940Z
updated: 2026-12-07T21:10:04.940Z
---

Summaries S5 web (swarm run 20261207-ec5d04 task #235, 2026-12-07, apps/web). Retention tier labels/colours live in pages/storage/tier-style.ts (TIER_COLOR_VARS resolved by the canvas via getComputedStyle; KEPT_BY_LABELS). Timeline: Scrubber `recording` prop draws a 4 px tier band at y=BAR_TOP+BAR_HEIGHT+2 (in the gap above the first lane, no layout change), hatched/dimmed where summarised=false; query recordingActivityQuery key ["recordings",cameraId,"activity",from,to,step], step 5m for the day, 1m when zoomed. "This hour" button opens HourSheet (window summary + a 1h recording bucket for "Kept until ..."), prev/next hour. Marker/bark tap still seeks and shows MomentCard (CaptionBlock with the same blind rules: identity spans for tracks, audio label spans for barks, blind while loading). FootageLine (components/summaries) in EventDrawer (only when the track still has segments; existing "No recording covers" text otherwise) and BarkDrawer: step=segment over [start, max(end, start+1s)] capped at 48 h; earliest keptUntil; "may go sooner: disk is low" when guardTier set; renders nothing while loading/error. Storage: RecordingActivityCard 7/30 days (key ["storage","recording-days",days]), day keys computed in the response timezone by calendar math (lastDayKeys). Pure math in pages/timeline/timeline-recording-math.ts. Tests: apps/web/test/recording-activity.test.tsx.
