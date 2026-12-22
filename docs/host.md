# Host: the Mac mini as a 24/7 server (phase 0.5b)

Everything runs natively on one Apple Silicon Mac mini under launchd: go2rtc, the Node app, the
Rust analytics daemon and ffmpeg recorders. This checklist makes the Mac behave like a server:
it comes back on its own after a power cut, never sleeps, never restarts for updates by itself,
and has a dedicated disk for footage. Plan reference: `docs/implementation_plan.md`, phase 0.5b
and section 7 (user choices).

Fill in the blanks as you go and tick each item. For a Linux host instead, see
[Linux host (systemd)](#linux-host-systemd) at the end.

## Machine

| Item | Value |
|---|---|
| Model / chip / RAM | _fill in_ |
| macOS version | _fill in_ |
| Wired Ethernet or Wi-Fi | _fill in_ (prefer Ethernet to a Deco node) |
| LAN IP (DHCP reservation on the Deco) | _fill in_ |
| Footage disk (model, size, connection) | _fill in_ |
| UPS | _fill in_ (yes/no, model) |

## Checklist

### Power and sleep

- [ ] **Restart after power failure.** System Settings > Energy > "Start up automatically after a
      power failure", or `sudo pmset -a autorestart 1`.
- [ ] **Never sleep.** System Settings > Energy > "Prevent automatic sleeping when the display is
      off", or `sudo pmset -a sleep 0 disksleep 0 displaysleep 10`. Display sleep is fine;
      system and disk sleep are not.
- [ ] **Wake for network access** on: `sudo pmset -a womp 1`.
- [ ] Verify with `pmset -g` (expect `autorestart 1`, `sleep 0`, `disksleep 0`).
- [ ] Optional: a small UPS, so short cuts do not interrupt recording and long ones shut down
      cleanly.

### Login and services

- [ ] **Dedicated macOS user** for DoggoDash (standard, not admin) that owns the repo, config and
      footage directory.
- [ ] **Automatic login** for that user (System Settings > Users & Groups > Automatically log in
      as). Needed for LaunchAgents to start after a reboot. FileVault blocks automatic login;
      if FileVault stays on, run the services as LaunchDaemons instead and note that here.
      Decision: _fill in_.
- [ ] **launchd units with `KeepAlive`** for the Node app (and ntfy): `deploy/install.sh`
      writes them to `~/Library/LaunchAgents/` with `RunAtLoad` and `KeepAlive` true, logging to
      `~/Library/Logs/DoggoDash/`. The app supervises go2rtc, the ffmpeg recorders and the Rust
      daemon itself, so those have no plists. Check the pattern once: load a test agent with
      `launchctl bootstrap gui/$(id -u) <plist>`, kill its process, and see it restart.
- [ ] Secrets file (`config/cameras.local.yaml`) readable only by the service user (mode 600).

### Updates

- [ ] **No automatic restarts for macOS updates.** System Settings > General > Software Update >
      Automatic Updates: turn off "Install macOS updates" (and "Install application updates from
      the App Store"). Keep "Download new updates when available" and "Install Security
      Responses and system files" if you want them, and accept that the latter can still
      restart now and then.
- [ ] Note the update routine: update by hand, during the day, then check that all services came
      back (`launchctl list | grep doggodash`) and that both cameras record.

### Disk for footage

Expected footage: about 0.45 TB for 14 days of both main streams at the bitrates measured in
`docs/cameras.md`, and the plan budgets 0.6 to 1.5 TB including event clips kept for 90 days and
night or windy scenes with higher bitrate.

- [ ] **External SSD of 2 TB** (gives headroom over 1.5 TB and keeps the free-space guard far
      from triggering), on USB 3.2 Gen 2 or Thunderbolt. An SSD over an HDD: silent, no spin-down
      problems, and two continuous ~2 Mbit/s writers are trivial either way. Choice: _fill in_.
- [ ] **Format APFS** (Disk Utility > Erase > APFS, GUID partition map), named e.g.
      `DoggoDash`, mounted at `/Volumes/DoggoDash`. Not encrypted unless FileVault is on for the
      system too (an encrypted external volume needs unlocking after a reboot).
- [ ] Footage directory `/Volumes/DoggoDash/recordings`, owned by the service user.
- [ ] **Exclude it from Spotlight** (System Settings > Spotlight > Search Privacy) and from Time
      Machine.
- [ ] Check that the disk mounts on its own after a reboot without anyone logged in to Finder
      (`diskutil info /Volumes/DoggoDash`), and that the recorder refuses to start when the
      volume is missing instead of filling the internal disk (phase 1 requirement).

The data dir on the internal disk also holds the vision daemon's state: about 0.5 GB of
compiled CoreML model per model, a spool of at most 256 MB (the `spoolMaxMb` setting) and the
track thumbnails.

### Memory and CPU for the vision daemon (phase 2)

`dd-daemon` runs one RF-DETR N session for both cameras, next to the Node app, go2rtc and the
two recorders. Measured on the dev Mac (M4 Pro); the running figures are with the two synthetic
cameras of `pnpm fake-camera`, and the real-camera soak on the Mac mini is still to come:

| Situation | Time | Daemon memory |
|---|---|---|
| First start with a new model or ort version: CPU at once, CoreML compiled in the background | about 32 s until CoreML | peak about 2 GB while compiling (ps), settling at about 0.52 GB |
| Every later start (CoreML from its cache in `<data dir>/analytics/coreml-cache`) | about 6 s | peak about 0.9 GB (ps), settling at about 0.54 GB |
| Running on CoreML, two cameras | about 14 % of one core | steady about 0.52-0.54 GB, plus about 0.12 GB for its two ffmpeg decoders |

- [ ] **RAM.** Plan for the daemon's start peak of about 2 GB (steady state is about 0.65 GB with the decoders; the Health page's Memory is the current figure, not the peak) on top of everything else; it
      comes back with every server restart (upgrade, crash, reboot). 16 GB (the base M4 Mac
      mini) leaves ample headroom. On an 8 GB Mac, watch Memory Pressure in Activity Monitor
      while the server restarts; if it turns yellow or the Mac swaps, set
      `analytics.execution_provider: cpu` (no CoreML session: less memory, more CPU).
- [ ] **CPU.** CoreML takes about 17 ms per frame, so two cameras at 5 fps (10 fps on a camera
      while a dog is tracked) leave the CPU mostly idle. The CPU execution provider (fallback,
      or while CoreML compiles) took 57 ms per frame with 2 threads on the dev Mac; the server
      gives ONNX Runtime 4 threads (`intraThreads`) so two cameras at 5 fps keep up. Frames it
      cannot keep up with are dropped and counted on the health page.

### Remote access

- [ ] **Tailscale** installed (Mac App Store, or `brew install --cask tailscale`), logged in,
      set to start at login, key expiry disabled for this machine in the admin console.
      Remote viewing goes over Tailscale only; no ports are forwarded on the Deco.
- [ ] Tailscale IP / MagicDNS name: _fill in_.

### Software

- [ ] **Homebrew** installed.
- [ ] **Node 26 LTS** (matches `.node-version`; `brew install node@26` or fnm) and pnpm via
      corepack (`corepack enable`).
- [ ] **ffmpeg** (`brew install ffmpeg`); note the version: _fill in_.
- [ ] **go2rtc** (`brew install go2rtc`, or the `go2rtc_mac_arm64` binary from
      https://github.com/AlexxIT/go2rtc/releases into `/usr/local/bin`). Pin the version
      (plan: v1.10.0): _fill in_. Its API and RTSP bind to 127.0.0.1 only (phase 1 config).
- [ ] **Rust toolchain** via rustup (the repo's `rust-toolchain.toml` pins the version), needed
      to build the analytics daemon, and the Xcode command line tools (`xcode-select --install`;
      Homebrew installs them too) for the linker and `otool`.
- [ ] **RF-DETR N model** at `models/rfdetr-n.onnx` in the checkout (gitignored): export it as
      `models/MODELS.md` says or copy it from the dev Mac. `deploy/install.sh` checks its sha256
      and installs it into the data dir (`deploy/README.md`).
- [ ] **ntfy** for push notifications: either the hosted ntfy.sh with an unguessable topic, or a
      self-hosted server (`brew install ntfy`, on loopback behind `tailscale serve`, see
      `deploy/README.md`). Choice: _fill in_.

### Backups

Footage is not backed up (14-day rolling window, too large). Everything else is.

- [ ] **Time Machine** (or another backup) for the system disk, including the repo checkout,
      `config/cameras.local.yaml` and the SQLite database.
- [ ] **SQLite database backup** that is consistent while the app runs (Litestream or a nightly
      `sqlite3 <db> ".backup <file>"`). Phase 1 decides; note it here.
- [ ] Keep a copy of the Camera Account credentials in your password manager, not in a file
      next to the backup.

### Final check

- [ ] Pull the power cord, plug it back in: the Mac boots, logs in, mounts the footage disk,
      starts every service, and both cameras are recording again within a few minutes. Record
      the time it took: _fill in_.

## Linux host (systemd)

The same services run on a Linux machine (tested target: Ubuntu 26.04 on x86_64, 8 threads,
14 GB RAM, an NVIDIA GPU with 4 GB and the proprietary driver; no CUDA toolkit needed, the
CUDA runtime for the vision daemon is installed per user) as systemd
**user** units of a service user. Install steps are in `deploy/README.md` (Linux); this is the
host side. Fill in the blanks as you go, placeholders only in anything committed.

| Item | Value |
|---|---|
| Model / CPU / RAM / GPU | _fill in_ |
| Distribution and kernel | _fill in_ |
| NVIDIA driver version (`nvidia-smi`) | _fill in_ |
| Data partition (size, UUID from `lsblk -o NAME,UUID`) | _fill in_ (keep the UUID out of the repo) |

- [ ] **Service user**: a normal user (no sudo needed day to day) that owns the checkout.
- [ ] **Root bootstrap, once**: `sudo deploy/linux/bootstrap-root.sh --user <service-user>
      --data-uuid <partition-uuid>` (add `--lan-cidr <lan-cidr>` to limit ssh to the LAN). It
      installs the apt packages (ffmpeg, ntfy, vulkan-tools, build tools), adds the data
      partition to `/etc/fstab` (`nofail`) at `/srv/doggodash` and makes the bare mount point
      immutable so nothing can fill the root disk while the partition is missing, enables
      lingering for the user (its services start at boot without a login), ignores the lid and
      masks the sleep targets, enables ufw (ssh plus the tailnet) and installs Tailscale. Reboot
      once afterwards.
- [ ] **Data mount**: `findmnt /srv/doggodash` shows the partition after a reboot; the data dir
      (`/srv/doggodash/data`) and `recordings.dir` (e.g. `/srv/doggodash/recordings`, with
      `recordings.require_mount: /srv/doggodash`) are on it. Install with
      `--require-mount /srv/doggodash`, so the units wait for it.
- [ ] **Lingering**: `loginctl show-user <service-user> --property=Linger` says `yes`.
- [ ] **Tools as the service user**: Node 26 (`.node-version`; a Node 26 tarball or nvm, then pass
      `--node` if it is not on PATH), pnpm via `corepack enable`, Rust via rustup, shellcheck for
      `deploy/test.sh`. ffmpeg 8 and ntfy come from apt (`ffmpeg -version`: _fill in_).
- [ ] **GPU for captions**: `vulkaninfo --summary` lists the NVIDIA GPU (the driver's Vulkan
      ICD); llama.cpp's Vulkan build offloads `vlm.gpu_layers` to it. The 2B caption model and
      its projector fit in 4 GB. Without a GPU it runs on the CPU, slower.
- [ ] **Vision daemon on the GPU (CUDA)**: there is no CoreML on Linux; with an NVIDIA GPU
      install the CUDA runtime (`deploy/README.md`, NVIDIA GPU) and set
      `analytics.execution_provider: cuda` and `embed_ep: cuda`. The health page then shows
      `CUDA` for the detector, `on CUDA` for the embedder, pose model and audio tagger, and the
      small-dog main stream pass runs. Needs the proprietary driver only (580+; no toolkit).
      Pascal cards (GTX 10xx) work with the pinned CUDA 12 / cuDNN 9.10 stack, not with CUDA 13.
      Measured on a GTX 1050 Ti (4 GB) and a 4-core / 8-thread laptop CPU, ms per inference,
      CPU vs CUDA: RF-DETR N 430 vs 37, DINOv2-S 155 vs 14, RTMPose-m 61 vs 8, YAMNet 2.7 vs 1.1
      (outputs within 1e-4). Two cameras with the small-dog pass: dd-daemon about 0.7 of a core
      (3.3 cores on the CPU execution provider, without the small-dog pass), each 2K main stream
      decoder 0.33 of a core in software and 0.17 with `main_hwaccel: cuda` (NVDEC), each sub
      stream decoder 0.04; about 0.65 GB of VRAM (1.1 GB with NVDEC). Measure here: _fill in_.
- [ ] **Vision daemon on the CPU** (no NVIDIA GPU): RF-DETR runs on the CPU execution provider
      (the health page shows `CPU`), and the small-dog main stream pass stays off. Measure with
      both cameras (the health page's inference p95 and dropped frames) and note it: _fill in_.
- [ ] **Remote access**: `tailscale status` shows the host; key expiry disabled for it in the
      admin console. `tailscale serve --bg --https=443 http://127.0.0.1:8080` gives the app
      HTTPS on `https://<host>.<tailnet>.ts.net` (add that to `http.public_origins`, and set
      `http.host: 127.0.0.1`); `tailscale serve status` shows it. Tailscale name: _fill in_.
- [ ] **Updates**: unattended-upgrades installs security updates but must not reboot on its own
      (`Unattended-Upgrade::Automatic-Reboot "false"`, the default); reboot by hand and check
      that the units came back (`systemctl --user status doggodash-server`).
- [ ] **Logs**: the server logs to the journal (`journalctl --user -u doggodash-server`),
      redacted like `server.log` on macOS. Make the journal persistent if it is not
      (`/var/log/journal` exists) and cap it (`SystemMaxUse=` in `journald.conf`).
- [ ] **Backups**: as on macOS, everything but footage: the checkout, the config sources (the
      installer copies them into `<data dir>/config/`), the database backups in
      `<data dir>/backups/`.
- [ ] **Final check**: pull the power, power on: the host boots, mounts the data partition, the
      user manager starts the units without a login, and both cameras record again within a
      few minutes. Time it took: _fill in_.
