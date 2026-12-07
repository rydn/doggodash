---
name: identity/stale-stationary-track-flake
kind: decision
tags: [testing, integration, identity, flake]
related: [file:apps/server/test/integration/identity-scene.ts, file:apps/server/test/integration/identity.int.test.ts, file:crates/dd-vision/src/track/lifecycle.rs, file:crates/dd-vision/src/track/bytetrack.rs]
created: 2026-12-07T22:43:16.498Z
updated: 2026-12-07T22:43:16.498Z
---

identity.int flake "timed out waiting for the tracks of the cycle at ... to end" (swarm run 20261207-ec5d04 task #253, 2026-12-08). Mechanism (inferred from the failing #239 run, not reproduced in 8 later runs): during rest a dog often has TWO tracks; the DB of every inspected run shows 1-2 tracks per cycle with stationary_ms > 0 (a 2nd one ~22 s stationary). dd-vision ends a track lost while stationary only max_lost_stationary_ms = 60 s after last seen (LifecycleConfig default, not configurable from server.yaml), and a lost stationary track is re-acquired only by IoU >= 0.3 against its last box (bytetrack pass 3, before tentative tracks). When the run phase (40 s) picks up only one of them, the other waits on A's rest spot, which is where the next cycle's A stands after walking in. Evidence in the failing run: cycle 2 track 33 never got activity segments (still open), the held-out eval scored one 2+-crop A track as unknown (still pending), and IR cycle 1 had no A track until 15.6 s (normally ~1.8 s): greyscale A was taken over by the stale cycle-2 track. Before #239 a colour cycle followed cycle 2; #239 put IR right after cycle 2. Fix: one colour settle cycle before IR (irAtMs = c1Planned + 3 * CYCLE_MS) and cycleDone (identity-scene.ts) waits until lastSeen + MAX_LOST_STATIONARY_MS + 5 s for open tracks, capped at cycle + 2 cycles, logging which tracks it waited for ("waited until +N s for the lost stationary tracks"). Assertions unchanged. Cost +60 s (identity.int 283-300 -> 352-360 s). If the flake comes back, look for that log line and the "open tracks" line.
