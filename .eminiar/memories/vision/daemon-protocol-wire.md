---
name: vision/daemon-protocol-wire
kind: decision
tags: []
related: [file:crates/dd-daemon/src/protocol.rs, file:packages/shared/src/daemon/index.ts, file:packages/shared/test/daemon.test.ts]
created: 2026-12-04T01:35:42.890Z
updated: 2026-12-04T01:35:42.890Z
---

Node <-> dd-daemon WebSocket protocol v1 (task #64 P5, swarm run 20261204-137eb2, 2026-12-04). Source of truth: crates/dd-daemon/src/protocol.rs (serde + ts-rs); ts-rs writes packages/shared/src/daemon/generated/*.ts plus fixtures.json (one message of every kind, from the Rust test protocol::tests::export_bindings_fixtures). Hand-written zod in packages/shared/src/daemon/index.ts must be `satisfies z.ZodType<Gen>` AND pass a mutual-assignability check (Mutual<z.infer, Gen>), so zod can be neither missing a field/enum value nor have extras; packages/shared/test/daemon.test.ts parses the Rust fixtures and checks PROTOCOL_VERSION equals the Rust const. Wire rules: every daemon text frame is a JSON ARRAY of >=1 envelopes {seq, id (uuid v7 idempotency key), tsMs, body}; seq is non-null (>=1) exactly for spooled bodies (track.start/update/end, camera.state) and null for live-only hello/health/paused. Node sends one tagged message per frame (ack/config/pose/pause/resume). No absent-optional fields: Rust Option is always serialized as null (the TS config uses exactOptionalPropertyTypes). Boxes/points are normalised 0..1 and zod rejects out-of-range values, so the daemon clamps (protocol::clamp_box). Changing the wire means bumping PROTOCOL_VERSION in both files and rerunning `pnpm bindings`.
