# DoggoDash

A private, self-hosted dashboard for two Tapo C530WS cameras watching our dogs. It runs entirely
on a Mac mini on the home network: live view and 24/7 recording first, then on-device dog
detection, tracking, bark detection and activity statistics. No cloud services; remote access is
over Tailscale. The full plan is in [`docs/implementation_plan.md`](docs/implementation_plan.md).

The project is in **phase 0** (groundwork and spikes): the monorepo, tooling and CI exist, and the
spikes measure the assumptions phase 1 depends on.

## Layout

| Path | What |
| --- | --- |
| `apps/server`, `apps/web` | Node (Fastify) server and React web app. Empty until phase 1. |
| `packages/shared` | `@doggodash/shared`: camera config schema and loader, `redact()`. |
| `packages/db` | Drizzle schema and migrations. Empty until phase 1. |
| `crates/dd-*` | Rust analytics daemon and its libraries (stubs until phase 2). |
| `tools/` | Camera probe (TS) and the RF-DETR ONNX export (Python, uv). |
| `spikes/` | Phase 0 experiments; each has a README and a committed `results.md`. |
| `models/` | `MODELS.md` (source, licence, sha256); `.onnx` files are gitignored. |
| `config/` | `cameras.example.yaml`; your `cameras.local.yaml` is gitignored. |
| `deploy/` | launchd units for the Mac mini (phase 1). |

## Requirements

- **Node 26 LTS** and **pnpm 10.27** (`corepack enable` picks up the version from
  `package.json`). `pnpm-workspace.yaml` sets `useNodeVersion`, so pnpm downloads Node 26.13.1 for
  scripts even if another Node is on your PATH.
- **Rust**: `rustup` is enough; `rust-toolchain.toml` installs 1.99.1 with rustfmt and clippy.
- Optional: `cargo install cargo-deny` for `pnpm deny`; `ffmpeg` for the recording spike;
  `uv` for `tools/export-rfdetr`.

## Install and run the checks

```sh
pnpm install
pnpm check          # format:check + lint + typecheck + test (TS and Rust)
```

Individual scripts:

| Script | Runs |
| --- | --- |
| `pnpm format` / `pnpm format:check` | Biome and `cargo fmt` |
| `pnpm lint` | `biome check .` and `cargo clippy --workspace --all-targets -- -D warnings` |
| `pnpm typecheck` | `tsc -p .` in every package |
| `pnpm test` | Vitest (all TS projects) and `cargo test --workspace` |
| `pnpm deny` | `cargo deny check` (licences, advisories, sources) |

Tests never need cameras, ffmpeg, the network or model files. Integration tests that need ffmpeg
are named `*.int.test.ts` and only run with `RUN_INT=1`.

## Camera config

```sh
cp config/cameras.example.yaml config/cameras.local.yaml
chmod 600 config/cameras.local.yaml   # the loader refuses files others can read
```

Set `DOGGODASH_CAMERAS` to use another path. Camera URLs carry credentials: everything that is
logged or written to disk goes through `redact()` from `@doggodash/shared`.
