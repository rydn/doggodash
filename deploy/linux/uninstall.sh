#!/usr/bin/env bash
# Stops and removes the DoggoDash systemd user units (deploy/linux/install.sh). Data, recordings,
# config copies, secrets, the go2rtc, dd-daemon and llama.cpp binaries and the models are left
# in place; where they are is printed. The journal keeps the logs until it rotates them.
#
# Usage: deploy/linux/uninstall.sh [--data-dir DIR]
set -euo pipefail

LINUX_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_OS=Linux
# shellcheck source-path=SCRIPTDIR source=../lib/common.sh
. "$LINUX_DIR/../lib/common.sh"

data_dir="/srv/doggodash/data"

while [ $# -gt 0 ]; do
  case "$1" in
  --data-dir)
    [ $# -ge 2 ] || die "--data-dir needs a value"
    data_dir="$2"
    shift 2
    ;;
  -h | --help)
    sed -n '2,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *) die "unknown argument: $1 (see --help)" ;;
  esac
done
data_dir="$(abs_path "$data_dir")"

[ "$(id -u)" -ne 0 ] || die "run as the DoggoDash service user, not root"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
for unit in doggodash-server.service doggodash-ntfy.service; do
  if systemctl --user is-active --quiet "$unit" 2>/dev/null ||
    systemctl --user is-enabled --quiet "$unit" 2>/dev/null; then
    # The server stops its recorders, dd-daemon and go2rtc on SIGTERM.
    systemctl --user disable --now "$unit" || true
    log "stopped $unit"
  fi
  if [ -f "$units/$unit" ]; then
    rm -f "$units/$unit"
    log "removed $units/$unit"
  fi
done
systemctl --user daemon-reload 2>/dev/null || true

log "left in place (remove by hand if wanted):"
log "  data dir:   $data_dir (database, backups, config copies, secrets, binaries, models)"
log "  logs:       journalctl --user -u doggodash-server (rotated by journald)"
log "  recordings: the recordings.dir of the server config"
