# Host: the Mac mini as a 24/7 server (phase 0.5b)

Everything runs natively on one Apple Silicon Mac mini under launchd: go2rtc, the Node app, the
Rust analytics daemon and ffmpeg recorders. This checklist makes the Mac behave like a server:
it comes back on its own after a power cut, never sleeps, never restarts for updates by itself,
and has a dedicated disk for footage. Plan reference: `docs/implementation_plan.md`, phase 0.5b
and section 7 (user choices).

Fill in the blanks as you go and tick each item.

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
- [ ] **launchd units with `KeepAlive`** for go2rtc, the Node app and the Rust daemon
      (`~/Library/LaunchAgents/*.plist` with `RunAtLoad` and `KeepAlive` true, logs to files
      under the footage disk or `~/Library/Logs/doggodash/`). The plists themselves come in
      phase 1; this item is only "the pattern works": load a test agent with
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
      to build the analytics daemon.
- [ ] **ntfy** for push notifications: either the hosted ntfy.sh with an unguessable topic, or a
      self-hosted server (`brew install ntfy`, bound to the Tailscale interface). Choice:
      _fill in_.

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
