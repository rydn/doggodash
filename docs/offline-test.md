# Offline network test (phase 0.6)

Question: can the cameras run with **no internet access at all**, and keep working through a
cold reboot? If yes, the firewall policy is "cameras are LAN-only, WAN blocked permanently, WAN
opened briefly only for deliberate firmware updates". Plan reference:
`docs/implementation_plan.md`, phase 0.6.

What can go wrong without WAN: the camera may not rejoin Wi-Fi cleanly, may refuse RTSP or ONVIF
until it reaches the TP-Link cloud, or may lose its clock (it sets time by NTP from the
internet), which breaks segment timestamps and ONVIF time-based authentication.

Cameras: `garden-1` (`<garden-1-host>`) and `garden-2` (`<garden-2-host>`), see `docs/cameras.md`;
real hosts are in `config/cameras.local.yaml`. Router: `<router>` (a Deco mesh).

## Before you start

- [ ] DHCP reservations for both cameras are in place (`docs/cameras.md`), so a reboot cannot
      change their IPs.
- [ ] Baseline with WAN still allowed, from the repository root:

```sh
alias camera-probe='pnpm exec tsx tools/camera-probe/src/cli.ts'
camera-probe offline-check --dry-run      # what it will do, no network
camera-probe offline-check                # one round: RTSP OPTIONS + ONVIF clock, both cameras
```

`offline-check` comes from `tools/camera-probe` (see its README). Per camera it sends an RTSP
`OPTIONS` to port 554 and an ONVIF `GetSystemDateAndTime` to port 2020, and compares the camera
clock with the Mac's. It exits 0 when everything passed and 1 otherwise, and writes JSON to
`tools/camera-probe/out/<timestamp>-offline-check.json`. Options: `--repeat <n>`,
`--interval <s>` (default 30), `--max-drift <s>` (default 5), `--camera <id>`.

**Check the clock baseline first.** The `onvif` probe recorded both cameras about 545,600 s
(about 6.3 days) ahead of the Mac. The cause was the **Mac's** clock, not the cameras: `sntp
time.apple.com` and apple.com's `Date` header both showed the Mac 545,614 s behind, while the
cameras sync by NTP and were correct (time type NTP, time zone GMT-02:00). Turn on "Set time and
date automatically" on the Mac (or run `sudo sntp -sS time.apple.com`), re-run `offline-check`,
and record a near-zero baseline before blocking WAN, so any later drift is caused by the block.

| Camera | Baseline drift (s) | Time type | Time zone | Matches the Tapo app? |
|---|---|---|---|---|
| garden-1 | | | | |
| garden-2 | | | | |

## Block WAN for the cameras

The Deco app can block a device's internet access while it stays on the LAN:

1. Deco app > Clients (or Devices) > select the camera > turn off **Internet access** /
   **Block** (wording depends on the app version). Or put both cameras in a Parental Controls
   profile whose internet time is "off" all day.
2. If the Deco firmware has an **IoT network**, moving the cameras there is fine, but check that
   the Mac mini can still reach them (an isolated IoT network may block LAN traffic to other
   clients, which would break RTSP).
3. Write down which method you used: _fill in_.

Confirm the block works: the Tapo app on a phone that is **off** the home Wi-Fi (mobile data)
should show the cameras as offline, while `camera-probe offline-check` from the Mac still
passes.

## The test

- [ ] **Blocked, warm.** With WAN blocked, run
      `camera-probe offline-check --repeat 10 --interval 60` (10 minutes). Expect all OK.
- [ ] **Cold reboot.** Unplug both cameras' power for at least 30 seconds, plug back in. Wait
      about 2 minutes.
- [ ] **Rejoin.** Do the cameras appear in the Deco client list with the same IPs?
- [ ] **Streams.** `camera-probe offline-check` passes (RTSP and ONVIF up), and
      `camera-probe probe --camera garden-1 --duration 0` still shows H.264 + A-law on both
      streams (one short ffprobe per stream).
- [ ] **Clock.** Note the drift right after boot. Without NTP the camera may start from a stale
      or default date.
- [ ] **Long run.** Leave WAN blocked and run
      `camera-probe offline-check --repeat 48 --interval 1800` (24 hours) to see whether the
      clock drifts and whether RTSP stays up. Leave the Tapo app closed while it runs.

## Results

Date: _fill in_. Block method: _fill in_.

| Check | garden-1 | garden-2 |
|---|---|---|
| Rejoins Wi-Fi after cold reboot (same IP) | | |
| Time to RTSP up after power-on | | |
| RTSP OPTIONS OK while blocked | | |
| ONVIF OK while blocked | | |
| Clock drift right after reboot (s) | | |
| Clock drift after 24 h blocked (s) | | |
| Main/sub stream unchanged (codec, resolution) | | |
| Anything odd (LED, app, PTZ) | | |

## Decision (fill in)

- Firewall policy: _WAN blocked permanently / blocked with exceptions / not possible_.
- Clock: if the cameras drift without NTP, either allow NTP only (if the Deco supports that,
  which it usually does not per device), run an NTP server on the Mac mini and point the cameras
  at it via ONVIF `SetNTP` (if the firmware accepts it), or let the recorder timestamp segments
  from the Mac's clock and ignore the camera clock. Phase 1 already plans to timestamp from the
  host; record what was chosen.

## Temporarily allowing WAN (firmware updates)

Firmware is pinned (see `docs/cameras.md`, "Firmware"). To update on purpose:

1. Read the release notes first: https://www.tp-link.com/en/support/download/tapo-c530ws/
2. Unblock internet access for **one** camera in the Deco app.
3. Update it from the Tapo app; wait for it to reboot.
4. Re-block it immediately.
5. Run `camera-probe probe --camera <id>` and `camera-probe onvif --camera <id>` and compare with
   the committed fixtures in `spikes/camera-probe/fixtures/` (codec still H.264, audio still
   A-law, PTZ and presets still there). Only then update the second camera.
6. Update the firmware row in `docs/cameras.md`.

Also turn WAN back on briefly if you need the Tapo app's cloud features to change a setting
that is not reachable locally, then block it again.
