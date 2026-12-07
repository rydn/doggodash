---
name: web/dog-tag-queue
kind: decision
tags: []
related: [file:apps/web/src/pages/tag/tag-queue.ts, file:apps/web/src/pages/tag/index.tsx, file:apps/web/src/pages/tag/CorrectionSheet.tsx, file:apps/web/src/pages/dogs/index.tsx]
created: 2026-12-07T15:52:20.152Z
updated: 2026-12-07T15:52:20.152Z
---

Dog tagging queue /dogs/tag (swarm run 20261207-c82778 task #189 T5, 2026-12-07, apps/web/src/pages/tag). Per-track corrections (PUT /api/identity/tracks/:id/correction; undo = PUT previous correction or DELETE). Pure state in tag-queue.ts (queueReducer with load/more/act/undo/fail/drop; `gone` ids never re-added on SSE refetch). Blind rule: the guess is shown ONLY via visibleGuess(detail) from GET /api/identity/tracks/:id (null when heldOut or corrected), never from the track list summary; "guesses" mode drops tracks whose detail has no visible guess (held-out included), never while that track's own write is in flight. Writes are chained per track (undo lands after the tag). CorrectionSheet.tsx is the reusable one-track sheet (used by the bark queue's "Change dog"). Dogs hub /dogs: TagCallToAction uses dogQueueCountQuery + queueBadge; dogs are cards with edit/archive in a Sheet (tests find cards by listitem name = dog name, dialog "Edit <name>").
