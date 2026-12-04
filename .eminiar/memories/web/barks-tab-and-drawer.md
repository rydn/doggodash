---
name: web/barks-tab-and-drawer
kind: decision
tags: [web, audio, barks, phase3]
related: [file:apps/web/src/pages/events/index.tsx, file:apps/web/src/pages/events/filters.ts, file:apps/web/src/pages/events/barks/BarkDrawer.tsx, file:apps/web/src/pages/events/barks/BarkList.tsx, file:apps/web/src/api/keys.ts, file:apps/web/src/api/events.ts, file:apps/web/src/pages/health/AnalyticsCard.tsx, file:apps/web/src/pages/settings/AnalyticsFields.tsx, file:apps/web/src/pages/camera/CameraPage.tsx]
created: 2026-12-04T10:11:10.926Z
updated: 2026-12-04T10:12:25.826Z
---

Phase 3 web barks UI (swarm run 20261204-9eedd9, task #121 T10, 2026-12-04, apps/web).
- /events has tabs Tracks | Barks. Only ?tab=barks is kept in the URL; tracks is the default. Bark filters in the URL: kind, attribution, review, episode (opens the drawer). They are parsed in pages/events/filters.ts (parseEventsSearch, episodeFilterQuery, switchEventsTab keeps the shared camera and day filters and closes the drawers, clearedEventsSearch keeps the tab). Camera, From and To are shared by both tabs (list-parts.tsx CameraDayFilters, plus the LoadMore sentinel).
- Files: pages/events/barks/{BarkList,BarkDrawer}.tsx, queries.ts, bark-labels.ts. Kind, label and review names and colours are re-exported from pages/audio-label/labels.ts (T11), so the events tab matches the timeline bark lane.
- Query keys (api/keys.ts), queryKeys.audio. They use the same shapes as T11's local keys:
  - all ["audio"]
  - episodes ["audio","episodes"] (prefix of list and "one")
  - labelEpisode(id) ["audio","episode",id] (the labelling page's detail)
  - markersAll ["audio","markers"]
  - markers(cameraId) ["audio","markers",cameraId]
  - labels ["audio","labels"]
- SSE:
  - bark.started/ended invalidate markers(cameraId), episodes, labelEpisode(id) and analytics.status.
  - bark.updated (no cameraId) invalidates ["audio"].
  - onopen invalidates ["audio"].
- "Barking now" chip: the status's cameras[].audio.openEpisodeId, plus the loaded episodes with endMs null.
- Drawer:
  - Plays barkClipWindow: clipStartMs..clipEndMs, or startMs-3 s for 8 s. It uses PlaybackPlayer with bounds = the window and segments from timelineQuery(cameraId, window), and pauses when onTime reaches the window end.
  - Score strips use the camera's detection overrides.audioThresholds over the global thresholds.
  - Review buttons and keys 1-7 POST /api/audio/labels, or PATCH the existing label, then invalidate ["audio"]. Reviews are disabled while the episode is open.
  - "Save clip" uses POST /api/clips.
- Health: an Audio column. A null audio shows "no audio report", not "not reported", because analytics-pages.test.tsx expects "not reported" only once per row. "Microphone silent?" shows below -80 dBFS while listening. The audio model row comes from status.audioModel.
- Settings: "Bark detection" section. audioPatch sends only the changed fields.
- Camera page: audioEnabled is a tri-state select (global/on/off). audioThresholds are included in the canonical override diff.
