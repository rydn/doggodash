---
name: stats/service-and-alerts
kind: decision
tags: []
related: [file:apps/server/src/stats/index.ts, file:apps/server/src/stats/alerts.ts, file:apps/server/src/services.ts, file:apps/server/src/identity/routes.ts, file:apps/server/src/system/index.ts]
created: 2026-12-04T15:38:04.278Z
updated: 2026-12-04T15:38:04.278Z
---

Phase 5 T8 (swarm run 20261204-cccd19 task #168, 2026-12-04): apps/server/src/stats/index.ts createStats + alerts.ts.
Decisions: (1) All builders run on ONE serial promise chain (minutes, today, heat, nightly, dirty catch-up, rebuild, bark watch) so yields between 6 h chunks never interleave builds; computeHorizons once per job run. (2) rebuild() resolves right after marking (202 route); the build runs in the background; tests await stats.idle(). (3) The nightly (02:50 host time) and the start-up catch-up build dirty days BEFORE today only plus yesterday; today's rollup_dirty row stays until it is yesterday (today's rows come from stats.today). (4) Each mark bumps rollup_dirty.last_marked_ms (max(first, last+1, now)) so a build deletes the dirty row only if no mark arrived during it. (5) identity.spans is emitted only for held-out span changes (the only ones that change the blind rule); patch emits the union of old and new range. (6) Alerts pre-check the outbox for their dedupe key in the window before calling notify, because notify stores a skipped-duplicate row on every call (a 15 s tick would otherwise flood the outbox). (7) Bark watch compares COMPLETED wall hours only (tonight from night.startHour, today from 00:00 with >= 3 h). (8) intervals.clip/normalize drop non-finite bounds: use +-Number.MAX_SAFE_INTEGER, never Infinity, as open clip bounds (bug caught in T8 tests). (9) system settingsChanges() audits every notify toggle (Object.keys) and stats.<group> as JSON.
