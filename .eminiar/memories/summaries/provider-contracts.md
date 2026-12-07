---
name: summaries/provider-contracts
kind: decision
tags: []
related: [file:packages/db/migrations/0006_captions_fts.sql, file:packages/db/src/schema.ts, file:packages/shared/src/api/vlm.ts, file:packages/shared/src/api/captions.ts, file:packages/shared/src/api/summaries.ts, file:packages/shared/src/server-config.ts]
created: 2026-12-07T21:14:45.182Z
updated: 2026-12-07T21:14:45.182Z
---

Caption provider contracts and migration 0006 (swarm run 20261207-ec5d04 task #242 S1b, 2026-12-07). Migration 0006_captions_fts.sql order: captions rebuild (provider TEXT NOT NULL DEFAULT 'local'; model_sha256 nullable; CHECK (provider='local' AND model_sha256 IS NOT NULL AND isSha256) OR (provider='gemini' AND model_sha256 IS NULL); the explicit IS NOT NULL is required because a NULL CHECK result passes in SQLite), then a vlm_jobs rebuild (nullable provider with a named CHECK, index vlm_jobs_provider_started), then STRICT digest_prose (PK day+provider, text 1..600), then the FTS5 table, triggers and 'rebuild'. drizzle-kit's generated INSERT for a rebuild with a new column selects that column from the old table (a bug), so the copy lists only the old columns. Shared: vlmSettingsSchema.provider is required (no platform default in a browser-safe schema); stored rows from before providers go through withVlmProvider(stored, {localSupported}); defaultVlmSettings(platform = {localSupported:false}); captionsOn(s) = enabled && provider !== 'off'; mergeVlmSettings merges gemini one level deep and creates a new gemini object only when it is patched. Write-only key routes: PUT /api/vlm/gemini-key {key} and DELETE /api/vlm/gemini-key, both 204 with no response; status reports gemini.keySet only. Full name list is on blackboard key provider-contracts.
