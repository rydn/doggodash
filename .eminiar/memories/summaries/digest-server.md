---
name: summaries/digest-server
kind: decision
tags: []
related: [file:apps/server/src/digest/index.ts, file:apps/server/src/digest/prose.ts, file:apps/server/src/digest/build.ts, file:apps/server/src/digest/text.ts, file:apps/server/src/summaries/routes.ts, file:apps/server/src/services.ts]
created: 2026-12-07T21:47:00.493Z
updated: 2026-12-07T21:47:00.493Z
---

Daily digest server (swarm run 20261207-ec5d04 task #234 S4, 2026-12-07; design docs/summaries-design.md 3.3 + 8.6). apps/server/src/digest: text.ts (pure wording; hidden key -2 line is always "Some sightings are hidden during a blind review.", unknown -1 "An unidentified dog"), build.ts buildDigest(handle, {settings, nowMs, timezone}, day) = stats overview (dog cards, household, flags, quality) + windowSummary per camera (setImmediate between) + household notable captions re-scored from the per-camera ones; behaviours attach only to cards overview shows (null dogId -> -1 card). prose.ts: DigestProseMaker; input = headline/lines/dog/camera lines minus hidden line and hidden card, names -> [DOG1]/[CAM1] in one regex pass; acceptProse rejects unknown bracket tokens, links, >600 chars; stored in digest_prose with createdMs = digest build time; shown only if no held-out identity/audio span over the day has updated_ms >= createdMs and it names no dog the digest does not name (else deleted and regenerated once). Made once per day+provider per process (failures not retried): closed days on first GET (waits 8 s), today only at the evening task. Pruned after 90 days. index.ts createDigest = area "digest" (services.digest, START_ORDER last, STOP_ORDER first): evening task every minute, fires at stats.digestHour when notify.dailyDigest on, skips if a notifications row with dedupe key digest:<day> exists (restart-safe).
