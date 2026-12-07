# DoggoDash

A private, self-hosted dashboard for two Tapo C530WS cameras watching our dogs. It runs entirely
on a Mac mini on the home network: live view and 24/7 recording first, then on-device dog
detection, tracking, bark detection and activity statistics. No cloud services; remote access is
over Tailscale. The full plan is in [`docs/implementation_plan.md`](docs/implementation_plan.md).

Phases 0 and 1 are done: a private NVR with live view, 24/7 recording, timeline playback, PTZ and
push-to-talk. Phase 2 (on-device detection and tracking of dogs, people, cats and birds by the
Rust daemon `dd-daemon`) is implemented and waiting for its real-camera soak. Phase 3 (bark
detection: YAMNet on each camera's audio, bark episodes attributed to dog tracks, a labelling
page for the evaluation) is implemented and tested on synthetic audio; it waits for a labelled
sample of real barks. Phase 4 (dog identity from DINOv2-S embeddings of labelled crops, activity,
playing and zone visits) is implemented and tested on a synthetic two-dog scene; it waits for the
user's labels and a held-out week ([`docs/identity.md`](docs/identity.md)). Phase 5 (statistics
per dog, zone and bark with 7- and 28-day baselines, data quality beside every number, the Stats
dashboards and ntfy alerts) is implemented and tested on synthetic data
([`docs/stats.md`](docs/stats.md)).

## Layout

| Path | What |
| --- | --- |
| `apps/server`, `apps/web` | Node (Fastify) server and React web app. |
| `packages/shared` | `@doggodash/shared`: config schemas and loaders, API contracts (zod), daemon protocol types, `redact()`. |
| `packages/db` | Drizzle schema and migrations (SQLite); see its README. |
| `crates/dd-*` | Rust analytics daemon `dd-daemon` and its libraries `dd-ingest` (frames and audio through ffmpeg), `dd-vision` (RF-DETR, tracking, DINOv2 embeddings) and `dd-audio` (log-mel, YAMNet, bark episodes). |
| `tools/` | Camera probe, synthetic cameras (`fake-camera`), the RF-DETR, YAMNet and DINOv2-S ONNX exports, the audio reference and fixtures, and the bark-head and posture-head trainers (Python, uv). |
| `spikes/` | Phase 0 experiments; each has a README and a committed `results.md`. |
| `models/` | `MODELS.md` (source, licence, sha256); `.onnx` files are gitignored. |
| `config/` | Example and dev configs; your `*.local.yaml` files are gitignored. |
| `deploy/` | Install scripts and launchd units for the Mac mini; see `deploy/README.md`. |

## Requirements

- **Node 26 LTS** and **pnpm 10.27** (`corepack enable` picks up the version from
  `package.json`). `pnpm-workspace.yaml` sets `useNodeVersion`, so pnpm downloads Node 26.13.1 for
  scripts even if another Node is on your PATH.
- **Rust**: `rustup` is enough; `rust-toolchain.toml` installs 1.99.1 with rustfmt and clippy.
- **ffmpeg** (`brew install ffmpeg`) for the dev stack; tests that need it skip without it.
- Optional: `cargo install cargo-deny` for `pnpm deny`; `uv` for `tools/export-rfdetr`;
  `shellcheck` for `deploy/test.sh`.

## Install and run the checks

```sh
pnpm install
pnpm check          # check-private + format:check + lint + typecheck + test (TS, scripts, Rust)
```

Individual scripts:

| Script | Runs |
| --- | --- |
| `pnpm format` / `pnpm format:check` | Biome and `cargo fmt` |
| `pnpm lint` | `biome check .` and `cargo clippy --workspace --all-targets --locked -- -D warnings` |
| `pnpm typecheck` | `tsc` in every package |
| `pnpm test` | Vitest (all TS projects), the `scripts/` tests and `cargo test --workspace` |
| `pnpm check-private` | fails when a tracked file holds a private IP, MAC address, firmware build or a value from your camera config (the repo is public) |
| `pnpm bindings` / `pnpm bindings:check` | regenerates the daemon protocol types in `packages/shared/src/daemon/generated` from `crates/dd-daemon` (ts-rs); the check fails when the committed files are out of date |
| `pnpm db:generate` | a new migration from `packages/db/src/schema.ts` (see `packages/db/README.md`) |
| `pnpm deny` | `cargo deny check` (licences, advisories, sources) |
| `deploy/test.sh` | self-test of the deploy scripts (`--offline` skips the go2rtc download) |

Tests never need cameras, the network or model files; the ones that use ffmpeg or the model
skip without them (the RF-DETR tests look for `models/rfdetr-n.onnx` or `DD_MODEL_PATH`).
Integration tests that need ffmpeg and go2rtc are named `*.int.test.ts` and only run with
`RUN_INT=1` (the fast set) or `RUN_INT=full` (also the CPU and latency measurements and the
repeated scene cycles that only add confidence). The suites with the real `dd-daemon` need
`cargo build --release -p dd-daemon` first. Every int file has its own ports, so one file runs on
its own (`RUN_INT=1 pnpm --filter @doggodash/server exec vitest run test/integration/audio.int.test.ts`)
or a directory runs its files side by side:

| File (`apps/server/test/…`) | Covers |
| --- | --- |
| `integration/stack.int.test.ts`, `recorder/recorder.int.test.ts`, `live/live.int.test.ts` | recorder, gaps, export, go2rtc restarts, live view |
| `integration/analytics.int.test.ts`, `integration/analytics-small.int.test.ts` | the dog-walk scene; the small dog only the main-stream tiles find |
| `integration/audio.int.test.ts`, `integration/audio-yamnet.int.test.ts` | bark episodes with the tone tagger; real YAMNet (when `models/yamnet.onnx` exists) |
| `integration/identity.int.test.ts`, `integration/identity-dinov2.int.test.ts` | identity, activity and IR with the fake embedder; real DINOv2 (when `models/dinov2-s.onnx` exists) |
| `integration/stats.int.test.ts` | rollups, corrections, the long-bark alert |

## Run it locally

```sh
deploy/install-go2rtc.sh --dest .dev-data/bin/go2rtc   # once
cargo build -p dd-daemon      # the dev config runs target/debug/dd-daemon
pnpm dev                      # synthetic cameras + server + web on http://127.0.0.1:5173
```

`pnpm dev` uses `config/server.dev.yaml` and `config/cameras.dev.yaml` (the synthetic cameras
of `tools/fake-camera`; never a real camera) and keeps its data in `.dev-data/`. Analytics also
need `models/rfdetr-n.onnx` (`models/MODELS.md`); without the daemon binary or the model the
health page shows analytics as degraded and everything else works. Bark detection needs
`models/yamnet.onnx` (`tools/export-yamnet`); without it each camera's audio shows `no_model`. `cargo build --release -p
dd-daemon` is the build `deploy/install.sh` installs on the Mac mini.

## Camera config

```sh
cp config/cameras.example.yaml config/cameras.local.yaml
chmod 600 config/cameras.local.yaml   # the loader refuses files others can read
```

Set `DOGGODASH_CAMERAS` to use another path. Camera URLs carry credentials: everything that is
logged or written to disk goes through `redact()` from `@doggodash/shared`.
