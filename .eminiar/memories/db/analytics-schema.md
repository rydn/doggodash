---
name: db/analytics-schema
kind: decision
tags: []
related: [file:packages/db/src/schema.ts, file:packages/db/migrations/0001_analytics.sql, file:packages/db/test/analytics.test.ts]
created: 2026-12-04T01:22:50.244Z
updated: 2026-12-04T01:22:50.244Z
---

Phase 2 analytics tables (migration packages/db/migrations/0001_analytics.sql, generated with `drizzle-kit generate --name analytics && node scripts/strictify.mjs`, then the meta JSON formatted with biome so `biome check` passes): zones, tracks, track_samples, track_zones, detection_settings, events_in, analytics_coverage, all STRICT. Choices beyond design-4 s15: tracks has CHECK (end_ms IS NULL) = (end_reason IS NULL) so closing a track must set both; best_ts_ms and best box are NOT NULL (known from track.start); extra index tracks_start (start_ms) for the all-camera events listing; partial index tracks_open (camera_id, boot_id) WHERE end_ms IS NULL for boot close-out; zones.preset_id is ON DELETE RESTRICT (presets are soft-deleted; SET NULL would silently turn a preset zone camera-wide); detection_settings cascades with its camera (config, not footage); events_in stays a rowid table because drizzle-kit cannot emit WITHOUT ROWID; JSON columns are guarded with json_valid/json_type CHECKs (polygon array of 3..32 entries, classes array, overrides object). No join table between tracks and recording_segments: overlap query instead. Biome must format generated migrations/meta/*.json after drizzle-kit writes them.
