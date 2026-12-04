---
name: ci/phase3-ci-failures-root-causes
kind: fact
tags: [ci, phase3, flaky, audio]
related: [file:.github/workflows/ci.yml, file:crates/dd-ingest/src/audio.rs, file:crates/dd-daemon/src/audio.rs, file:apps/server/test/analytics/service.test.ts]
created: 2026-12-04T12:08:24.221Z
updated: 2026-12-04T12:08:24.221Z
---

The CI failures on Phase 3 commit ec4f4b3 (2026-12-04) had five root causes. All were fixed in one change and not committed by the worker.
(1) astral-sh/setup-uv publishes no floating major tags after v7, so `@v10` cannot resolve. Pin a full release; it is pinned to v10.4.2.
(2) The TS jobs had no ffmpeg, but apps/server/test/audio/fixtures.ts insertToneSegment runs `ffmpeg` (libx264 + aac). ci.yml now installs ffmpeg in the TS jobs the same way the Rust job does. This also enables the playback clip, thumbnail and (on macOS, through Homebrew paths) recorder flush/durations tests.
(3) A race in test/analytics/service.test.ts. onHello sets the analytics state to running before the full config goes out on the socket. The running() helper now also waits for the fake daemon's first config.
(4) dd-ingest AudioClock::stamp: in a burst (several chunks arriving in the same ms), the "never ahead of arrival" clamp undid the `last + 1` bump, so stamps went backwards. The clamp now runs first and the strictly-increasing bump second. The bump wins, at most 1 ms ahead per burst chunk.
(5) dd-daemon: the health sent right after the hello could have `audio: null`, because the dd-audio thread had not yet published. AudioPipeline::start now returns only after the worker's first publish.
