# deploy

Install, upgrade and rollback for the Mac mini, and for a Linux host with systemd
([Linux](#linux-systemd-user-units)). Host preparation (power, auto-login, updates, footage disk)
is in `docs/host.md`; do that first.

launchd runs two LaunchAgents of the auto-login user:

| Label | Runs | Logs |
|---|---|---|
| `com.doggodash.server` | `node apps/server/dist/main.js`; the server starts and supervises go2rtc, one ffmpeg recorder per camera and the vision daemon `dd-daemon`, so they have no plists of their own | `server.log` (written by the server, including its children's output, redacted), `server.out.log` (launchd stdout/stderr: startup errors, crashes) |
| `com.doggodash.ntfy` | `ntfy serve` for alerts (optional) | `ntfy.log` |

Nothing here contains host-specific values. `install.sh` fills the templates with your paths
and writes the results outside the repo.

| File | Purpose |
|---|---|
| `install-go2rtc.sh` | installs the pinned go2rtc release, verifying its sha256 |
| `install.sh` | builds the web app, server and `dd-daemon`, installs the daemon and its model (sha256 checked), renders and loads the LaunchAgents |
| `uninstall.sh` | stops and removes the LaunchAgents (keeps data, logs, recordings) |
| `test.sh` | self-test: shellcheck, rendering (plists and systemd units), plist lint, model hash and daemon linkage checks (otool and ldd), tampered-archive refusal |
| `lib/common.sh` | helpers shared by the scripts (path checks, templating, verified installs) |
| `launchd/*.plist.template` | LaunchAgent templates |
| `ntfy/server.yml.template` | ntfy config: loopback only, deny-all, no attachments or relay |
| `newsyslog.d/doggodash.conf.template` | rotation of the log files, 10 MB x 5 |
| `linux/bootstrap-root.sh` | Linux: one-time root setup (packages, data mount, lingering, no sleep, firewall, Tailscale) |
| `linux/install.sh`, `linux/uninstall.sh` | Linux: the `install.sh` / `uninstall.sh` twins for systemd user units |
| `linux/systemd/*.service.template` | systemd user unit templates |

Defaults: data dir `~/Library/Application Support/DoggoDash` (database, backups, `run/`,
exports, `bin/go2rtc`, `bin/dd-daemon`, `models/rfdetr-n.onnx`, `models/yamnet.onnx`, `models/dinov2-s.onnx`, `analytics/` with the daemon's
spool, CoreML cache and dog crops (`analytics/crops/`), `thumbnails/`), log dir `~/Library/Logs/DoggoDash`. The log dir is
separate because newsyslog cannot handle file names with spaces. Pass `--data-dir` /
`--log-dir` to change them; the data dir must match `data_dir` in the server config.

## Install

1. **Host checklist** in `docs/host.md` (auto-login user, no sleep, footage disk mounted).
2. **Tools**: Node 26 (`.node-version`), pnpm via `corepack enable`, `brew install ffmpeg`,
   Rust via rustup (`rust-toolchain.toml` pins the version; the Xcode command line tools
   provide the linker and `otool`), and for alerts `brew install ntfy`.
3. **go2rtc**: `deploy/install-go2rtc.sh` installs v1.10.0 to
   `~/Library/Application Support/DoggoDash/bin/go2rtc` (the default `go2rtc.binary`). It
   downloads the release archive, refuses it unless the sha256 matches the pinned value,
   installs the binary 0755, clears the quarantine flag and prints `go2rtc -version`. Running
   it again is a no-op; `--force` reinstalls, `--dest` picks another path.
4. **Model**: the RF-DETR N file `models/rfdetr-n.onnx` is gitignored. Export it with the
   command in `models/MODELS.md`, or copy it from another machine (into `models/`, or anywhere
   and pass `--model FILE` in step 6). Its sha256 must be the one in `models/MODELS.md`.
   For bark detection also export the YAMNet model `models/yamnet.onnx`
   (`uv run --project tools/export-yamnet python tools/export-yamnet/export.py`, see
   `models/MODELS.md`), or copy it in and pass `--audio-model FILE`. It is optional: without
   it everything else installs and runs, and bark detection stays off (audio `no_model`).
   For dog identity export the DINOv2-S model `models/dinov2-s.onnx`
   (`uv run --project tools/export-dinov2 python tools/export-dinov2/export.py`, see
   `models/MODELS.md`), or copy it in and pass `--embed-model FILE`. It is optional too:
   without it dog identity stays off (embeddings `no_model`).
   For auto captions (off by default) fetch llama.cpp and the VLM into `models/vlm/`
   (`uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py`, see `models/MODELS.md`),
   or pass `--vlm-server ARCHIVE`, `--vlm-model FILE` and `--vlm-mmproj FILE`. `install.sh`
   checks every sha256, installs the whole `llama-<tag>` directory as `<data dir>/bin/llama-<tag>/`
   (llama-server needs its sibling dylibs) with `<data dir>/bin/llama-server` linked to it, and
   the GGUF files under `<data dir>/models/vlm/`. `vlm.model_sha256` and `vlm.mmproj_sha256`
   default to these files' hashes (a config that sets them to null keeps captions at
   `no_model`); turn captions on in Settings. To caption events from before captions were on,
   an admin can `POST /api/vlm/backfill` (`{from, to, limit}`, ms): it queues closed past events
   whose footage still exists, under the queue cap and the hourly limit. The
   server runs llama-server only on 127.0.0.1, `--offline`, with a new key per start, and only
   while there are captions to write. Optional: without it captions stay off (VLM `no_model`).
5. **Config**: copy `config/server.example.yaml` to `config/server.local.yaml` and
   `config/cameras.example.yaml` to `config/cameras.local.yaml`, fill them in, then
   `chmod 600 config/*.local.yaml`. Both are gitignored; the server refuses a cameras file
   that is not 0600.
6. **Install**: `deploy/install.sh --newsyslog` (add the ntfy options below if wanted). It
   checks Node 26, the config file modes and the model's sha256 (before building anything),
   runs `pnpm install --frozen-lockfile`, the web and server builds and
   `cargo build --release --locked -p dd-daemon`, then installs `<data dir>/bin/dd-daemon` and
   `<data dir>/models/rfdetr-n.onnx`, plus `<data dir>/models/yamnet.onnx` and
   `<data dir>/models/dinov2-s.onnx` when there are ones (see [Vision daemon](#vision-daemon-dd-daemon)). It
   renders everything into `<data dir>/deploy/`, copies the plists to `~/Library/LaunchAgents/`
   and loads them with `launchctl bootstrap gui/<uid>`. With `--newsyslog` it installs the
   rotation file into `/etc/newsyslog.d/` with sudo; without it it prints the command.
7. **First login**: on first start (no user yet) the server writes a one-time setup token to
   `<data dir>/run/setup-token` (0600; the log shows the path, never the token). Open the app
   and enter it to create the account; the file is deleted afterwards.
8. **HTTPS over Tailscale** (needed for push-to-talk, which browsers allow only in a secure
   context): `tailscale serve --bg --https=443 http://127.0.0.1:8080`, then add
   `https://<mac>.<tailnet>.ts.net` to `http.public_origins` in the server config.
9. **Verify**: `launchctl print gui/$(id -u)/com.doggodash.server | grep state`, the app's
   health page shows both cameras online and recording, and a new segment appears every
   minute. The health page's Analytics card shows the daemon running, Inference
   `CPU (CoreML compiling)` for about 30 s after the first start and then `CoreML`, and each
   camera `analysing`.

### Alerts (ntfy, optional)

ntfy listens on `127.0.0.1:2586` only, with `auth-default-access: deny-all`. Phones reach it
over Tailscale through `tailscale serve`, which also gives it HTTPS:

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:2586
deploy/install.sh --ntfy --ntfy-base-url https://<mac>.<tailnet>.ts.net:8443
# one user for the phones, one token for the server
NTFY_CONFIG=~/Library/Application\ Support/DoggoDash/ntfy/server.yml
ntfy user --config "$NTFY_CONFIG" add doggodash
ntfy access --config "$NTFY_CONFIG" doggodash doggodash rw
ntfy token --config "$NTFY_CONFIG" add doggodash   # prints "token tk_... created ..."
# put only the tk_... value into ~/.doggodash-ntfy-token, then:
chmod 600 ~/.doggodash-ntfy-token
deploy/install.sh --ntfy --ntfy-base-url https://<mac>.<tailnet>.ts.net:8443 \
  --ntfy-token-file ~/.doggodash-ntfy-token
```

Set `notify.ntfy_url` (`http://127.0.0.1:2586`) and `notify.ntfy_topic` (`doggodash`) in the
server config. The token reaches the server only as `DOGGODASH_NTFY_TOKEN` in its plist,
which is created 0600 from the start (umask 077) and never passed on a command line, so it is not visible in `ps`. In the ntfy phone app, add the server URL above and log in as the
user. Binding ntfy to the Tailscale address instead would fail at boot whenever ntfy starts
before tailscaled has the interface up. iOS instant delivery normally relays through ntfy.sh
(`upstream-base-url`); that is left off so nothing leaves the tailnet.

## Linux (systemd user units)

`deploy/linux/` installs the same build on an Ubuntu x86_64 host (tested target: Ubuntu 26.04,
an NVIDIA GPU with its driver's Vulkan ICD, no CUDA toolkit). The host checklist is the Linux
section of `docs/host.md`. Two systemd **user** units of the service user, which lingers so they
start at boot without a login; nothing needs sudo after `deploy/linux/bootstrap-root.sh`:

| Unit | Runs | Logs |
|---|---|---|
| `doggodash-server.service` | `node apps/server/dist/main.js`, supervising go2rtc, the recorders and `dd-daemon` like on macOS | the journal: `journalctl --user -u doggodash-server` (stdout, redacted exactly like `server.log`; no `DOGGODASH_LOG_FILE`) |
| `doggodash-ntfy.service` | `ntfy serve` for alerts (optional) | `journalctl --user -u doggodash-ntfy` |

What differs from macOS:

- **Data dir** `/srv/doggodash/data` by default (`--data-dir`), on the data partition that
  `bootstrap-root.sh` mounts at `/srv/doggodash`. With `--require-mount /srv/doggodash` both
  units get `ExecStartPre=/usr/bin/mountpoint -q /srv/doggodash`: while the partition is missing
  they fail and retry every 10 s (`StartLimitIntervalSec=0`) instead of writing to the root disk.
  `data_dir` in the server config must equal the data dir (the installer refuses otherwise).
- **Configs** are copied to `<data dir>/config/server.yaml` and `cameras.yaml` (mode 600; the
  cameras file is never printed), and the unit points `DOGGODASH_SERVER_CONFIG` and
  `DOGGODASH_CAMERAS` at the copies: edit the source and re-run the installer. Use absolute
  paths in the server config. On Linux `ffmpeg.ffmpeg` / `ffprobe` default to `/usr/bin/...`
  (apt) and `analytics.main_hwaccel` to `none`; delete the macOS values the example has
  (`/opt/homebrew/...`, `/Volumes/...`). `recordings.dir` and `require_mount` go on the data
  partition too, e.g. `/srv/doggodash/recordings` and `/srv/doggodash`.
- **Vision daemon**: no CoreML off macOS. `execution_provider: auto` runs on the CPU and the
  health page shows `CPU` (CoreML `off`, not failed); the main stream (small-dog tile) pass,
  which needs CoreML or CUDA, shows `off (needs CoreML or CUDA)` unless
  `analytics.main_on_cpu: true`. With an NVIDIA GPU every model runs on CUDA instead (next
  section). The decoders default to software. `hwaccel` / `main_hwaccel: cuda` asks ffmpeg for
  NVDEC (check that `ffmpeg -hwaccels` lists `cuda`); without a usable GPU ffmpeg decodes in
  software.
- **Captions**: local captions are supported on Linux x64. `tools/fetch-vlm` fetches
  `llama-b13040-bin-ubuntu-vulkan-x64.tar.gz` there (pinned sha256 in `models/MODELS.md`); the
  installer checks it like the macOS archive and installs the whole `llama-b13040/` directory
  (its `.so` siblings find each other through `RUNPATH $ORIGIN`, so no `LD_LIBRARY_PATH`).
  `ldd` must resolve every library of llama-server and of each ggml backend to the directory or
  the system (`libvulkan1`, `libgomp1`, `libssl3`); `vlm.gpu_layers` offloads to the GPU through
  Vulkan. Check the GPU with `vulkaninfo --summary`.
- **Linkage**: `dd-daemon` must load only system libraries (`ldd`); ONNX Runtime is linked
  statically like on macOS, except in a CUDA build, which loads it from `<data dir>/lib/cuda`.
- **Stop**: `KillMode=mixed` sends SIGTERM to the server only (it stops its children in order)
  and `TimeoutStopSec=30` matches the server's 25 s shutdown budget.

```sh
# once, as an admin (packages, data partition, lingering, no sleep, ufw, Tailscale):
sudo deploy/linux/bootstrap-root.sh --user <service-user> --data-uuid <partition-uuid>
# as the service user, logged in over ssh (not sudo -u: the user manager needs the session):
uv run --project tools/fetch-vlm python tools/fetch-vlm/fetch.py     # optional: captions
deploy/linux/install.sh --require-mount /srv/doggodash \
  --server-config ~/doggodash-config/server.yaml --cameras ~/doggodash-config/cameras.yaml
systemctl --user status doggodash-server
journalctl --user -u doggodash-server -f
```

`deploy/linux/install.sh --help` lists every option; they mirror `install.sh` (`--node`,
`--model`, `--audio-model`, `--embed-model`, `--vlm-server`, `--vlm-model`, `--vlm-mmproj`,
`--skip-build`, `--ntfy*`, `--gemini-key-file`, `--render-only DIR`), plus `--require-mount`,
`--go2rtc-archive FILE` and `--cuda` / `--cuda-libs DIR` (NVIDIA GPU, below). It checks the same hashes before building, builds with pnpm and cargo,
installs go2rtc (`deploy/install-go2rtc.sh --dest <data dir>/bin/go2rtc`, the pinned
`go2rtc_linux_amd64.tar.gz`), the daemon, the models and llama.cpp into the data dir, renders
the units into `<data dir>/deploy/` and `~/.config/systemd/user/`, then `daemon-reload`,
`enable` and `restart` (a re-run upgrades in place). The ntfy token (`--ntfy-token-file`) goes
to `<data dir>/secrets/ntfy-token.env` (mode 600), the server unit's `EnvironmentFile`, never
into the unit. With `--ntfy`, disable the apt package's system service so only one ntfy runs:
`sudo systemctl disable --now ntfy`. `deploy/linux/uninstall.sh` stops and removes the units
and keeps everything else.

### NVIDIA GPU (CUDA)

`dd-daemon` can run all its models (RF-DETR with the small-dog tile pass, DINOv2-S, RTMPose and
YAMNet) on ONNX Runtime's CUDA execution provider. Like CoreML it starts on the CPU, builds the
CUDA sessions (about 1 s each, in the background for the detector) and swaps them in; a CUDA
failure is never silent: the health page shows `CPU (CUDA failed: <reason>)` for the detector
and `on CPU (<reason>)` for the others, and the CPU keeps running.

The build that ort (the Rust crate) downloads is CUDA 13, and CUDA 13 and cuDNN 9.11+ dropped
Pascal GPUs (GTX 10xx, compute capability 6.x). So a CUDA build of `dd-daemon`
(`cargo build --release -p dd-daemon --features cuda`) does not link ONNX Runtime: it loads
Microsoft's CUDA 12 build of the same version (1.31.0) at run time, with the CUDA 12.9 libraries
and cuDNN 9.10.2.21 from NVIDIA's PyPI wheels. `tools/fetch-cuda` downloads those (pinned by
sha256, resumable, `--limit-rate` for a link shared with the cameras) and extracts the ~3 GB of
`.so` files with a `MANIFEST.sha256`; the installer checks the manifest against
`CUDA_LIBS_MANIFEST_SHA256` (`deploy/lib/common.sh`, `models/MODELS.md`) and every file against
the manifest, and installs them into `<data dir>/lib/cuda` (`analytics.cuda.lib_dir`). The
daemon loads them from there itself (no `LD_LIBRARY_PATH`, which ffmpeg would inherit). It needs
only the NVIDIA driver (580 or later for CUDA 12.9), no CUDA toolkit and no sudo. The NVIDIA
libraries are under NVIDIA's licences (CUDA Toolkit EULA, cuDNN SLA): they are downloaded onto
the host by the user, never stored in or shipped with this repository.

```sh
# as the service user (about 1.6 GB of downloads, a few minutes at 3.5 MB/s):
uv run --project tools/fetch-cuda python tools/fetch-cuda/fetch.py --limit-rate 3500k
# in the server config (analytics:), then install; a re-run keeps the cuda build by itself:
#   execution_provider: cuda
#   embed_ep: cuda
#   main_hwaccel: cuda          # optional: NVDEC for the 2K main streams (halves their decode CPU)
deploy/linux/install.sh --require-mount /srv/doggodash --cuda-libs models/cuda/lib \
  --server-config ~/doggodash-config/server.yaml --cameras ~/doggodash-config/cameras.yaml
```

`analytics.cuda.mem_limit_mb` (default 1024) caps each session's GPU memory arena; measured on a
GTX 1050 Ti (4 GB) with two cameras, the small-dog pass and all four models: about 0.65 GB of
VRAM, 1.1 GB with NVDEC main stream decoding. Check a build against the models without the
service: `cargo run --release -p dd-vision --features cuda --example ep-check -- --ep cuda
--cuda-lib-dir <data dir>/lib/cuda <data dir>/models/*.onnx` (CPU vs CUDA time and the largest
output difference); `DD_TEST_CUDA=1` runs the CUDA hot-swap test of `crates/dd-vision/tests/rfdetr.rs`.

**HTTPS over Tailscale**: set `http.host: 127.0.0.1` (only `tailscale serve` and local clients
reach the app), keep `trust_proxy_loopback: true`, then
`tailscale serve --bg --https=443 http://127.0.0.1:8080` and add
`https://<host>.<tailnet>.ts.net` to `http.public_origins`. WebRTC media goes straight to
go2rtc on `:8555` over the tailnet (`bootstrap-root.sh` allows `tailscale0` in ufw); put the
host's Tailscale address in `go2rtc.webrtc_candidates` as `<tailscale-ip>:8555`. Alerts:
`tailscale serve --bg --https=8443 http://127.0.0.1:2586` as on macOS.

## Vision daemon (dd-daemon)

`dd-daemon` (phase 2, `crates/dd-daemon`) reads each camera's substream from go2rtc's loopback
RTSP, runs RF-DETR N and reports tracks to the server. It has no plist: the server starts it
as a child with `--config <data dir>/run/dd-daemon.json` (0600, no secrets), checks
`/v1/health` every 10 s and restarts it after 3 misses, and stops it on shutdown. If the server
dies, the daemon notices within a second and exits.

- **Install**: `install.sh` installs the release build as `<data dir>/bin/dd-daemon` (0755)
  and the model as `<data dir>/models/rfdetr-n.onnx` (0644), the server's defaults for
  `analytics.binary` and `analytics.model`. The model must have the sha256 `RFDETR_N_SHA256`
  (`models/MODELS.md`); a mismatch is refused before the build starts and nothing is written.
  Both files are copied next to their destination and renamed into place, so a running daemon
  keeps its old files until the reload restarts it. If the server config points
  `analytics.binary` or `analytics.model` elsewhere, keep those files up to date yourself.
- **Bark detection (phase 3)**: the daemon also listens to each camera's audio, on the go2rtc
  stream the recorder already holds (`?audio`, so no extra camera session), and scores it with
  YAMNet on the CPU. `install.sh` installs `models/yamnet.onnx` (or `--audio-model FILE`) as
  `<data dir>/models/yamnet.onnx` (0644), the default `analytics.audio_model`, the same way as
  the RF-DETR model: the sha256 must be `YAMNET_SHA256` (`models/MODELS.md`, and
  `audio_model_sha256` in the example config), a mismatch is refused before the build, and an
  installed file with the right hash needs no source. Unlike RF-DETR it is optional: when it is
  missing `install.sh` warns and goes on, and the health page shows each camera's audio as
  `no_model` until it is installed (re-run `install.sh`). `--audio-model` makes a missing file
  an error. For two cameras the audio path costs about 2–3 % of one core, mostly the two ffmpeg
  audio readers; YAMNet runs only on windows that pass the energy/flux gate (Phase 3 status in
  `docs/implementation_plan.md`).
- **Dog identity (phase 4)**: the daemon embeds crops of dog tracks with DINOv2-S on the CPU
  (`analytics.embedder: dinov2`, the default), from the frames it already decodes: no extra
  camera session or go2rtc consumer. `install.sh` installs `models/dinov2-s.onnx` (or
  `--embed-model FILE`) as `<data dir>/models/dinov2-s.onnx` (0644), the default
  `analytics.embed_model`, exactly like the YAMNet model: the sha256 must be `DINOV2_S_SHA256`
  (`models/MODELS.md`, and `embed_model_sha256` in the example config), a mismatch is refused
  before the build, a missing file is a warning (an error with `--embed-model`) and the health
  page shows the embedder as `no_model` until it is installed. The crop JPEGs (about 10 KB
  each) go to `<data dir>/analytics/crops/<camera>/<day>/` (directories 0700, files 0600);
  unlabelled ones are pruned with the track samples, labelled ones are kept. Labelling and
  evaluation are described in `docs/identity.md`; the measured cost is in
  `apps/server/test/real/results-phase4.md`.
- **Linkage**: only the binary is installed, so `install.sh` refuses a build that loads a
  library macOS does not ship (`otool -L`). The release build links ONNX Runtime statically
  (ort's `download-binaries` feature): `otool -L` lists only `/usr/lib` libraries and the
  Foundation, CoreFoundation and CoreML frameworks, so there is no dylib to ship. The first
  `cargo build` downloads the prebuilt ONNX Runtime (about 80 MB) into
  `~/Library/Caches/ort.pyke.io`; later builds reuse it.
- **Token**: the server makes a new random token for every daemon start and passes it only in
  the child's environment, never on a command line or in a file. The daemon listens on
  `127.0.0.1:1986` (`analytics.port`) and refuses requests without the token or with an
  `Origin` header.
- **State** in `<data dir>/analytics/`: `spool/` keeps messages until the server has stored
  them, so nothing is lost while the server restarts (over the `spoolMaxMb` setting, 256 MB by
  default, only per-second track samples are dropped; spool files older than 7 days are deleted);
  `coreml-cache/` holds the compiled CoreML model, about 483 MB per model. Track thumbnails are
  in `<data dir>/thumbnails/`.
- **Start-up**: the daemon analyses on the CPU at once and switches to CoreML when it is
  compiled: about 32 s on the first start with a new model or ort version, about 6 s after
  that. Memory peaks at about 1.8 GB during that start (about 2 GB while compiling) and settles
  at about 0.7 GB for two cameras. Sizing is in `docs/host.md`.
- **Logs**: the daemon's output is in `server.log`, tagged `"child":"dd-daemon"`.
- **Health page, Analytics card**: `degraded` means the binary or the model is missing (run
  `install.sh`); `error` with `model hash mismatch` means another model file is in place
  (reinstall it). A camera's audio `no_model` means the YAMNet file is missing or has another
  sha256 (the reason says which); vision keeps running. The same holds for the embedder
  (`no_model`: no `dinov2-s.onnx`; `error`: another sha256): tracks then stay unidentified. A daemon from another commit than the server may speak another protocol
  version and is refused; `install.sh` always installs both from the same checkout.

## Upgrade

```sh
git pull
deploy/install.sh            # pnpm install, builds (web, server, dd-daemon), reload both agents
```

For a server-only restart without rebuilding: `launchctl kickstart -k
gui/$(id -u)/com.doggodash.server` (restarts dd-daemon too). The server backs up the database
before applying pending migrations (`<data dir>/backups/`). After a go2rtc version bump in
`install-go2rtc.sh`, run it before `install.sh`; the server warns at startup when the binary's
version differs. After an ort upgrade or a new model, the daemon's first start compiles CoreML
again (about 30 s on the CPU meanwhile) and deletes the old cache.

## Rollback

1. `git checkout <previous tag or commit>` and `deploy/install.sh`.
2. If the newer version migrated the database, stop the server
   (`launchctl bootout gui/$(id -u)/com.doggodash.server`), copy the pre-migration backup from
   `<data dir>/backups/` over the database file in `<data dir>/db/` (and remove its
   `-wal`/`-shm` files), then run `deploy/install.sh --skip-build` to load it again.
3. Rolling back to before phase 2: the analytics migration only added tables, so step 2 is
   optional. `bin/dd-daemon`, `models/`, `analytics/` and `thumbnails/` in the data dir are
   then unused; delete them by hand if wanted. Rolling back to before phase 4 is the same: the
   identity migration only added tables and two nullable columns; `analytics/crops/` and
   `models/dinov2-s.onnx` are then unused.

## Logs and rotation

`server.log` is written by the server itself (`DOGGODASH_LOG_FILE` in the plist) and reopened
when newsyslog renames it, so nothing has to be signalled. `server.out.log` and `ntfy.log` are
held open by launchd: after rotation they keep writing to the rotated name until the process
restarts. Both are small (startup output, warnings). Rotation runs hourly from the system's
newsyslog job: 10 MB x 5 per file, uncompressed.

## Uninstall

`deploy/uninstall.sh` stops and removes both agents (the server stops dd-daemon). Data, logs,
recordings, config, the go2rtc and dd-daemon binaries and the model stay; it prints where they
are.

## Self-test

`deploy/test.sh` (needs shellcheck: `brew install shellcheck` or `apt install shellcheck`) runs
shellcheck, renders every template into a temp dir with awkward paths and checks the output with
`plutil -lint` (macOS; skipped elsewhere). It renders the systemd units and checks their values,
the mount check, the stop timeout against `SHUTDOWN_TIMEOUT_MS`, that the server logs to the
journal and that no secret is in a unit (and runs `systemd-analyze verify` when it is there). It checks that the
RF-DETR, YAMNet and DINOv2-S model hashes are the same in `packages/shared`, `models/MODELS.md`
and the example config, that the YAMNet and DINOv2-S models are optional (a warning) unless
`--audio-model` / `--embed-model` names them, that a
model with another sha256 is refused and leaves nothing behind, that installs rename a new file
into place and are idempotent, and that the linkage check refuses non-system libraries (and
passes `target/release/dd-daemon` when it is built), with `otool` and with `ldd` fixtures, and
installs a stand-in llama.cpp archive both ways. Then it checks that a tampered go2rtc
archive is refused and installs the real release into the temp dir (`--offline` skips that
step; `GO2RTC_TEST_ARCHIVE=<file>` uses a local copy). It never calls launchctl or sudo.

For development, install go2rtc into the gitignored `.dev-data/bin/` that the dev config and
the integration tests use: `deploy/install-go2rtc.sh --dest .dev-data/bin/go2rtc`.
