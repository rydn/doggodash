---
name: stats/service-queue-and-night-tail
kind: decision
tags: []
related: [file:apps/server/src/stats/index.ts, file:apps/server/test/stats/service.test.ts]
created: 2026-12-04T17:03:00.203Z
updated: 2026-12-04T17:03:00.203Z
---

Phase 5 review fixes F4/F6 (swarm run 20261204-cccd19 tasks #178, #180, 2026-12-04), apps/server/src/stats/index.ts:
- The minute queue is in memory only. runMinutes puts unbuilt queued ranges back on the queue (in a finally block, merged with new marks) when stop() comes mid-pass or a build throws. buildMinutes returns how far it got.
- runDirty() still builds dirty days < today. runDirty({today:true}) is what the stats.startup job calls: it also builds a dirty today (clipped to closed minutes) and KEEPS today's rollup_dirty row (buildDays keepMarked), so marks queued before a restart are rebuilt from rollup_dirty.
- Wrapping night (e.g. 19-07) belongs to its start day D. runHeat rebuilds periodOf(now - heatIntervalMs).day as well as periodOf(now).day and today. mark() also marks periodOf(from, night).day, so a morning instant before endHour marks D-1 too.
Tests: test/stats/service.test.ts (F4, F6 cases).
