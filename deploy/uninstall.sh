#!/usr/bin/env bash
# Stops and removes the DoggoDash LaunchAgents. Data, recordings, logs, config, the go2rtc and
# dd-daemon binaries and the model are left in place; where they are is printed.
#
# Usage: deploy/uninstall.sh [--data-dir DIR] [--log-dir DIR]
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
. "$DEPLOY_DIR/lib/common.sh"

data_dir="$HOME/Library/Application Support/DoggoDash"
log_dir="$HOME/Library/Logs/DoggoDash"

while [ $# -gt 0 ]; do
  case "$1" in
  --data-dir)
    [ $# -ge 2 ] || die "--data-dir needs a value"
    data_dir="$2"
    shift 2
    ;;
  --log-dir)
    [ $# -ge 2 ] || die "--log-dir needs a value"
    log_dir="$2"
    shift 2
    ;;
  -h | --help)
    sed -n '2,5p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *) die "unknown argument: $1 (see --help)" ;;
  esac
done
data_dir="$(abs_path "$data_dir")"
log_dir="$(abs_path "$log_dir")"

uid="$(id -u)"
for label in com.doggodash.server com.doggodash.ntfy; do
  plist="$HOME/Library/LaunchAgents/$label.plist"
  if launchctl print "gui/$uid/$label" >/dev/null 2>&1; then
    # The server stops its recorders, dd-daemon and go2rtc on SIGTERM.
    launchctl bootout "gui/$uid/$label" || true
    log "stopped $label"
  fi
  if [ -f "$plist" ]; then
    rm -f "$plist"
    log "removed $plist"
  fi
done

log "left in place (remove by hand if wanted):"
log "  data dir:     $data_dir (database, backups, go2rtc, dd-daemon, model, thumbnails)"
log "  logs:         $log_dir"
if [ -f /etc/newsyslog.d/doggodash.conf ]; then
  log "  log rotation: sudo rm /etc/newsyslog.d/doggodash.conf"
fi
log "  recordings:   the recordings.dir of the server config"
