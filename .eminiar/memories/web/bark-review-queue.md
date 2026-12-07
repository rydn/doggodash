---
name: web/bark-review-queue
kind: decision
tags: [web, barks, ui-overhaul]
related: [file:apps/web/src/pages/barks/bark-queue.ts, file:apps/web/src/pages/barks/BarkQueuePage.tsx, file:apps/web/src/pages/barks/BarkCard.tsx, file:apps/web/src/pages/barks/BarksHub.tsx, file:apps/web/src/pages/barks/hub-math.ts, file:apps/web/src/pages/barks/queries.ts]
created: 2026-12-07T16:01:00.350Z
updated: 2026-12-07T16:01:00.350Z
---

Bark review queue /barks/review and barks hub /barks (swarm run 20261207-c82778 task #192 T6, 2026-12-07, apps/web/src/pages/barks). Pure state in bark-queue.ts (barkQueueReducer load/more/act/undo/fail/drop like tag-queue.ts; queueable = ended, review unreviewed, no duplicateOfId; `gone` ids never re-added, needed because "unsure" leaves an episode unreviewed). Write = POST /api/audio/labels (episodeLabelBody upsert); undo = PATCH previous label back ({label}) or DELETE the saved label id. Writes are chained per episode and the LAST write promise per episode is kept after it settles (an undo reads the saved label id from it; deleting settled entries broke undo). Answers disabled until the episode detail loads (previous label comes from it). Blind rule: an episode starting inside a held-out audio label span of its camera (isHeldOut over GET /api/audio/label-spans; blind until spans load) shows no kind chip, bark count, confidence, kind-coloured waveform block or "Yes, <kind>"; kinds then use fixed order keys 1-4. The hub's recent list applies the same rule. Keys: Space play, 1 yes/2-4 other kinds, N/O/U, S skip, Z undo. "Change dog" uses tag/CorrectionSheet for episode.trackId; identity chip only from the blind identity detail (correction, else visibleGuess). Hub (hub-math.ts): 7 days via stats days (household + per dog key with useQueries), MiniBars per day and per hour + day links (barkDayLink), top 3 hours, kind split bar, review CTA from barkQueueCountQuery/queueBadge; links are plain <a href> (no router needed in tests).
