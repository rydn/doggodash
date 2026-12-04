---
name: audio/analyser-clock-reanchor
kind: decision
tags: []
related: [file:crates/dd-audio/src/analyser.rs, file:crates/dd-audio/src/episode/builder.rs, file:crates/dd-audio/tests/analyser.rs, file:crates/dd-audio/tests/episodes.rs]
created: 2026-12-04T10:51:30.888Z
updated: 2026-12-04T10:51:30.888Z
---

dd-audio Analyser timing (swarm run 20261204-9eedd9, tasks #127/#128, 2026-12-04). Within a run, the chunk stamps (the reader's AudioClock-corrected time) steer patch times. Each chunk's stamp is compared with run_start + samples_in_run/16. When |drift| > RESYNC_MS (250 ms), run_start moves by the drift, and the DSP is not reset. Forward moves are immediate. Backward moves (within a run and at a discontinuity) are clamped by Analyser::anchor, so the next patch starts at least HALF_HOP_MS (240) after the last patch handed out. A large backward drift therefore slews at up to 240 ms per window instead of making the EpisodeBuilder see gap<=0 (StreamLost). A step back of more than MAX_BACK_SLEW_MS (2000) is a real clock jump and is applied as is. finish() forgets the last patch start. EpisodeBuilder: when a window arrives after a gap and centre - last_positive >= max(close_quiet, merge_gap), the open episode ends Quiet first and the window is handled from Idle, so two bouts on either side of a 2-5 s stream gap do not merge. Testing note: a scratch copy of the workspace built into the same CARGO_TARGET_DIR shares cargo units with the real tree and leaves stale artifacts, so use a separate target dir for mutation copies.
