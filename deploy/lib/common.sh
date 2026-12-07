# shellcheck shell=bash
# Helpers shared by the deploy scripts. Sourced, never run. Written for the bash 3.2 that
# ships with macOS (no associative arrays, no mapfile, no ${var,,}).

# Bash 5.2 treats "&" in ${var//pattern/replacement} as the matched text; turn that off so
# replacements are literal on every bash version.
shopt -u patsub_replacement 2>/dev/null || true

log() { printf '%s\n' "$*" >&2; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

# Expands a leading "~/" (or a lone "~") to $HOME. Other paths are returned unchanged.
expand_home() {
  local tilde="~"
  if [ "$1" = "$tilde" ]; then
    printf '%s\n' "$HOME"
  elif [ "${1#"$tilde"/}" != "$1" ]; then
    printf '%s/%s\n' "$HOME" "${1#"$tilde"/}"
  else
    printf '%s\n' "$1"
  fi
}

# Absolute form of a path whose parent may not exist yet (no symlink resolution).
abs_path() {
  local p
  p="$(expand_home "$1")"
  case "$p" in
  /*) printf '%s\n' "$p" ;;
  *) printf '%s/%s\n' "$PWD" "${p#./}" ;;
  esac
}

# Paths end up in XML, YAML and newsyslog files: refuse characters that would need quoting
# rules we do not want to depend on.
check_path_chars() {
  local name="$1" value="$2"
  case "$value" in
  *'"'* | *"'"* | *\\* | *'$'* | *'`'* | *$'\n'* | *$'\t'*)
    die "$name contains a quote, backslash, dollar, backtick, tab or newline"
    ;;
  esac
}

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  printf '%s' "$s"
}

# render_template <template> <output> <format> KEY=VALUE...
# Replaces every @KEY@ in the template. format "xml" XML-escapes values; "raw" inserts them as
# they are (callers validate with check_path_chars). Fails if a placeholder is left over.
render_template() {
  local template="$1" output="$2" format="$3" content pair key value
  shift 3
  [ -f "$template" ] || die "template not found: $template"
  content="$(cat "$template")"
  for pair in "$@"; do
    key="${pair%%=*}"
    value="${pair#*=}"
    if [ "$format" = xml ]; then value="$(xml_escape "$value")"; fi
    content="${content//@${key}@/$value}"
  done
  if printf '%s' "$content" | grep -Eq '@[A-Z][A-Z0-9_]*@'; then
    die "unfilled placeholder in $(basename "$template")"
  fi
  printf '%s\n' "$content" >"$output"
}

# Major version of a node binary, or empty if it cannot be run.
node_major() {
  "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true
}

# sha256 of a file as 64 lowercase hex digits (read from stdin, so no name escaping).
sha256_of() {
  shasum -a 256 <"$1" | awk '{ print $1 }'
}

# install_file <src> <dest> <mode> [sha256]
# Copies src to a temporary name next to dest and renames it over dest: a running process
# keeps its old file and nothing ever sees a half-written one. With a sha256, src must have
# that hash before anything is written, and so must the copy; otherwise dest stays untouched.
# A dest that already holds the same bytes is left in place.
install_file() {
  local src="$1" dest="$2" mode="$3" sha="${4:-}" staged
  [ -f "$src" ] || die "not found: $src"
  if [ -n "$sha" ] && [ "$(sha256_of "$src")" != "$sha" ]; then
    die "sha256 mismatch for $src: refusing to install it (expected $sha)"
  fi
  if [ -f "$dest" ] && cmp -s "$src" "$dest"; then
    chmod "$mode" "$dest"
    log "up to date: $dest"
    return 0
  fi
  staged="$(dirname "$dest")/.$(basename "$dest").install.$$"
  (
    trap 'rm -f "$staged"' EXIT
    install -m "$mode" "$src" "$staged" &&
      { [ -z "$sha" ] || [ "$(sha256_of "$staged")" = "$sha" ]; } &&
      mv -f "$staged" "$dest"
  ) || die "could not install $dest"
  log "installed $dest"
}

# install_secret_file <src> <dest>: copy a one-line secret (an API key) to dest with mode 0600 in a
# 0700 directory. Surrounding whitespace is dropped; the value must be printable ASCII without
# spaces. It is never printed, never passed on a command line, and written through a staged file
# created under umask 077 and renamed into place (no readable window).
install_secret_file() {
  local src="$1" dest="$2" value staged
  [ -f "$src" ] || die "secret file not found: $src"
  value="$(tr -d '[:space:]' <"$src")"
  [ -n "$value" ] || die "secret file is empty: $src"
  LC_ALL=C grep -q '^[!-~]*$' <<<"$value" || die "secret file holds characters other than printable ASCII: $src"
  [ "${#value}" -le 200 ] || die "secret file is too long: $src"
  (umask 077 && mkdir -p "$(dirname "$dest")")
  chmod 700 "$(dirname "$dest")"
  staged="$(dirname "$dest")/.$(basename "$dest").install.$$"
  (
    trap 'rm -f "$staged"' EXIT
    umask 077
    printf '%s\n' "$value" >"$staged" && chmod 600 "$staged" && mv -f "$staged" "$dest"
  ) || die "could not install $dest"
  log "installed $dest (mode 600)"
}

# shared_sha256 <repo> <NAME>: the 64-hex constant NAME from packages/shared/src/server-config.ts,
# on one line or, as the formatter wraps a long one, with the value on the next line.
shared_sha256() {
  local file="$1/packages/shared/src/server-config.ts" name="$2" sha
  sha="$(sed -n -e "s/^export const $name = \"\([0-9a-f]\{64\}\)\";\$/\1/p" \
    -e "/^export const $name =\$/{n;s/^  \"\([0-9a-f]\{64\}\)\";\$/\1/p;}" "$file" 2>/dev/null || true)"
  case "$sha" in
  "" | *[!0-9a-f]*) die "cannot read $name from $file" ;;
  esac
  printf '%s\n' "$sha"
}

# rfdetr_n_sha256 <repo>: RFDETR_N_SHA256 from packages/shared, the hash the server expects of
# analytics.model by default (the same value as models/MODELS.md and the example config).
rfdetr_n_sha256() { shared_sha256 "$1" RFDETR_N_SHA256; }

# yamnet_sha256 <repo>: YAMNET_SHA256 from packages/shared, the hash the server expects of
# analytics.audio_model by default (the same value as models/MODELS.md and the example config).
yamnet_sha256() { shared_sha256 "$1" YAMNET_SHA256; }

# dinov2_s_sha256 <repo>: DINOV2_S_SHA256 from packages/shared, the hash the server expects of
# analytics.embed_model by default (the same value as models/MODELS.md and the example config).
dinov2_s_sha256() { shared_sha256 "$1" DINOV2_S_SHA256; }

# rtmpose_sha256 <repo>: RTMPOSE_M_AP10K_SHA256 from packages/shared, the hash the server expects
# of the pose model (models/rtmpose-m-ap10k.onnx, written by tools/export-rtmpose) by default
# (the same value as models/MODELS.md and the example config).
rtmpose_sha256() { shared_sha256 "$1" RTMPOSE_M_AP10K_SHA256; }

# The llama.cpp build that runs the VLM (llama-server, MIT, macOS arm64 with Metal), as pinned
# in tools/fetch-vlm/fetch.py (its tests check that the two agree) and models/MODELS.md.
# LLAMA_CPP_ARCHIVE_SHA256 is the sha256 of llama-<tag>-bin-macos-arm64.tar.gz.
# shellcheck disable=SC2034 # used by the scripts that source this file
LLAMA_CPP_TAG="b13040"
# shellcheck disable=SC2034
LLAMA_CPP_ARCHIVE_SHA256="49ea891c8a91bafe9146efdeb2f974cd9c3531d0ea8612a87270cee893c3b01e"

# The VLM files install.sh puts under <data dir>/models/vlm/ (Qwen3-VL-2B-Instruct GGUF Q4_K_M and
# its F16 projector, written by tools/fetch-vlm; models/MODELS.md). The server checks the same
# hashes by default (vlm.model_sha256 / vlm.mmproj_sha256 default to QWEN3_VL_2B_Q4_K_M_SHA256 and
# QWEN3_VL_2B_MMPROJ_F16_SHA256 in packages/shared; deploy/test.sh checks they agree).
# shellcheck disable=SC2034
VLM_MODEL_SHA256="089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae"
# shellcheck disable=SC2034
VLM_MMPROJ_SHA256="c3d5afbef5287953acd57b4043d2269456e5761a4eaccb3b71b062996970aea5"

# check_bundle_linkage <dir> <binary name>: fails unless every library <dir>/<binary> loads ships
# with macOS or sits in <dir> itself (@rpath/@loader_path/@executable_path, LC_RPATH
# @loader_path), so the llama.cpp build cannot pick up a Homebrew library at run time.
check_bundle_linkage() {
  local dir="$1" bin="$2" out lib name bad=""
  out="$(otool -L "$dir/$bin" 2>/dev/null)" ||
    die "otool -L failed for $bin (Xcode command line tools: xcode-select --install)"
  out="$(printf '%s\n' "$out" |
    sed -n 's/^[[:space:]]\{1,\}\(.*[^[:space:]]\) (compatibility version .*/\1/p')"
  [ -n "$out" ] || die "otool -L lists no libraries for $bin"
  while IFS= read -r lib; do
    case "$lib" in
    /usr/lib/* | /System/Library/*) ;;
    @rpath/* | @loader_path/* | @executable_path/*)
      name="${lib#*/}"
      case "$name" in
      */*) bad="$bad $lib" ;;
      *) [ -e "$dir/$name" ] || bad="$bad $lib" ;;
      esac
      ;;
    *) bad="$bad $lib" ;;
    esac
  done <<<"$out"
  [ -z "$bad" ] || die "$bin loads libraries that are neither in macOS nor next to it:$bad"
}

# install_llama_cpp <archive> <bin dir>
# Installs the whole llama-<tag> directory of the pinned llama.cpp release archive (llama-server
# needs its sibling dylibs) as <bin dir>/llama-<tag>/ and points <bin dir>/llama-server (the
# server's default vlm.server_binary) at it. The archive must have LLAMA_CPP_ARCHIVE_SHA256, the
# binary must report the pinned build and load only macOS libraries or its siblings; otherwise
# nothing changes. An install of the same archive is left in place.
install_llama_cpp() {
  local archive="$1" bin="$2" tag="$LLAMA_CPP_TAG" staged dest version
  dest="$bin/llama-$tag"
  if [ -f "$dest/.archive-sha256" ] && [ "$(cat "$dest/.archive-sha256")" = "$LLAMA_CPP_ARCHIVE_SHA256" ] &&
    [ -x "$dest/llama-server" ] && [ "$(readlink "$bin/llama-server" 2>/dev/null)" = "llama-$tag/llama-server" ]; then
    log "up to date: $dest"
    return 0
  fi
  [ -f "$archive" ] || die "not found: $archive"
  [ "$(sha256_of "$archive")" = "$LLAMA_CPP_ARCHIVE_SHA256" ] ||
    die "sha256 mismatch for $archive: refusing to install it (expected LLAMA_CPP_ARCHIVE_SHA256 $LLAMA_CPP_ARCHIVE_SHA256)"
  staged="$bin/.llama-install.$$"
  rm -rf "$staged"
  mkdir -p "$staged"
  (
    trap 'rm -rf "$staged"' EXIT
    tar -xzf "$archive" -C "$staged" || die "cannot unpack $archive"
    [ -x "$staged/llama-$tag/llama-server" ] || die "$archive has no llama-$tag/llama-server"
    check_bundle_linkage "$staged/llama-$tag" llama-server
    version="$("$staged/llama-$tag/llama-server" --version 2>&1 || true)"
    case "$version" in
    *"build ${tag#b},"* | *"build ${tag#b})"*) ;;
    *) die "llama-server in $archive does not report build ${tag#b}" ;;
    esac
    printf '%s\n' "$LLAMA_CPP_ARCHIVE_SHA256" >"$staged/llama-$tag/.archive-sha256"
    chmod -R go-w "$staged/llama-$tag"
    rm -rf "$dest.old"
    [ ! -e "$dest" ] || mv "$dest" "$dest.old"
    mv "$staged/llama-$tag" "$dest"
    rm -rf "$dest.old"
  ) || exit 1
  if ! { ln -sfn "llama-$tag/llama-server" "$bin/llama-server.new.$$" &&
    mv -fh "$bin/llama-server.new.$$" "$bin/llama-server"; }; then
    die "cannot link $bin/llama-server"
  fi
  log "installed $dest (llama-server -> llama-$tag/llama-server)"
}

# optional_model_source <src> <dest> <sha256> <required 0|1> <what is missing without it>
# Prints the file to install at dest: nothing when dest already holds that sha256, or when src
# is missing and not required (a warning says what stays off). A src with another sha256 is
# refused, required or not, before anything is built or written.
optional_model_source() {
  local src="$1" dest="$2" sha="$3" required="$4" without="$5"
  if [ -f "$dest" ] && [ "$(sha256_of "$dest")" = "$sha" ]; then
    return 0
  fi
  if [ ! -f "$src" ]; then
    [ "$required" = 0 ] || die "model not found at $src"
    log "warning: no model at $src; $without"
    return 0
  fi
  [ "$(sha256_of "$src")" = "$sha" ] ||
    die "sha256 mismatch for $src: refusing to install it (expected $sha)"
  [ ! -e "$dest" ] || log "warning: $dest has another sha256; it will be replaced"
  printf '%s\n' "$src"
}

# check_system_linkage <binary>: fails unless every library the binary loads ships with macOS
# (/usr/lib, /System/Library). install.sh copies dd-daemon on its own, so a dynamically linked
# onnxruntime (@rpath/libonnxruntime*.dylib) or a Homebrew library would be missing at run
# time. The release build links onnxruntime statically (ort's download-binaries feature).
check_system_linkage() {
  local bin="$1" out lib bad=""
  out="$(otool -L "$bin" 2>/dev/null)" ||
    die "otool -L failed for $bin (Xcode command line tools: xcode-select --install)"
  out="$(printf '%s\n' "$out" |
    sed -n 's/^[[:space:]]\{1,\}\(.*[^[:space:]]\) (compatibility version .*/\1/p')"
  [ -n "$out" ] || die "otool -L lists no libraries for $bin"
  while IFS= read -r lib; do
    case "$lib" in
    /usr/lib/* | /System/Library/*) ;;
    *) bad="$bad $lib" ;;
    esac
  done <<<"$out"
  [ -z "$bad" ] || die "$(basename "$bin") loads libraries that macOS does not ship:$bad"
}
