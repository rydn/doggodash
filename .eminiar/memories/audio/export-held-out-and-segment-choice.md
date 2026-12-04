---
name: audio/export-held-out-and-segment-choice
kind: decision
tags: []
related: [file:apps/server/src/audio/export.ts, file:apps/server/src/audio/routes.ts, file:apps/server/src/audio/queries.ts, file:apps/server/src/audio/waveform.ts, file:apps/web/src/api/events.ts, file:apps/web/src/pages/audio-label/EvaluationPanel.tsx]
created: 2026-12-04T10:50:09.453Z
updated: 2026-12-04T10:50:09.453Z
---

Audio dataset export and waveform (swarm run 20261204-9eedd9, tasks #125/#126/#129/#130, 2026-12-04):
- Held-out label spans are never exported. POST /api/audio/export answers 400 {code:"held_out_span"} before any job starts or any audit row is written (the coordinator chose 400; the reviewer had suggested 409). AudioExporter.start also throws HeldOutSpanError (ExportSpan.heldOut). #write skips positives whose padded clip overlaps any held-out span, and adds held-out time to the negatives' avoid list. The web EvaluationPanel lets a held-out span be selected for evaluation but drops it from the export ids.
- Export job ids are randomBytes(9).toString("hex") (newExportJobId), so they match exportJobIdSchema [A-Za-z0-9-]. base64url had "_" and gave 400 in about 17% of exports.
- Export negatives avoid every episode and label that OVERLAPS [span.start - NEGATIVE_MS - PAD, span.end + PAD] (queries.ts soundsOverlapping), not only those that start in the span.
- audioSegmentsInRange picks per time: main wherever main covers the time, sub pieces elsewhere. AudioSegment has fromMs/toMs (the part used) beside startMs/endMs (the file).
- SSE bark.updated invalidates ["audio", ...] except "waveform" and "export" keys (apps/web/src/api/events.ts AUDIO_KEYS_KEPT).
