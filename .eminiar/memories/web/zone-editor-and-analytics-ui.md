---
name: web/zone-editor-and-analytics-ui
kind: decision
tags: [web, zones, analytics, phase2]
related: [file:apps/web/src/pages/camera/ZoneEditor.tsx, file:apps/web/src/pages/camera/zone-geometry.ts, file:apps/web/src/pages/camera/CameraPage.tsx, file:apps/web/src/pages/health/AnalyticsCard.tsx, file:apps/web/src/pages/settings/AnalyticsFields.tsx]
created: 2026-12-04T01:50:16.931Z
updated: 2026-12-04T01:50:16.931Z
---

Phase 2 web analytics UI (swarm run 20261204-137eb2, task #66 P13, 2026-12-04).
- Zone editor = "Analytics" tab of the camera page (local tab state, no route). It shows the sub snapshot (GET /api/live/:cameraId/snapshot.jpg?v=<mount>-<refresh> cache-buster; the route has no query schema) with zones drawn as SVG polygons in the sub stream's pixel space (viewBox = sub width x height, else 640x360) so handles stay round; data stays normalised 0..1, rounded to 4 decimals.
- "On a preset" is derived client-side (zone-geometry.ts presetPose): ptz.moving -> moving; newest pose-log entry (log is newest first) must be startup/move_end with a presetId that still exists; goto_preset/move_start -> moving; external_move or null presetId -> off_preset (refuse: "Go to a preset first", with Go-to-preset buttons). If the newest entry's position differs from PtzState.position by > POSE_EPSILON 0.02 on any axis, the log is stale (ptz.stopped updates PtzState before the pose log refetch) -> still "moving". PtzState has no current presetId; if one is added server-side, presetPose can use it instead.
- PresetZones is keyed by presetId, so moving to another preset drops an unsaved draft. Cameras without PTZ edit zones with presetId null.
- New zones start as a centred rectangle (keyboard accessible: corners are focusable role=button, arrows nudge 0.005 / Shift 0.05, Delete removes); "Redraw outline" switches to click-to-draw (click near the first corner or Enter/Finish closes). Midpoint dots insert a corner. The UI refuses self-intersecting outlines (server only checks non-zero area). Delete = DELETE route (soft delete server-side).
- Per-camera detection form (enabled + overrides; empty field = global, areas shown in % of frame) lives on the same tab in CameraPage.tsx. Settings page analytics section is settings/AnalyticsFields.tsx (shared ClassChecks, toPercent/fromPercent); UI blocks minArea >= maxArea although the API allows it.
- Query keys used as literal arrays: ["analytics","status"], ["analytics","zones",cameraId], ["analytics","detection",cameraId] (requested from P12 for api/keys.ts + SSE analytics.status invalidation).
