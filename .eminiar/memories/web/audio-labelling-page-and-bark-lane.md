---
name: web/audio-labelling-page-and-bark-lane
kind: decision
tags: [phase3, web, audio, timeline]
related: [file:apps/web/src/pages/timeline/timeline-bark-math.ts, file:apps/web/src/pages/timeline/Scrubber.tsx, file:apps/web/src/pages/audio-label/index.tsx, file:apps/web/src/pages/audio-label/label-math.ts, file:apps/web/src/pages/audio-label/queries.ts]
created: 2026-12-04T10:10:54.263Z
updated: 2026-12-04T10:10:54.263Z
---

Phase 3 web labelling page and timeline bark lane (swarm run 20261204-9eedd9, task #122 T11, 2026-12-04, apps/web).
- Bark lane maths lives in apps/web/src/pages/timeline/timeline-bark-math.ts (barkBlocks per kind in BARK_KIND_ORDER growl<whine<howl<bark, so bark is drawn last and wins hit tests; min 2 px; same-kind blocks closer than 2 px merge; rejected episodes are drawn at 0.35 alpha; audioOffSpans hatches every coverage state except "listening", plus uncovered time, up to now; barkSeekMs = start - BARK_PLAY_PREROLL_MS (3 s)). It reuses the timeline-math.ts helpers and leaves that file unchanged.
- Scrubber.tsx has an optional `barks` prop (undefined hides the bark lane, null shows it empty). The bark lane sits below the marker lane, and each pointer-up is hit-tested against the lane it started in.
- Query keys: every audio key starts with "audio". The bark markers use ["audio","markers",cameraId,from,to] (timeline/queries.ts barkMarkersQuery), which the labelling page shares. The labelling page's own keys are in pages/audio-label/queries.ts (audioKeys). They are not in api/keys.ts.
- Labelling page /audio/label?camera&day&hour (local hour; parseLabelSearch in label-math.ts). Keys come from a window keydown listener that ignores keydowns while the focus is in an input, select or textarea, and ignores Space on a focused button. B/H/W/G (markAt): pressing inside a manual label of the same kind extends it to t+1 s, and for bark also adds 1 to barkCount; otherwise it creates a 1 s label. 1-7 = AUDIO_LABELS order; they upsert the selected episode's label (a label for an open episode is refused) or PATCH a selected label. Del deletes the selected label, or the selected episode's label. "Mark hour labelled" POSTs a span for the hour; the server merges overlapping spans. "Mark complete" stays disabled while any episode is unreviewed, and a 409 unreviewed_episodes shows a readable message.
- Evaluation panel: the default mode is held-out (?heldOut=true); "Selected spans" mode sends ?spanIds=. Dataset export only takes spans picked one by one, never held-out mode, so the held-out spans are never exported for training.
