#!/usr/bin/env bash
# Self-test for the deploy scripts. Touches nothing outside a temp dir: no launchctl, no sudo,
# no cameras.
#   1. shellcheck on every script
#   2. install.sh --render-only: plists pass plutil -lint, values are XML-escaped, no
#      placeholder is left, newsyslog lines have the expected fields, token file handling
#   3. install-go2rtc.sh refuses a tampered archive and leaves the destination absent
#   4. install-go2rtc.sh installs the pinned release (downloaded, or the archive named by
#      GO2RTC_TEST_ARCHIVE) and is idempotent; skipped with --offline
#
# Usage: deploy/test.sh [--offline]
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
offline=0
[ "${1:-}" = "--offline" ] && offline=1

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}
ok() { printf 'ok   %s\n' "$*"; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/doggodash-deploy-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# 1. shellcheck
command -v shellcheck >/dev/null || fail "shellcheck not installed (brew install shellcheck)"
(cd "$DEPLOY_DIR" && shellcheck -x install-go2rtc.sh install.sh uninstall.sh test.sh lib/common.sh) ||
  fail "shellcheck"
ok "shellcheck"

# 2. rendering
out="$tmp/rendered"
printf 'tk_testtoken123\n' >"$tmp/token"
"$DEPLOY_DIR/install.sh" --render-only "$out" \
  --data-dir "$tmp/data dir & more" --log-dir "$tmp/logs" \
  --server-config "$tmp/conf/server.yaml" --cameras "$tmp/conf/cameras.yaml" \
  --node /opt/test/bin/node --ntfy --ntfy-bin /opt/test/bin/ntfy \
  --ntfy-base-url "https://doggodash.example.ts.net:8443" --ntfy-token-file "$tmp/token" 2>/dev/null ||
  fail "install.sh --render-only"
for f in com.doggodash.server.plist com.doggodash.ntfy.plist doggodash.conf server.yml; do
  [ -f "$out/$f" ] || fail "missing rendered $f"
  if grep -Eq '@[A-Z][A-Z0-9_]*@' "$out/$f"; then fail "placeholder left in $f"; fi
done
for p in "$out"/*.plist; do plutil -lint -s "$p" || fail "plutil -lint $(basename "$p")"; done
ok "plists pass plutil -lint"

workdir="$(plutil -extract WorkingDirectory raw "$out/com.doggodash.ntfy.plist")"
[ "$workdir" = "$tmp/data dir & more/ntfy" ] || fail "ntfy WorkingDirectory not escaped/round-tripped"
token="$(plutil -extract EnvironmentVariables.DOGGODASH_NTFY_TOKEN raw "$out/com.doggodash.server.plist")"
[ "$token" = "tk_testtoken123" ] || fail "ntfy token not in server plist"
[ "$(stat -f '%Lp' "$out/com.doggodash.server.plist")" = 600 ] || fail "plist with token is not 0600"
main="$(plutil -extract ProgramArguments.1 raw "$out/com.doggodash.server.plist")"
[ "$main" = "$(cd "$DEPLOY_DIR/.." && pwd)/apps/server/dist/main.js" ] || fail "server entry point"
ok "values round-trip through XML escaping; token file handled"

# the token must never be on a command line, and the plist is created 0600 (no readable window)
if grep -nE 'plutil[^|]*-(insert|replace)[^|]*(token|NTFY)' "$DEPLOY_DIR/install.sh"; then
  fail "install.sh passes the ntfy token to plutil on the command line"
fi
grep -q 'umask 077' "$DEPLOY_DIR/install.sh" || fail "install.sh does not use umask 077 for the token plist"
out2="$tmp/rendered-umask"
(umask 022 && "$DEPLOY_DIR/install.sh" --render-only "$out2" --data-dir "$tmp/d2" --log-dir "$tmp/l2" \
  --server-config "$tmp/conf/server.yaml" --cameras "$tmp/conf/cameras.yaml" --node /opt/test/bin/node \
  --ntfy-token-file "$tmp/token" 2>/dev/null) || fail "render with permissive umask"
[ "$(stat -f '%Lp' "$out2/com.doggodash.server.plist")" = 600 ] || fail "plist 0600 under umask 022"
ok "ntfy token never on argv; plist 0600 from creation"

grep -q '^listen-http: "127.0.0.1:2586"$' "$out/server.yml" || fail "ntfy must listen on loopback"
grep -q '^auth-default-access: "deny-all"$' "$out/server.yml" || fail "ntfy must deny by default"
ok "ntfy config loopback + deny-all"

entries=0
while read -r path owner _mode count size when flags extra; do
  case "$path" in '#'* | '') continue ;; esac
  [ -n "$flags" ] && [ -z "$extra" ] || fail "newsyslog entry does not have 7 fields"
  [ "$when" = "*" ] && [ "$flags" = BN ] || fail "newsyslog when/flags"
  case "$path" in "$tmp/logs/"*) ;; *) fail "newsyslog path outside the log dir" ;; esac
  [ "$owner" = "$(id -un):$(id -gn)" ] || fail "newsyslog owner"
  [ "$size" = 10240 ] && [ "$count" = 5 ] || fail "newsyslog size/count"
  entries=$((entries + 1))
done <"$out/doggodash.conf"
[ "$entries" -eq 3 ] || fail "expected 3 newsyslog entries, got $entries"
ok "newsyslog entries"

if "$DEPLOY_DIR/install.sh" --render-only "$tmp/r2" --log-dir "$tmp/log dir" 2>/dev/null; then
  fail "install.sh accepted a log dir with a space"
fi
if "$DEPLOY_DIR/install.sh" --render-only "$tmp/r3" --data-dir "$tmp/a\"b" 2>/dev/null; then
  fail "install.sh accepted a path with a quote"
fi
ok "unsafe paths refused"

# 3. tampered archive
case "$(uname -m)" in arm64) member=go2rtc_darwin_arm64 ;; *) member=go2rtc_darwin_amd64 ;; esac
mkdir -p "$tmp/fake"
printf '#!/bin/sh\necho "go2rtc version 1.10.0 (fake)"\n' >"$tmp/fake/$member"
chmod +x "$tmp/fake/$member"
tar -czf "$tmp/$member.tar.gz" -C "$tmp/fake" "$member"
if "$DEPLOY_DIR/install-go2rtc.sh" --archive "$tmp/$member.tar.gz" --dest "$tmp/bad/go2rtc" 2>/dev/null; then
  fail "install-go2rtc.sh accepted a tampered archive"
fi
[ ! -e "$tmp/bad/go2rtc" ] || fail "tampered binary was installed"
[ -z "$(ls -A "$tmp/bad" 2>/dev/null)" ] || fail "tampered install left files behind"
ok "tampered archive refused"

# 4. real install
if [ "$offline" -eq 1 ]; then
  printf 'skip real go2rtc install (--offline)\n'
  exit 0
fi
args=(--dest "$tmp/bin/go2rtc")
[ -n "${GO2RTC_TEST_ARCHIVE:-}" ] && args+=(--archive "$GO2RTC_TEST_ARCHIVE")
"$DEPLOY_DIR/install-go2rtc.sh" "${args[@]}" >/dev/null 2>&1 || fail "install-go2rtc.sh"
grep -q '^go2rtc version 1\.10\.0 ' <<<"$("$tmp/bin/go2rtc" -version)" || fail "installed version"
[ "$(stat -f '%Lp' "$tmp/bin/go2rtc")" = 755 ] || fail "binary mode"
again="$("$DEPLOY_DIR/install-go2rtc.sh" "${args[@]}" 2>&1)" || fail "second run"
case "$again" in *"already installed"*) ;; *) fail "second run was not a no-op" ;; esac
ok "go2rtc 1.10.0 installed, sha256 verified, idempotent"
