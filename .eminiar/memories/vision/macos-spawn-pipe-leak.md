---
name: vision/macos-spawn-pipe-leak
kind: fact
tags: [dd-ingest, macos, shutdown, bug]
related: [file:crates/dd-ingest/src/supervise.rs, file:crates/dd-daemon/src/lifecycle.rs]
created: 2026-12-04T06:15:11.604Z
updated: 2026-12-04T06:15:11.604Z
---

macOS + Rust std::process::Command: a child spawned while another thread is spawning can inherit that other child's stdout/stderr pipe write ends (measured 2026-12-04: about 20 of 3000 reads of `true` waited for a concurrently spawned `sleep N` to exit, the wait equal to the sleep's lifetime). Consequence in dd-daemon (task #97, swarm run 20261204-f70dd2): the sub and main ingest supervisors spawn ffmpeg at the same moment (start, resume after talk-back). A leaked pipe made the main reader thread wait for EOF from the still-running sub ffmpeg. Pipeline shutdown stops main before sub, so it hung, and the T7 run 1 log showed "pipeline did not stop in time" followed by Node's SIGKILL 8 s later. The tokio runtime drop also waits for the spawn_blocking that is stuck. Fix in crates/dd-ingest/src/supervise.rs: spawn_serialised (a process-wide SPAWN_LOCK held around every ffmpeg spawn), and reader/stderr threads joined with a bound (JOIN_AFTER_EXIT = 1 s after ffmpeg is reaped, after which they are left behind with a warning). Any new child spawn in the daemon must go through spawn_serialised.
