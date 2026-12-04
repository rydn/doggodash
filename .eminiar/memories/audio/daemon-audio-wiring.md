---
name: audio/daemon-audio-wiring
kind: decision
tags: [audio, daemon, phase3]
related: [file:crates/dd-daemon/src/audio.rs, file:crates/dd-daemon/src/lifecycle.rs, file:crates/dd-daemon/src/server.rs, file:crates/dd-daemon/src/config.rs, file:crates/dd-daemon/src/main.rs, file:crates/dd-daemon/tests/audio.rs]
created: 2026-12-04T10:24:29.338Z
updated: 2026-12-04T10:24:29.338Z
---

dd-daemon audio wiring (Phase 3 T6, swarm run 20261204-9eedd9). crates/dd-daemon/src/audio.rs runs one "dd-audio" thread for all cameras, separate from the vision thread. One bounded SyncSender<PcmChunk>(64) is shared by the per-camera AudioIngests. Inference is batched across cameras (MAX_BATCH 8) and results go back via on_scores in seq order. An inference error counts as a negative window, Some(TagOutput::default()). 10 failed calls in a row put the cameras in state error. A camera's audio state is derived in this order: off(disabled) > no_model > off(no_stream) > paused(talk) > error > reader state. The daemon config's `audio` block is optional. Absent means no audio at all: health audio null, no audio.state, Hello.audioModel null. An invalid block or a tagger load failure does NOT refuse the config: the daemon runs, Hello.audioModel is null and enabled cameras report no_model with the reason. The Hub forwards Config, Pause and Resume to the audio thread. The vision `paused` reply never waits for audio. Shutdown stops audio and vision in parallel, then the hub drains and fsyncs the spool. Tests (crates/dd-daemon/tests/audio.rs) use a lavfi aevalsrc of 1k+2k bursts with ToneTagger(1000) and no detector, so no video ffmpeg runs.
