---
name: vision/phase2-workspace-manifests
kind: decision
tags: [rust, ts-rs, ci, phase2]
related: [file:Cargo.toml, file:.cargo/config.toml, file:crates/dd-daemon/Cargo.toml, file:crates/dd-vision/Cargo.toml, file:crates/dd-ingest/Cargo.toml, file:.github/workflows/ci.yml, file:biome.json, file:package.json]
created: 2026-12-04T01:28:37.415Z
updated: 2026-12-04T01:28:37.415Z
---

Phase 2 Rust workspace setup (swarm run 20261204-137eb2, task #58 P1, 2026-12-04).

Versions, all checked on crates.io that day:
- ort =2.0.0-rc.15 and ndarray 0.17.2 (the version ort resolves).
- ffmpeg-sidecar 2.7.1, default-features=false (no downloader).
- tokio 1.54.1, axum 0.8.9 (default-features=false; ws, http1, tokio, json), futures-util 0.3.34 (std, sink).
- serde 1.0.229, serde_json 1.0.154, ts-rs 12.0.1 (uuid-impl, serde-compat), uuid 1.29.3 (v7, serde).
- thiserror 2.0.21, subtle 2.6.1.
- sha2 0.10.9, deliberately not 0.11: it shares digest 0.10 with axum's sha1.
- Test only: tokio-tungstenite 0.29 (the copy axum's ws uses; never add 0.30), tower 0.5.3 (util), http-body-util 0.1.5, tempfile 3.27.0.

Crate graph:
- dd-daemon depends on dd-ingest and dd-vision. dd-ingest and dd-vision are independent of each other.
- dd-vision enables ort's coreml feature only on target_os=macos.
- dd-daemon is lib + bin: src/lib.rs holds the modules, so tests/*.rs can reach them and protocol items are not dead code.

ts-rs config in .cargo/config.toml [env]:
- TS_RS_EXPORT_DIR = packages/shared/src/daemon/generated (relative=true).
- TS_RS_IMPORT_EXTENSION = js, because NodeNext needs .js on relative imports.
- TS_RS_LARGE_INT = number, because JSON numbers and every 64-bit protocol value stay below 2^53.

Generated bindings:
- The generated files are committed and excluded from biome.
- `pnpm bindings` regenerates them (deletes the dir, then cargo test -p dd-daemon export_bindings).
- `pnpm bindings:check` and the CI rust job fail on drift, including stale or untracked files.

CI: the rust job installs ffmpeg (apt on ubuntu, brew on macOS) so the lavfi reader tests run there. Model tests skip in CI.
