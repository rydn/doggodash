# shellcheck shell=bash
# Helpers shared by the deploy scripts (deploy/ for macOS, deploy/linux/ for Linux). Sourced,
# never run. Written for the bash 3.2 that ships with macOS (no associative arrays, no mapfile,
# no ${var,,}). GNU and BSD stat, mv and sha256sum/shasum are told apart by what is installed;
# the linkage tools (otool on macOS, ldd on Linux), the system library directories and the
# llama.cpp archive follow DEPLOY_OS.

# Bash 5.2 treats "&" in ${var//pattern/replacement} as the matched text; turn that off so
# replacements are literal on every bash version.
shopt -u patsub_replacement 2>/dev/null || true

# Darwin or Linux: which tools the helpers below use. The tests set it to exercise both.
DEPLOY_OS="${DEPLOY_OS:-$(uname -s)}"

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
  if command -v sha256sum >/dev/null; then
    sha256sum <"$1" | awk '{ print $1 }'
  else
    shasum -a 256 <"$1" | awk '{ print $1 }'
  fi
}

# True with GNU coreutils (Linux), false with the BSD tools macOS ships.
gnu_coreutils() { stat --version >/dev/null 2>&1; }

# Permission bits of a file in octal, e.g. 600.
file_mode() {
  if gnu_coreutils; then stat -c '%a' "$1"; else stat -f '%Lp' "$1"; fi
}

# Inode number of a file.
file_inode() {
  if gnu_coreutils; then stat -c '%i' "$1"; else stat -f '%i' "$1"; fi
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

# install_ntfy_token_env <token file> <dest>: DOGGODASH_NTFY_TOKEN=<token> into dest (an
# EnvironmentFile of the systemd server unit), mode 0600 in a 0700 directory from creation
# (umask 077), through shell builtins only: the token is never printed or on a command line.
install_ntfy_token_env() {
  local token staged
  [ -f "$1" ] || die "ntfy token file not found"
  token="$(tr -d '[:space:]' <"$1")"
  case "$token" in
  tk_*[!A-Za-z0-9_]*) die "ntfy token file must hold just the tk_... token" ;;
  tk_?*) ;;
  *) die "ntfy token file must hold just the tk_... token" ;;
  esac
  (umask 077 && mkdir -p "$(dirname "$2")")
  chmod 700 "$(dirname "$2")"
  staged="$(dirname "$2")/.$(basename "$2").install.$$"
  (
    trap 'rm -f "$staged"' EXIT
    umask 077
    printf 'DOGGODASH_NTFY_TOKEN=%s\n' "$token" >"$staged" && chmod 600 "$staged" &&
      mv -f "$staged" "$2"
  ) || die "could not install $2"
  log "installed $2 (mode 600)"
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

# The llama.cpp build that runs the VLM (llama-server, MIT), as pinned in
# tools/fetch-vlm/fetch.py (its tests check that the two agree) and models/MODELS.md: one archive
# of the same release per host, llama-<tag>-bin-macos-arm64.tar.gz (Metal) on macOS and
# llama-<tag>-bin-ubuntu-vulkan-x64.tar.gz (Vulkan) on Linux. LLAMA_CPP_ARCHIVE is this host's
# archive name and LLAMA_CPP_ARCHIVE_SHA256 its sha256.
# shellcheck disable=SC2034 # used by the scripts that source this file
LLAMA_CPP_TAG="b13040"
LLAMA_CPP_MACOS_ARM64_SHA256="49ea891c8a91bafe9146efdeb2f974cd9c3531d0ea8612a87270cee893c3b01e"
LLAMA_CPP_UBUNTU_VULKAN_X64_SHA256="e6c620757a8b2dca87356d082215153cd5517492f5cd405a184d9f1e3c1e0f16"
if [ "$DEPLOY_OS" = Linux ]; then
  # shellcheck disable=SC2034
  LLAMA_CPP_ARCHIVE="llama-$LLAMA_CPP_TAG-bin-ubuntu-vulkan-x64.tar.gz"
  # shellcheck disable=SC2034
  LLAMA_CPP_ARCHIVE_SHA256="$LLAMA_CPP_UBUNTU_VULKAN_X64_SHA256"
else
  # shellcheck disable=SC2034
  LLAMA_CPP_ARCHIVE="llama-$LLAMA_CPP_TAG-bin-macos-arm64.tar.gz"
  # shellcheck disable=SC2034
  LLAMA_CPP_ARCHIVE_SHA256="$LLAMA_CPP_MACOS_ARM64_SHA256"
fi

# The VLM files install.sh puts under <data dir>/models/vlm/ (Qwen3-VL-2B-Instruct GGUF Q4_K_M and
# its F16 projector, written by tools/fetch-vlm; models/MODELS.md). The server checks the same
# hashes by default (vlm.model_sha256 / vlm.mmproj_sha256 default to QWEN3_VL_2B_Q4_K_M_SHA256 and
# QWEN3_VL_2B_MMPROJ_F16_SHA256 in packages/shared; deploy/test.sh checks they agree).
# shellcheck disable=SC2034
VLM_MODEL_SHA256="089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae"
# shellcheck disable=SC2034
VLM_MMPROJ_SHA256="c3d5afbef5287953acd57b4043d2269456e5761a4eaccb3b71b062996970aea5"

# The CUDA runtime of a dd-daemon built with the cuda feature (Linux, NVIDIA): the CUDA 12 build
# of ONNX Runtime 1.31.0 (Microsoft's release; pyke's is CUDA 13, which has no Pascal GPUs) with
# the CUDA 12.9 libraries and cuDNN 9.10.2.21 from NVIDIA's PyPI wheels (cuDNN 9.11+ has no
# Pascal either), as pinned in tools/fetch-cuda/fetch.py (its tests check ORT_CUDA_VERSION and
# CUDNN_VERSION agree) and models/MODELS.md. tools/fetch-cuda extracts the libraries into one
# directory with a MANIFEST.sha256 of every file; the manifest's own sha256 is pinned here, so the
# whole set is (the extraction is deterministic). CUDA_LIBS_REQUIRED are the files dd-daemon loads
# (CUDA_LIBRARIES in crates/dd-vision/src/session.rs, plus ONNX Runtime and its providers).
# shellcheck disable=SC2034
ORT_CUDA_VERSION="1.31.0"
# shellcheck disable=SC2034
CUDNN_VERSION="9.10.2.21"
CUDA_LIBS_MANIFEST_SHA256="c46a9b2274d8ae1efd84e8ec0296ee3e0d20e23f29cac1078f1a3a5247360050"
CUDA_LIBS_REQUIRED="libonnxruntime.so.1.31.0 libonnxruntime_providers_shared.so libonnxruntime_providers_cuda.so libcudart.so.12 libcublasLt.so.12 libcublas.so.12 libcurand.so.10 libcufft.so.11 libcudnn.so.9"

# check_cuda_libs <dir>: true when dir holds the pinned CUDA runtime: MANIFEST.sha256 has
# CUDA_LIBS_MANIFEST_SHA256, names every CUDA_LIBS_REQUIRED file, and every file it lists exists
# with its sha256 (a few GB are hashed: seconds). Prints why not on stderr.
check_cuda_libs() {
  local dir="$1" sha name line file
  [ -f "$dir/MANIFEST.sha256" ] || {
    log "no MANIFEST.sha256 in $dir"
    return 1
  }
  [ "$(sha256_of "$dir/MANIFEST.sha256")" = "$CUDA_LIBS_MANIFEST_SHA256" ] || {
    log "$dir/MANIFEST.sha256 is not the pinned one (CUDA_LIBS_MANIFEST_SHA256 $CUDA_LIBS_MANIFEST_SHA256)"
    return 1
  }
  for name in $CUDA_LIBS_REQUIRED; do
    grep -q "^[0-9a-f]\{64\}  $name\$" "$dir/MANIFEST.sha256" || {
      log "MANIFEST.sha256 in $dir does not list $name"
      return 1
    }
  done
  while IFS= read -r line; do
    sha="${line%%  *}" file="${line#*  }"
    case "$file" in
    "" | */* | .*) log "unexpected entry in $dir/MANIFEST.sha256: $file" && return 1 ;;
    esac
    if [ ! -f "$dir/$file" ] || [ -L "$dir/$file" ]; then
      log "missing in $dir: $file"
      return 1
    fi
    [ "$(sha256_of "$dir/$file")" = "$sha" ] || {
      log "sha256 mismatch for $dir/$file"
      return 1
    }
  done <"$dir/MANIFEST.sha256"
}

# install_cuda_libs <src dir> <dest dir>
# Installs the CUDA runtime tools/fetch-cuda extracted (src) as dest (<data dir>/lib/cuda): only the
# files its pinned manifest lists (plus the manifest, VERSION and the libonnxruntime.so links
# dd-daemon opens), checked before and after the copy, staged next to dest and swapped in, so a
# running daemon keeps the old files and a refused set changes nothing. A dest that already holds
# the pinned set is left in place.
install_cuda_libs() {
  local src="$1" dest="$2" staged file
  if [ -d "$dest" ] && check_cuda_libs "$dest" 2>/dev/null; then
    log "up to date: $dest"
    return 0
  fi
  [ -d "$src" ] || die "CUDA libraries not found at $src; run tools/fetch-cuda (deploy/README.md)"
  check_cuda_libs "$src" || die "refusing to install the CUDA libraries from $src"
  staged="$(dirname "$dest")/.$(basename "$dest").install.$$"
  rm -rf "$staged"
  mkdir -p "$staged"
  (
    trap 'rm -rf "$staged"' EXIT
    while IFS= read -r file; do
      install -m 644 "$src/${file#*  }" "$staged/${file#*  }" || die "cannot copy ${file#*  }"
    done <"$src/MANIFEST.sha256"
    install -m 644 "$src/MANIFEST.sha256" "$staged/MANIFEST.sha256"
    [ ! -f "$src/VERSION" ] || install -m 644 "$src/VERSION" "$staged/VERSION"
    ln -s "libonnxruntime.so.$ORT_CUDA_VERSION" "$staged/libonnxruntime.so.1"
    ln -s libonnxruntime.so.1 "$staged/libonnxruntime.so"
    check_cuda_libs "$staged" || die "the copied CUDA libraries do not verify"
    chmod 755 "$staged"
    rm -rf "$dest.old"
    [ ! -e "$dest" ] || mv "$dest" "$dest.old"
    mv "$staged" "$dest"
    rm -rf "$dest.old"
  ) || exit 1
  log "installed $dest (ONNX Runtime $ORT_CUDA_VERSION CUDA 12, cuDNN $CUDNN_VERSION)"
}

# ldd_libraries <binary>: what ldd resolves each library the binary loads to, one per line: a path,
# or "not found:<name>" (Linux). The kernel's vDSO has no file and is left out.
ldd_libraries() {
  local out
  out="$(ldd "$1" 2>/dev/null)" || die "ldd failed for $(basename "$1") (is it a dynamic executable?)"
  printf '%s\n' "$out" | sed -n \
    -e 's/^[[:space:]]*\([^[:space:]]*\) => not found.*/not found:\1/p' \
    -e 's/^[[:space:]]*[^[:space:]]* => \(\/[^[:space:]]*\) (0x.*/\1/p' \
    -e 's/^[[:space:]]*\(\/[^[:space:]]*\) (0x.*/\1/p'
}

# otool_libraries <binary>: the install names of the libraries the binary loads (macOS).
otool_libraries() {
  local out
  out="$(otool -L "$1" 2>/dev/null)" ||
    die "otool -L failed for $(basename "$1") (Xcode command line tools: xcode-select --install)"
  printf '%s\n' "$out" | sed -n 's/^[[:space:]]\{1,\}\(.*[^[:space:]]\) (compatibility version .*/\1/p'
}

# A library the OS ships: /usr/lib and /System/Library on macOS; the distribution's library
# directories on Linux (apt packages such as libvulkan1, libgomp1 and libssl3).
is_system_library() {
  if [ "$DEPLOY_OS" = Darwin ]; then
    case "$1" in /usr/lib/* | /System/Library/*) return 0 ;; esac
  else
    case "$1" in /lib/* | /lib64/* | /usr/lib/* | /usr/lib64/*) return 0 ;; esac
  fi
  return 1
}

# check_bundle_linkage <dir> <binary name>: fails unless every library <dir>/<binary> loads ships
# with the OS or sits in <dir> itself, so the llama.cpp build cannot pick up a Homebrew (macOS:
# @rpath/@loader_path/@executable_path, LC_RPATH @loader_path) or /usr/local (Linux: RUNPATH
# $ORIGIN) library at run time, and on Linux every library ggml loads is resolvable.
check_bundle_linkage() {
  local dir="$1" bin="$2" out lib name bad="" real_dir
  if [ "$DEPLOY_OS" = Darwin ]; then
    out="$(otool_libraries "$dir/$bin")" || exit 1
  else
    out="$(ldd_libraries "$dir/$bin")" || exit 1
    # ggml loads its backends (libggml-vulkan.so, libggml-cpu-*.so) at run time, so ldd of the
    # binary never sees what they need (libvulkan, libgomp): check every library here too.
    for lib in "$dir"/lib*.so*; do
      if [ -f "$lib" ] && [ ! -L "$lib" ]; then
        out="$out
$(ldd_libraries "$lib")" || exit 1
      fi
    done
  fi
  [ -n "$out" ] || die "the linker lists no libraries for $bin"
  real_dir="$(cd "$dir" && pwd -P)"
  while IFS= read -r lib; do
    if is_system_library "$lib"; then continue; fi
    case "$DEPLOY_OS/$lib" in
    Darwin/@rpath/* | Darwin/@loader_path/* | Darwin/@executable_path/*)
      name="${lib#*/}"
      case "$name" in
      */*) bad="$bad $lib" ;;
      *) [ -e "$dir/$name" ] || bad="$bad $lib" ;;
      esac
      ;;
    Linux//*)
      # Resolved through RUNPATH $ORIGIN: it must be one of the binary's siblings.
      [ "$(cd "$(dirname "$lib")" 2>/dev/null && pwd -P)" = "$real_dir" ] || bad="$bad $lib"
      ;;
    *) bad="$bad $lib" ;;
    esac
  done <<<"$out"
  [ -z "$bad" ] || die "$bin loads libraries that are neither in the OS nor next to it:$bad"
}

# install_llama_cpp <archive> <bin dir>
# Installs the whole llama-<tag> directory of the pinned llama.cpp release archive (llama-server
# needs its sibling dylibs or .so files) as <bin dir>/llama-<tag>/ and points <bin dir>/llama-server (the
# server's default vlm.server_binary) at it. The archive must have LLAMA_CPP_ARCHIVE_SHA256, the
# binary must report the pinned build and load only OS libraries or its siblings; otherwise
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
  # Never follow an existing link: BSD mv -h, GNU mv -T.
  local no_follow=-h
  ! gnu_coreutils || no_follow=-T
  if ! { ln -sfn "llama-$tag/llama-server" "$bin/llama-server.new.$$" &&
    mv -f "$no_follow" "$bin/llama-server.new.$$" "$bin/llama-server"; }; then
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

# check_system_linkage <binary>: fails unless every library the binary loads ships with the OS
# (macOS: /usr/lib, /System/Library; Linux: /lib, /usr/lib). install.sh copies dd-daemon on its
# own, so a dynamically linked onnxruntime (@rpath/libonnxruntime*.dylib, libonnxruntime.so) or a
# Homebrew / /usr/local library would be missing at run time. The release build links
# onnxruntime statically (ort's download-binaries feature).
check_system_linkage() {
  local bin="$1" out lib bad=""
  if [ "$DEPLOY_OS" = Darwin ]; then
    out="$(otool_libraries "$bin")" || exit 1
  else
    out="$(ldd_libraries "$bin")" || exit 1
  fi
  [ -n "$out" ] || die "the linker lists no libraries for $(basename "$bin")"
  while IFS= read -r lib; do
    is_system_library "$lib" || bad="$bad $lib"
  done <<<"$out"
  [ -z "$bad" ] || die "$(basename "$bin") loads libraries that the OS does not ship:$bad"
}
