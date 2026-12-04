# deploy

Install, upgrade and rollback for the Mac mini. Host preparation (power, auto-login, updates,
footage disk) is in `docs/host.md`; do that first.

launchd runs two LaunchAgents of the auto-login user:

| Label | Runs | Logs |
|---|---|---|
| `com.doggodash.server` | `node apps/server/dist/main.js`; the server starts and supervises go2rtc and one ffmpeg recorder per camera, so they have no plists of their own | `server.log` (written by the server), `server.out.log` (launchd stdout/stderr: startup errors, crashes) |
| `com.doggodash.ntfy` | `ntfy serve` for alerts (optional) | `ntfy.log` |

Nothing here contains host-specific values. `install.sh` fills the templates with your paths
and writes the results outside the repo.

| File | Purpose |
|---|---|
| `install-go2rtc.sh` | installs the pinned go2rtc release, verifying its sha256 |
| `install.sh` | builds the web app and server, renders and loads the LaunchAgents |
| `uninstall.sh` | stops and removes the LaunchAgents (keeps data, logs, recordings) |
| `test.sh` | self-test: shellcheck, rendering, plist lint, tampered-archive refusal |
| `launchd/*.plist.template` | LaunchAgent templates |
| `ntfy/server.yml.template` | ntfy config: loopback only, deny-all, no attachments or relay |
| `newsyslog.d/doggodash.conf.template` | rotation of the log files, 10 MB x 5 |

Defaults: data dir `~/Library/Application Support/DoggoDash` (database, backups, `run/`,
exports, `bin/go2rtc`), log dir `~/Library/Logs/DoggoDash`. The log dir is separate because
newsyslog cannot handle file names with spaces. Pass `--data-dir` / `--log-dir` to change them;
the data dir must match `data_dir` in the server config.

## Install

1. **Host checklist** in `docs/host.md` (auto-login user, no sleep, footage disk mounted).
2. **Tools**: Node 26 (`.node-version`), pnpm via `corepack enable`, `brew install ffmpeg`,
   and for alerts `brew install ntfy`.
3. **go2rtc**: `deploy/install-go2rtc.sh` installs v1.10.0 to
   `~/Library/Application Support/DoggoDash/bin/go2rtc` (the default `go2rtc.binary`). It
   downloads the release archive, refuses it unless the sha256 matches the pinned value,
   installs the binary 0755, clears the quarantine flag and prints `go2rtc -version`. Running
   it again is a no-op; `--force` reinstalls, `--dest` picks another path.
4. **Config**: copy `config/server.example.yaml` to `config/server.local.yaml` and
   `config/cameras.example.yaml` to `config/cameras.local.yaml`, fill them in, then
   `chmod 600 config/*.local.yaml`. Both are gitignored; the server refuses a cameras file
   that is not 0600.
5. **Install**: `deploy/install.sh --newsyslog` (add the ntfy options below if wanted). It
   checks Node 26 and the config file modes, runs `pnpm install --frozen-lockfile` and the web
   and server builds, renders everything into `<data dir>/deploy/`, copies the plists to
   `~/Library/LaunchAgents/` and loads them with `launchctl bootstrap gui/<uid>`. With
   `--newsyslog` it installs the rotation file into `/etc/newsyslog.d/` with sudo; without it
   it prints the command.
6. **First login**: on first start (no user yet) the server writes a one-time setup token to
   `<data dir>/run/setup-token` (0600; the log shows the path, never the token). Open the app
   and enter it to create the account; the file is deleted afterwards.
7. **HTTPS over Tailscale** (needed for push-to-talk, which browsers allow only in a secure
   context): `tailscale serve --bg --https=443 http://127.0.0.1:8080`, then add
   `https://<mac>.<tailnet>.ts.net` to `http.public_origins` in the server config.
8. **Verify**: `launchctl print gui/$(id -u)/com.doggodash.server | grep state`, the app's
   health page shows both cameras online and recording, and a new segment appears every
   minute.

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

## Upgrade

```sh
git pull
deploy/install.sh            # pnpm install, build, reload both agents
```

For a server-only restart without rebuilding: `launchctl kickstart -k
gui/$(id -u)/com.doggodash.server`. The server backs up the database before applying pending
migrations (`<data dir>/backups/`). After a go2rtc version bump in `install-go2rtc.sh`, run
it before `install.sh`; the server warns at startup when the binary's version differs.

## Rollback

1. `git checkout <previous tag or commit>` and `deploy/install.sh`.
2. If the newer version migrated the database, stop the server
   (`launchctl bootout gui/$(id -u)/com.doggodash.server`), copy the pre-migration backup from
   `<data dir>/backups/` over the database file in `<data dir>/db/` (and remove its
   `-wal`/`-shm` files), then run `deploy/install.sh --skip-build` to load it again.

## Logs and rotation

`server.log` is written by the server itself (`DOGGODASH_LOG_FILE` in the plist) and reopened
when newsyslog renames it, so nothing has to be signalled. `server.out.log` and `ntfy.log` are
held open by launchd: after rotation they keep writing to the rotated name until the process
restarts. Both are small (startup output, warnings). Rotation runs hourly from the system's
newsyslog job: 10 MB x 5 per file, uncompressed.

## Uninstall

`deploy/uninstall.sh` stops and removes both agents. Data, logs, recordings, config and the
go2rtc binary stay; it prints where they are.

## Self-test

`deploy/test.sh` (needs `brew install shellcheck`) runs shellcheck, renders every template into
a temp dir with awkward paths and checks the output with `plutil -lint`, checks that a
tampered go2rtc archive is refused, then installs the real release into the temp dir
(`--offline` skips that step; `GO2RTC_TEST_ARCHIVE=<file>` uses a local copy). It never calls
launchctl or sudo.

For development, install go2rtc into the gitignored `.dev-data/bin/` that the dev config and
the integration tests use: `deploy/install-go2rtc.sh --dest .dev-data/bin/go2rtc`.
