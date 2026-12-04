---
name: stats/minute-builder-and-horizons
kind: decision
tags: []
related: [file:apps/server/src/stats/sources.ts, file:apps/server/src/stats/minute.ts, file:apps/server/src/stats/types.ts, file:apps/server/test/stats/fixture.ts]
created: 2026-12-04T15:14:57.944Z
updated: 2026-12-04T17:06:59.011Z
---

Phase 5 T6 (swarm run 20261204-cccd19 task #162, 2026-12-04): apps/server/src/stats/{types,sources,minute}.ts and test/stats/fixture.ts.

- dog_key rule: stats/sources.ts dogKeySql() over tracks LEFT JOIN track_identities, using identity/queries heldOutAt at the track START.
  - Uncorrected and held out -> -2.
  - Effective dog -> dog id.
  - Effective not_ours or not_a_dog, or a non-dog class (cat) -> -3. Decision: not_a_dog counts as an other animal.
  - Anything else -> -1.
- Horizons are per SOURCE (activity, barks, health, analysed, listening, heat, quality); analysed and listening share horizon_flags bit 8.
- computeHorizons (revised by task #174): horizon = retention cutoff + 1 day, clamped later to the start of the source row that ends first ONLY when the source was demonstrably pruned. The evidence is a stored rollup_minute value of that source in [retention horizon, floorMinute(min start of any remaining row)), which no remaining row can explain. Evidence per source: tracks (activity, quality, heat vs min sample ts) = visible_ms/person_ms/other_animal_ms > 0; barks = bark_ms/bark_episodes > 0; analysed_ms; listening_ms. Health-only minutes are no evidence. Without evidence (young database, first day with data, re-rebuild of the first day) the retention horizon stands. This still protects history when retention is raised after a prune. It relies on rollup_minute never being pruned; if rollup_minute ever gets a retention, revisit this. The query uses the rollup_minute PK range per camera (camera_id IN cameras, minute_ms range). An empty source still gives +Infinity (rebuild nothing). Health uses the fixed HEALTH_KEEP_MS cutoff only. The old rule (always clamp) never built the first day with data (e2e T14 bug 1).
- Pruned-through watermark (task #175, review F1): settings row "stats.prunedThrough" {tracks, samples, analysed, barks, listening} (retention/stats-guard.ts readPrunedThrough/advancePrunedThrough, max per source, never moves back). analytics/prune.ts and audio/prune.ts write the cutoffs they apply (after the hold-back clamp) BEFORE deleting. computeHorizons: from = max(retention base, watermark + HORIZON_MARGIN_MS) per source (heat uses max(samples, tracks): samples cascade), then the evidence clamp on top. Needed because protected tracks (trackPruneGuard) surviving a prune defeat the evidence rule when retention is raised later.
- Evidence-scan cache (task #179, review F5): per connection (WeakMap) and key (tracks, barks, analysed, listening, heat), entry {until = source earliest start, from, atMs, last evidence minute}. Reused while until is unchanged, the new from >= cached from, and < EVIDENCE_TTL_MS (1 h). Tests that write rollup_minute directly must call forgetHorizonCache(conn).
- Horizons are deliberately NOT relaxed by the retention hold-back for dirty days (T10): a day marked dirty after its sources were pruned would otherwise be erased.
- rebuildMinutes writes per minute only the groups at or after their horizon. It zeroes those columns on dog rows, UPSERTs them, then deletes all-zero dog rows. It never DELETEs whole rows.
- Duplicate bark episodes are skipped for both dog and camera rows.
- other_animal_ms = union(segments with dog_key -3, bird tracks).
