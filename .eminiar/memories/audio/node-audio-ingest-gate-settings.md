---
name: audio/node-audio-ingest-gate-settings
kind: decision
tags: [audio, phase3, server]
related: [file:apps/server/src/analytics/daemon-config.ts, file:apps/server/src/analytics/index.ts, file:apps/server/src/analytics/ingest.ts, file:apps/server/src/audio/ingest.ts, file:apps/server/src/audio/attribution.ts, file:apps/server/src/audio/coverage.ts, file:apps/server/src/audio/prune.ts, file:apps/server/src/audio/retention-policy.ts, file:apps/server/src/config.ts, file:apps/server/src/system/index.ts, file:apps/server/src/retention/index.ts, file:packages/shared/src/server-config.ts]
created: 2026-12-04T10:17:13.427Z
updated: 2026-12-04T10:17:13.427Z
---

Phase 3 T8 (swarm run 20261204-9eedd9 task #119, 2026-12-04): Node side of bark detection.
- Audio URL gate: AudioStreamGate (analytics/daemon-config.ts) gives "?audio" on the stream the recorder has been running on (recording=main or degraded=sub) for AUDIO_GATE_HOLD_MS=30 s without a break; any other state or a stream change clears it at once and restarts the hold. Never sub while only the daemon's video reader holds sub. Talk-back pause does not null the URL (the daemon stops audio on the pause message, end_reason paused).
- Per-camera audio: enabled = global analytics.audio.enabled AND override audioEnabled (default true); audioThresholds merge per kind. Episode params AUDIO_EPISODE_DEFAULTS are server constants (AnalyticsOptions.audioEpisode overrides in tests).
- dd-daemon.json `audio` block always written: tagger {kind yamnet,path,sha256}|{kind tone,markerHz}, head|null; server config keys analytics.audio_tagger/audio_model/audio_model_sha256 (YAMNET_SHA256)/audio_head/audio_head_sha256/audio_marker_hz.
- Settings: analytics.audio is ONE settings row (whole object, key "analytics.audio"); SettingsStore.patch merges partial audio patches with mergeAudioSettings; PATCH /api/settings validates mergeAnalyticsSettings(before, patch).
- Ingest (apps/server/src/audio/ingest.ts) runs inside analytics/ingest.ts's frame transaction; bark.start tagger = hello.audioModel.name ?? "unknown"; bark.end updates or inserts whole, then attribution (audio/attribution.ts, pure attribute()) and cross-camera duplicates (lower peak score = duplicate; tie: the newer one). Dog track.start/track.end re-attribute closed episodes not yet visible.
- Stale open episodes are closed like tracks (closeOut on the first live message after replay, not at hello): other boot or start < spawn; end_ms = last listening audio_coverage end among rows started before spawn (>= start), end_reason daemon_restart together; a later real bark.end replaces it (bark.updated).
- Retention: labelSpanPolicy (no age limit) and barkPolicy (protectBarkFootage only; review rejected excluded) composed in retention/index.ts; pruneAudio deletes bark_episodes by coalesce(end,start) and audio_coverage after trackRetentionDays.
