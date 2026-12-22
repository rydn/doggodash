#!/usr/bin/env bash
# Installs the pinned go2rtc release for this host (macOS arm64/amd64, Linux amd64). The
# archive's sha256 is checked before anything is unpacked; a mismatch aborts and leaves the
# destination untouched.
#
# Usage: deploy/install-go2rtc.sh [--dest PATH] [--archive FILE] [--force]
#   --dest PATH     where the binary goes (default on macOS: the go2rtc.binary default of
#                   config/server.example.yaml; on Linux there is none: deploy/linux/install.sh
#                   passes <data dir>/bin/go2rtc). For development: --dest .dev-data/bin/go2rtc
#   --archive FILE  use an already downloaded go2rtc_<os>_<arch>.tar.gz instead of
#                   downloading it; it is verified the same way
#   --force         reinstall even if the destination already reports the pinned version
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
. "$DEPLOY_DIR/lib/common.sh"

GO2RTC_VERSION="1.10.0"
# sha256 of go2rtc_<os>_<arch>.tar.gz (GitHub's asset digests of the v1.10.0 release).
SHA256_ARM64="637090072bef360f373de716e5db8764f609282b871e2efaf942d2e5504fac2b"
SHA256_AMD64="a3beaa83b66c66f53e8558e345928486bc44c211723be4933db7606d36480d59"
SHA256_LINUX_AMD64="345d02a82ccd36028d98ef821cdc50cedabe919710c0d7506a86ed0e397d179b"
RELEASE_URL="https://github.com/AlexxIT/go2rtc/releases/download/v${GO2RTC_VERSION}"

dest=""
archive=""
force=0

usage() { sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
  --dest)
    [ $# -ge 2 ] || die "--dest needs a path"
    dest="$2"
    shift 2
    ;;
  --archive)
    [ $# -ge 2 ] || die "--archive needs a file"
    archive="$2"
    shift 2
    ;;
  --force)
    force=1
    shift
    ;;
  -h | --help)
    usage
    exit 0
    ;;
  *) die "unknown argument: $1 (see --help)" ;;
  esac
done

case "$DEPLOY_OS/$(uname -m)" in
Darwin/arm64)
  os=darwin arch=arm64
  expected="$SHA256_ARM64"
  ;;
Darwin/x86_64)
  os=darwin arch=amd64
  expected="$SHA256_AMD64"
  ;;
Linux/x86_64)
  os=linux arch=amd64
  expected="$SHA256_LINUX_AMD64"
  ;;
*) die "unsupported host: $DEPLOY_OS $(uname -m)" ;;
esac

if [ -z "$dest" ]; then
  [ "$os" = darwin ] || die "--dest is required on Linux (deploy/linux/install.sh passes it)"
  dest="$HOME/Library/Application Support/DoggoDash/bin/go2rtc"
fi
dest="$(abs_path "$dest")"
asset="go2rtc_${os}_${arch}.tar.gz"
member="go2rtc_${os}_${arch}"

installed_version() {
  [ -x "$1" ] || return 0
  { "$1" -version 2>/dev/null || true; } | sed -n '1s/^go2rtc version \([0-9][0-9.]*\).*/\1/p'
}

if [ "$force" -eq 0 ] && [ "$(installed_version "$dest")" = "$GO2RTC_VERSION" ]; then
  log "go2rtc $GO2RTC_VERSION already installed at $dest"
  "$dest" -version
  exit 0
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/go2rtc-install.XXXXXX")"
staged=""
trap 'rm -rf "$work"; [ -z "$staged" ] || rm -f "$staged"' EXIT

if [ -n "$archive" ]; then
  [ -f "$archive" ] || die "archive not found: $archive"
  cp "$archive" "$work/$asset"
else
  log "downloading $asset (v$GO2RTC_VERSION)"
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
    --output "$work/$asset" "$RELEASE_URL/$asset"
fi

if [ "$(sha256_of "$work/$asset")" != "$expected" ]; then
  die "sha256 mismatch for $asset: refusing to install (expected $expected)"
fi
log "sha256 ok"

mkdir -p "$work/unpacked"
tar -xzf "$work/$asset" -C "$work/unpacked" "$member" ||
  die "$asset does not contain $member"
[ -f "$work/unpacked/$member" ] || die "$asset does not contain $member"

mkdir -p "$(dirname "$dest")"
# Copy next to the destination, then rename, so a running go2rtc never sees a half file.
staged="$(dirname "$dest")/.go2rtc.install.$$"
install -m 0755 "$work/unpacked/$member" "$staged"
if [ "$os" = darwin ]; then xattr -d com.apple.quarantine "$staged" 2>/dev/null || true; fi
mv -f "$staged" "$dest"

version="$(installed_version "$dest")"
[ "$version" = "$GO2RTC_VERSION" ] ||
  die "installed binary reports version '${version:-none}', expected $GO2RTC_VERSION"
log "installed go2rtc to $dest"
"$dest" -version
