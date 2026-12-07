---
name: phase6/vlm-pins-and-backfill
kind: decision
tags: []
related: [file:packages/shared/src/server-config.ts, file:packages/shared/src/api/vlm.ts, file:apps/server/src/vlm/index.ts, file:apps/server/src/vlm/queries.ts, file:apps/server/src/vlm/routes.ts, file:deploy/lib/common.sh, file:deploy/test.sh, file:config/server.example.yaml]
created: 2026-12-07T18:59:52.473Z
updated: 2026-12-07T18:59:52.473Z
---

Phase 6 F1 (swarm run 20261207-ec5d04 task #218, 2026-12-07). Supersedes the "vlm hashes default null" part of phase6/vlm-service: vlm.model_sha256 / vlm.mmproj_sha256 now default to QWEN3_VL_2B_Q4_K_M_SHA256 / QWEN3_VL_2B_MMPROJ_F16_SHA256 (packages/shared/src/server-config.ts, still nullable; null -> no_model "not set"). deploy/lib/common.sh keeps literal VLM_MODEL_SHA256/VLM_MMPROJ_SHA256; deploy/test.sh asserts they equal the shared constants and the example config vlm block. shared_sha256 in common.sh reads both one-line and biome-wrapped (`export const X =` newline `  "hex";`) constants. Caption backfill: POST /api/vlm/backfill {from,to,limit (1..300, default 50)} -> {queued,noFootage,remaining,queuedTotal}; session auth (single admin), audit vlm.backfill with range+counts only, 409 when captions off. Queues closed dog tracks >= minEventSeconds and bark episodes (per captionTracks/captionBarks) starting in [from, min(to,now)) that ended by now and have no vlm_jobs row, newest first; skips events without a covering recording segment (noFootage); never exceeds QUEUE_CAP - queued so live jobs are never trimmed; jobs run under maxJobsPerHour like any other. Scan limited to BACKFILL_SCAN_MAX=2000 candidates per call.
