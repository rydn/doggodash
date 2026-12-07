---
name: summaries/providers-design
kind: decision
tags: []
related: [file:docs/summaries-design.md, file:apps/server/src/vlm/index.ts, file:packages/shared/src/api/vlm.ts, file:packages/shared/src/api/captions.ts, file:packages/shared/src/server-config.ts, file:packages/db/migrations/0006_captions_fts.sql]
created: 2026-12-07T21:03:16.636Z
updated: 2026-12-07T21:03:16.636Z
---

Caption/summary providers design (swarm run 20261207-ec5d04 task #240, 2026-12-07), full text docs/summaries-design.md section 8, blackboard "providers-design". Settings.vlm.provider local|gemini|off; captionsOn(s)=enabled && provider!=off. Default provider local on darwin+arm64 (process.platform/arch, vlm/platform.ts), off elsewhere; never defaults to gemini. Gemini opt-in: server-stamped gemini.acknowledgedMs after the web privacy notice, key in <data_dir>/secrets/gemini-api-key (0600, Secrets redaction, API reports keySet only), host kill switch vlm.gemini.allow. No silent fallback between providers. Gemini default model gemini-3.5-flash-lite (stable, checked on ai.google.dev 2026-12-07; gemini-4-hydrogen allowed), generateContent at the fixed origin https://generativelanguage.googleapis.com with x-goog-api-key, inlineData frames, responseMimeType application/json + responseJsonSchema, thinkingLevel LOW, mediaResolution MEDIUM, 30 s timeout, retries on 408/429/5xx only, 401/402/403 -> auth_failed. Held-out re-checked before each cloud call; trackless whole-frame barks not sent by default; daily cap 200 + maxJobsPerHour; audit row per call with ids/counts/bytes/tokens only. Digest prose optional, text only with [DOG1]/[CAM1] placeholders, table digest_prose. Migration 0006 rebuilds captions (provider column, nullable model_sha256) before the FTS statements; vlm_jobs.provider. Tests use a fake Gemini server via injected fetch; production has no configurable base URL.
