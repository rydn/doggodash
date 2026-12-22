#!/usr/bin/env bash
# Builds DoggoDash (web app, server, dd-daemon) and installs it as systemd user units of the
# current (service) user on Linux; deploy/install.sh is the macOS twin. Needs no sudo: run
# deploy/linux/bootstrap-root.sh once first (packages, data mount, lingering). Re-running it
# upgrades in place: the units are restarted with the new build.
#
# Usage: deploy/linux/install.sh [options]
#   --data-dir DIR          server data dir; must match data_dir in the server config
#                           (default: /srv/doggodash/data)
#   --require-mount DIR     the units refuse to start (and retry every 10 s) while DIR is not a
#                           mount point (ExecStartPre=/usr/bin/mountpoint -q DIR); the data dir
#                           must be inside it, e.g. --require-mount /srv/doggodash
#   --server-config FILE    copied to <data dir>/config/server.yaml (mode 600)
#                           (default: <repo>/config/server.local.yaml)
#   --cameras FILE          copied to <data dir>/config/cameras.yaml (mode 600, never printed)
#                           (default: <repo>/config/cameras.local.yaml)
#   --node PATH             Node 26 binary (default: node on PATH)
#   --model FILE            RF-DETR N model to install as <data dir>/models/rfdetr-n.onnx; its
#                           sha256 must be RFDETR_N_SHA256 (default: <repo>/models/rfdetr-n.onnx)
#   --audio-model FILE      YAMNet model for <data dir>/models/yamnet.onnx; sha256 YAMNET_SHA256
#                           (default: <repo>/models/yamnet.onnx; without it bark detection stays
#                           off, with a warning)
#   --embed-model FILE      DINOv2-S model for <data dir>/models/dinov2-s.onnx; sha256
#                           DINOV2_S_SHA256 (default: <repo>/models/dinov2-s.onnx; without it dog
#                           identity stays off, with a warning)
#   --pose-model FILE       RTMPose-m AP-10K model for <data dir>/models/rtmpose-m-ap10k.onnx;
#                           sha256 RTMPOSE_M_AP10K_SHA256 (default: <repo>/models/
#                           rtmpose-m-ap10k.onnx; without it poses stay off, with a warning)
#   --vlm-server FILE       llama.cpp release archive (llama-<tag>-bin-ubuntu-vulkan-x64.tar.gz)
#                           whose whole llama-<tag> directory goes to <data dir>/bin/llama-<tag>,
#                           with <data dir>/bin/llama-server linked to it; its sha256 must be
#                           LLAMA_CPP_ARCHIVE_SHA256 (default: the one tools/fetch-vlm put in
#                           <repo>/models/vlm; without it captions stay off, with a warning)
#   --vlm-model FILE        VLM GGUF for <data dir>/models/vlm/qwen3-vl-2b-instruct-q4_k_m.gguf;
#                           sha256 VLM_MODEL_SHA256 (default: <repo>/models/vlm/
#                           Qwen3VL-2B-Instruct-Q4_K_M.gguf; optional like the archive)
#   --vlm-mmproj FILE       its projector for <data dir>/models/vlm/
#                           qwen3-vl-2b-instruct-mmproj-f16.gguf; sha256 VLM_MMPROJ_SHA256
#                           (default: <repo>/models/vlm/mmproj-Qwen3VL-2B-Instruct-F16.gguf)
#   --cuda                  build dd-daemon with the cuda feature (NVIDIA GPU: detector, embedder,
#                           pose model and audio tagger on CUDA) and install the pinned CUDA
#                           runtime into <data dir>/lib/cuda; on by itself when the server config
#                           has execution_provider: cuda or embed_ep: cuda
#   --cuda-libs DIR         the CUDA runtime tools/fetch-cuda extracted (implies --cuda; its
#                           MANIFEST.sha256 must be CUDA_LIBS_MANIFEST_SHA256; default:
#                           <repo>/models/cuda/lib, not needed when <data dir>/lib/cuda is current)
#   --go2rtc-archive FILE   go2rtc_linux_amd64.tar.gz to install instead of downloading it
#                           (deploy/install-go2rtc.sh checks its sha256 either way)
#   --skip-build            install the existing build (including target/release/dd-daemon)
#   --ntfy                  also install the ntfy unit; needs --ntfy-base-url
#   --ntfy-bin PATH         default: ntfy on PATH
#   --ntfy-base-url URL     the URL phones use, e.g. https://<host>.<tailnet>.ts.net:8443
#   --ntfy-port PORT        loopback port ntfy listens on (default: 2586)
#   --ntfy-token-file FILE  file holding the server's ntfy access token; written as
#                           DOGGODASH_NTFY_TOKEN to <data dir>/secrets/ntfy-token.env (mode 600),
#                           which the server unit reads
#   --gemini-key-file FILE  file holding a Google Gemini API key for the optional cloud caption
#                           provider; copied to <data dir>/secrets/gemini-api-key (mode 600)
#                           and never printed. Gemini stays off until chosen in Settings.
#   --render-only DIR       only render the unit files (and ntfy's server.yml) into DIR (no
#                           checks, build, copies or systemctl)
set -euo pipefail

LINUX_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "$LINUX_DIR/.." && pwd)"
REPO="$(cd "$DEPLOY_DIR/.." && pwd)"
# The helpers pick the Linux tools (ldd, GNU stat, the Vulkan llama.cpp archive) even when this
# is only rendering on a Mac (deploy/test.sh).
DEPLOY_OS=Linux
# shellcheck source-path=SCRIPTDIR source=../lib/common.sh
. "$DEPLOY_DIR/lib/common.sh"

SERVER_UNIT="doggodash-server.service"
NTFY_UNIT="doggodash-ntfy.service"

data_dir="/srv/doggodash/data"
require_mount=""
server_config="$REPO/config/server.local.yaml"
cameras="$REPO/config/cameras.local.yaml"
node=""
model="$REPO/models/rfdetr-n.onnx"
audio_model="$REPO/models/yamnet.onnx"
audio_model_required=0
embed_model="$REPO/models/dinov2-s.onnx"
embed_model_required=0
pose_model="$REPO/models/rtmpose-m-ap10k.onnx"
pose_model_required=0
vlm_server="$REPO/models/vlm/$LLAMA_CPP_ARCHIVE"
vlm_server_required=0
vlm_model="$REPO/models/vlm/Qwen3VL-2B-Instruct-Q4_K_M.gguf"
vlm_model_required=0
vlm_mmproj="$REPO/models/vlm/mmproj-Qwen3VL-2B-Instruct-F16.gguf"
vlm_mmproj_required=0
go2rtc_archive=""
with_cuda=0
cuda_libs="$REPO/models/cuda/lib"
cuda_libs_given=0
skip_build=0
with_ntfy=0
ntfy_bin=""
ntfy_base_url=""
ntfy_port="2586"
ntfy_token_file=""
gemini_key_file=""
render_only=""

usage() { sed -n '2,61p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

need_arg() { [ "$2" -ge 2 ] || die "$1 needs a value"; }

while [ $# -gt 0 ]; do
  case "$1" in
  --data-dir) need_arg "$1" $# && data_dir="$2" && shift 2 ;;
  --require-mount) need_arg "$1" $# && require_mount="$2" && shift 2 ;;
  --server-config) need_arg "$1" $# && server_config="$2" && shift 2 ;;
  --cameras) need_arg "$1" $# && cameras="$2" && shift 2 ;;
  --node) need_arg "$1" $# && node="$2" && shift 2 ;;
  --model) need_arg "$1" $# && model="$2" && shift 2 ;;
  --audio-model) need_arg "$1" $# && audio_model="$2" && audio_model_required=1 && shift 2 ;;
  --embed-model) need_arg "$1" $# && embed_model="$2" && embed_model_required=1 && shift 2 ;;
  --pose-model) need_arg "$1" $# && pose_model="$2" && pose_model_required=1 && shift 2 ;;
  --vlm-server) need_arg "$1" $# && vlm_server="$2" && vlm_server_required=1 && shift 2 ;;
  --vlm-model) need_arg "$1" $# && vlm_model="$2" && vlm_model_required=1 && shift 2 ;;
  --vlm-mmproj) need_arg "$1" $# && vlm_mmproj="$2" && vlm_mmproj_required=1 && shift 2 ;;
  --go2rtc-archive) need_arg "$1" $# && go2rtc_archive="$2" && shift 2 ;;
  --cuda) with_cuda=1 && shift ;;
  --cuda-libs) need_arg "$1" $# && cuda_libs="$2" && cuda_libs_given=1 && with_cuda=1 && shift 2 ;;
  --skip-build) skip_build=1 && shift ;;
  --ntfy) with_ntfy=1 && shift ;;
  --ntfy-bin) need_arg "$1" $# && ntfy_bin="$2" && shift 2 ;;
  --ntfy-base-url) need_arg "$1" $# && ntfy_base_url="$2" && shift 2 ;;
  --ntfy-port) need_arg "$1" $# && ntfy_port="$2" && shift 2 ;;
  --ntfy-token-file) need_arg "$1" $# && ntfy_token_file="$2" && shift 2 ;;
  --gemini-key-file) need_arg "$1" $# && gemini_key_file="$2" && shift 2 ;;
  --render-only) need_arg "$1" $# && render_only="$2" && shift 2 ;;
  -h | --help)
    usage
    exit 0
    ;;
  *) die "unknown argument: $1 (see --help)" ;;
  esac
done

# Unit files split values on spaces and expand % specifiers: refuse both, on top of the
# characters check_path_chars refuses everywhere.
check_unit_path() {
  check_path_chars "$1" "$2"
  case "$2" in
  *" "* | *%*) die "$1 must not contain a space or a percent sign (systemd unit files)" ;;
  esac
}

data_dir="$(abs_path "$data_dir")"
server_config="$(abs_path "$server_config")"
cameras="$(abs_path "$cameras")"
model="$(abs_path "$model")"
audio_model="$(abs_path "$audio_model")"
embed_model="$(abs_path "$embed_model")"
pose_model="$(abs_path "$pose_model")"
vlm_server="$(abs_path "$vlm_server")"
vlm_model="$(abs_path "$vlm_model")"
vlm_mmproj="$(abs_path "$vlm_mmproj")"
cuda_libs="$(abs_path "$cuda_libs")"
check_path_chars "cuda libs" "$cuda_libs"
for pair in "data dir=$data_dir" "server config=$server_config" "cameras file=$cameras" \
  "model=$model" "audio model=$audio_model" "embed model=$embed_model" "pose model=$pose_model" \
  "vlm server=$vlm_server" "vlm model=$vlm_model" "vlm mmproj=$vlm_mmproj" "repo=$REPO"; do
  check_unit_path "${pair%%=*}" "${pair#*=}"
done
if [ -n "$require_mount" ]; then
  require_mount="$(abs_path "$require_mount")"
  require_mount="${require_mount%/}"
  check_unit_path "mount" "$require_mount"
  case "$data_dir/" in
  "$require_mount"/*) ;;
  *) die "the data dir must be inside --require-mount $require_mount" ;;
  esac
fi
if [ -n "$gemini_key_file" ]; then
  [ -f "$gemini_key_file" ] || die "Gemini key file not found"
fi
case "$ntfy_port" in
'' | *[!0-9]*) die "--ntfy-port must be a number" ;;
esac
# Where the units point the server (DOGGODASH_SERVER_CONFIG, DOGGODASH_CAMERAS) and where the
# server looks for the rest by default (analytics.binary, .model, .audio_model, .embed_model,
# vlm.server_binary, .model, .mmproj; VLM_MODEL_FILE / VLM_MMPROJ_FILE in packages/shared).
config_dir="$data_dir/config"
server_config_dest="$config_dir/server.yaml"
cameras_dest="$config_dir/cameras.yaml"
ntfy_token_env="$data_dir/secrets/ntfy-token.env"
daemon_dest="$data_dir/bin/dd-daemon"
model_dest="$data_dir/models/rfdetr-n.onnx"
audio_model_dest="$data_dir/models/yamnet.onnx"
embed_model_dest="$data_dir/models/dinov2-s.onnx"
pose_model_dest="$data_dir/models/rtmpose-m-ap10k.onnx"
vlm_server_dest="$data_dir/bin/llama-server"
vlm_model_dest="$data_dir/models/vlm/qwen3-vl-2b-instruct-q4_k_m.gguf"
vlm_mmproj_dest="$data_dir/models/vlm/qwen3-vl-2b-instruct-mmproj-f16.gguf"
# analytics.cuda.lib_dir by default (packages/shared serverConfig).
cuda_libs_dest="$data_dir/lib/cuda"
# cargo resolves a relative CARGO_TARGET_DIR against the directory it runs in (the repo).
daemon_build="$(cd "$REPO" && abs_path "${CARGO_TARGET_DIR:-target}")/release/dd-daemon"

if [ -z "$node" ]; then node="$(command -v node || true)"; fi
if [ "$with_ntfy" -eq 1 ] && [ -z "$ntfy_bin" ]; then ntfy_bin="$(command -v ntfy || true)"; fi
if [ -n "$render_only" ]; then
  # Rendering needs no real binaries; placeholders keep the output well formed.
  [ -n "$node" ] || node="/usr/bin/node"
  [ -n "$ntfy_bin" ] || ntfy_bin="/usr/bin/ntfy"
  [ -n "$ntfy_base_url" ] || ntfy_base_url="https://doggodash.example.ts.net:8443"
fi
[ -n "$node" ] || die "node not found; pass --node"
node="$(abs_path "$node")"
check_unit_path "node" "$node"
if [ "$with_ntfy" -eq 1 ]; then
  [ -n "$ntfy_bin" ] || die "ntfy not found (apt install ntfy); pass --ntfy-bin"
  [ -n "$ntfy_base_url" ] || die "--ntfy needs --ntfy-base-url"
  ntfy_bin="$(abs_path "$ntfy_bin")"
  check_unit_path "ntfy binary" "$ntfy_bin"
  check_unit_path "ntfy base url" "$ntfy_base_url"
fi

# render_all <out-dir>: writes every unit (and ntfy's config) for this install into out-dir.
render_all() {
  local out="$1" mount_check
  mkdir -p "$out"
  if [ -n "$require_mount" ]; then
    mount_check="ExecStartPre=/usr/bin/mountpoint -q $require_mount"
  else
    mount_check="# No --require-mount: starts without checking for the data mount."
  fi
  render_template "$LINUX_DIR/systemd/$SERVER_UNIT.template" "$out/$SERVER_UNIT" raw \
    "NODE=$node" "REPO=$REPO" "SERVER_CONFIG=$server_config_dest" "CAMERAS=$cameras_dest" \
    "NTFY_TOKEN_ENV=$ntfy_token_env" "MOUNT_CHECK=$mount_check"
  if [ "$with_ntfy" -eq 1 ]; then
    render_template "$LINUX_DIR/systemd/$NTFY_UNIT.template" "$out/$NTFY_UNIT" raw \
      "NTFY=$ntfy_bin" "NTFY_CONFIG=$data_dir/ntfy/server.yml" "DATA_DIR=$data_dir" \
      "MOUNT_CHECK=$mount_check"
    render_template "$DEPLOY_DIR/ntfy/server.yml.template" "$out/server.yml" raw \
      "NTFY_BASE_URL=$ntfy_base_url" "NTFY_PORT=$ntfy_port" "DATA_DIR=$data_dir"
  fi
}

if [ -n "$render_only" ]; then
  render_all "$(abs_path "$render_only")"
  log "rendered into $render_only"
  exit 0
fi

# ---- checks ----
[ "$(uname -s)" = Linux ] || die "Linux only (deploy/install.sh is the macOS installer)"
[ "$(uname -m)" = x86_64 ] || log "warning: only x86_64 is tested; llama.cpp is pinned for x64"
[ "$(id -u)" -ne 0 ] || die "run as the DoggoDash service user, not root (these are systemd user units)"
command -v systemctl >/dev/null || die "systemctl not found"
systemctl --user show-environment >/dev/null 2>&1 ||
  die "no systemd user manager for $(id -un); log in over ssh as that user (not sudo -u)"
if [ "$(loginctl show-user "$(id -un)" --property=Linger --value 2>/dev/null || true)" != yes ]; then
  log "warning: lingering is off for $(id -un): the services stop at logout and do not start at"
  log "         boot; run deploy/linux/bootstrap-root.sh (or: sudo loginctl enable-linger $(id -un))"
fi
if [ -n "$require_mount" ]; then
  mountpoint -q "$require_mount" || die "$require_mount is not mounted"
fi
major="$(node_major "$node")"
[ "$major" = 26 ] || die "Node 26 required, $node reports major '${major:-none}'"
for f in "$server_config" "$cameras"; do
  [ -f "$f" ] || die "missing $(basename "$f"); see deploy/README.md"
  mode="$(file_mode "$f")"
  [ "$mode" = 600 ] || die "$(basename "$f") must be mode 600 (chmod 600 it); it is $mode"
done
# The configs are copied: relative paths in them would resolve against <data dir>/config.
if grep -Eq '^[[:space:]]*[a-z_]+:[[:space:]]+\.\.?/' "$server_config"; then
  log "warning: $(basename "$server_config") has relative paths; they will resolve against"
  log "         $config_dir (use absolute ones)"
fi
if grep -q '/opt/homebrew\|/Volumes/\|Library/Application Support' "$server_config"; then
  log "warning: $(basename "$server_config") has macOS paths (ffmpeg, data_dir, recordings);"
  log "         on Linux ffmpeg defaults to /usr/bin/ffmpeg (see deploy/README.md)"
fi
config_data_dir="$(sed -n 's/^data_dir:[[:space:]]*\([^#[:space:]]*\).*/\1/p' "$server_config")"
if [ "$(abs_path "${config_data_dir:-~/Library/Application Support/DoggoDash}")" != "$data_dir" ]; then
  die "data_dir in $(basename "$server_config") must be $data_dir (--data-dir)"
fi
# The model is checked before the build: a wrong file should not cost a build first. An
# installed model with the right hash needs no source (the .onnx files are gitignored).
model_sha="$(rfdetr_n_sha256 "$REPO")" || exit 1
if [ -f "$model_dest" ] && [ "$(sha256_of "$model_dest")" = "$model_sha" ]; then
  model=""
else
  [ ! -e "$model_dest" ] || log "warning: $model_dest has another sha256; it will be replaced"
  [ -f "$model" ] || die "model not found at $model; export it (models/MODELS.md) or pass --model"
  [ "$(sha256_of "$model")" = "$model_sha" ] ||
    die "sha256 mismatch for $model: refusing to install it (expected RFDETR_N_SHA256 $model_sha)"
fi
audio_model_sha="$(yamnet_sha256 "$REPO")" || exit 1
audio_model="$(optional_model_source "$audio_model" "$audio_model_dest" "$audio_model_sha" \
  "$audio_model_required" "bark detection stays off (audio no_model) until it is installed; export it (tools/export-yamnet, models/MODELS.md) and re-run")" ||
  exit 1
embed_model_sha="$(dinov2_s_sha256 "$REPO")" || exit 1
embed_model="$(optional_model_source "$embed_model" "$embed_model_dest" "$embed_model_sha" \
  "$embed_model_required" "dog identity stays off (embeddings no_model) until it is installed; export it (tools/export-dinov2, models/MODELS.md) and re-run")" ||
  exit 1
pose_model_sha="$(rtmpose_sha256 "$REPO")" || exit 1
pose_model="$(optional_model_source "$pose_model" "$pose_model_dest" "$pose_model_sha" \
  "$pose_model_required" "poses stay off (pose no_model) until it is installed; export it (tools/export-rtmpose, models/MODELS.md) and re-run")" ||
  exit 1
vlm_missing="captions stay off (vlm no_model) until it is installed; fetch it (tools/fetch-vlm, models/MODELS.md) and re-run"
if [ -f "$data_dir/bin/llama-$LLAMA_CPP_TAG/.archive-sha256" ] &&
  [ "$(cat "$data_dir/bin/llama-$LLAMA_CPP_TAG/.archive-sha256")" = "$LLAMA_CPP_ARCHIVE_SHA256" ] &&
  [ "$vlm_server_required" = 0 ]; then
  vlm_server=""
elif [ ! -f "$vlm_server" ]; then
  [ "$vlm_server_required" = 0 ] || die "llama.cpp archive not found at $vlm_server"
  log "warning: no llama.cpp archive at $vlm_server; $vlm_missing"
  vlm_server=""
else
  [ "$(sha256_of "$vlm_server")" = "$LLAMA_CPP_ARCHIVE_SHA256" ] ||
    die "sha256 mismatch for $vlm_server: refusing to install it (expected LLAMA_CPP_ARCHIVE_SHA256 $LLAMA_CPP_ARCHIVE_SHA256)"
fi
vlm_model="$(optional_model_source "$vlm_model" "$vlm_model_dest" "$VLM_MODEL_SHA256" \
  "$vlm_model_required" "$vlm_missing")" || exit 1
vlm_mmproj="$(optional_model_source "$vlm_mmproj" "$vlm_mmproj_dest" "$VLM_MMPROJ_SHA256" \
  "$vlm_mmproj_required" "$vlm_missing")" || exit 1
# CUDA: a config that asks for it gets a cuda build, so a plain re-run never drops the GPU.
if grep -Eq '^[[:space:]]+(execution_provider|embed_ep):[[:space:]]*"?cuda"?([[:space:]]|#|$)' "$server_config"; then
  [ "$with_cuda" -eq 1 ] || log "the server config asks for CUDA: building dd-daemon with --features cuda"
  with_cuda=1
elif [ "$with_cuda" -eq 1 ]; then
  log "note: CUDA is installed but not used until the server config sets, under analytics:"
  log "      execution_provider: cuda and embed_ep: cuda (deploy/README.md, Linux GPU)"
fi
if [ "$with_cuda" -eq 1 ]; then
  if [ "$cuda_libs_given" -eq 0 ] && [ -d "$cuda_libs_dest" ] && check_cuda_libs "$cuda_libs_dest" 2>/dev/null; then
    cuda_libs=""
  else
    [ -d "$cuda_libs" ] || die "CUDA libraries not found at $cuda_libs; run tools/fetch-cuda or pass --cuda-libs (deploy/README.md)"
    check_cuda_libs "$cuda_libs" || die "refusing the CUDA libraries in $cuda_libs"
  fi
  command -v nvidia-smi >/dev/null || log "warning: nvidia-smi not found; is the NVIDIA driver installed?"
fi
if [ "$with_ntfy" -eq 1 ] && systemctl is-enabled --quiet ntfy.service 2>/dev/null; then
  log "warning: the apt ntfy.service (system) is enabled too; this install runs its own"
  log "         $NTFY_UNIT on 127.0.0.1:$ntfy_port. Disable the other: sudo systemctl disable --now ntfy"
fi

# ---- build ----
if [ "$skip_build" -eq 0 ]; then
  command -v pnpm >/dev/null || die "pnpm not found (corepack enable)"
  command -v cargo >/dev/null || die "cargo not found; install Rust with rustup (docs/host.md)"
  log "building (pnpm install, web, server, dd-daemon)"
  (
    cd "$REPO"
    pnpm install --frozen-lockfile
    pnpm --filter ./apps/web run build
    pnpm --filter ./apps/server run build
    if [ "$with_cuda" -eq 1 ]; then
      cargo build --release --locked -p dd-daemon --features cuda
    else
      cargo build --release --locked -p dd-daemon
    fi
  )
fi
[ -f "$REPO/apps/server/dist/main.js" ] || die "apps/server/dist/main.js missing; build failed?"
[ -x "$daemon_build" ] || die "$daemon_build missing; build failed?"
check_system_linkage "$daemon_build"

# ---- files ----
mkdir -p "$data_dir"
chmod 700 "$data_dir"
(umask 077 && mkdir -p "$data_dir/bin" "$data_dir/models" "$config_dir")
chmod 700 "$config_dir"
# The configs: copied 0600 (the cameras file holds the camera passwords; it is never printed).
install_file "$server_config" "$server_config_dest" 600
install_file "$cameras" "$cameras_dest" 600
# Renamed into place, so a running daemon keeps its old file until the restart below.
install_file "$daemon_build" "$daemon_dest" 755
go2rtc_args=(--dest "$data_dir/bin/go2rtc")
[ -z "$go2rtc_archive" ] || go2rtc_args+=(--archive "$(abs_path "$go2rtc_archive")")
"$DEPLOY_DIR/install-go2rtc.sh" "${go2rtc_args[@]}" >/dev/null || die "go2rtc install failed"
log "go2rtc: $data_dir/bin/go2rtc"
if [ -n "$model" ]; then
  install_file "$model" "$model_dest" 644 "$model_sha"
else
  log "up to date: $model_dest"
fi
if [ -n "$audio_model" ]; then
  install_file "$audio_model" "$audio_model_dest" 644 "$audio_model_sha"
elif [ -f "$audio_model_dest" ] && [ "$(sha256_of "$audio_model_dest")" = "$audio_model_sha" ]; then
  log "up to date: $audio_model_dest"
fi
if [ -n "$embed_model" ]; then
  install_file "$embed_model" "$embed_model_dest" 644 "$embed_model_sha"
elif [ -f "$embed_model_dest" ] && [ "$(sha256_of "$embed_model_dest")" = "$embed_model_sha" ]; then
  log "up to date: $embed_model_dest"
fi
if [ -n "$pose_model" ]; then
  install_file "$pose_model" "$pose_model_dest" 644 "$pose_model_sha"
elif [ -f "$pose_model_dest" ] && [ "$(sha256_of "$pose_model_dest")" = "$pose_model_sha" ]; then
  log "up to date: $pose_model_dest"
fi
if [ "$with_cuda" -eq 1 ]; then
  (umask 077 && mkdir -p "$data_dir/lib")
  if [ -n "$cuda_libs" ]; then
    install_cuda_libs "$cuda_libs" "$cuda_libs_dest"
  else
    log "up to date: $cuda_libs_dest"
  fi
fi
if [ -n "$vlm_server" ]; then
  install_llama_cpp "$vlm_server" "$data_dir/bin"
elif [ -x "$vlm_server_dest" ]; then
  log "up to date: $vlm_server_dest"
fi
(umask 077 && mkdir -p "$data_dir/models/vlm")
for pair in "$vlm_model|$vlm_model_dest|$VLM_MODEL_SHA256" "$vlm_mmproj|$vlm_mmproj_dest|$VLM_MMPROJ_SHA256"; do
  src="${pair%%|*}" rest="${pair#*|}"
  dest="${rest%%|*}" sha="${rest#*|}"
  if [ -n "$src" ]; then
    install_file "$src" "$dest" 644 "$sha"
  elif [ -f "$dest" ] && [ "$(sha256_of "$dest")" = "$sha" ]; then
    log "up to date: $dest"
  fi
done
if [ -f "$vlm_model_dest" ] &&
  grep -q '^  [a-z]*_sha256: null' <<<"$(sed -n '/^vlm:/,/^[a-z]/p' "$server_config_dest")"; then
  log "note: captions need vlm.model_sha256 and vlm.mmproj_sha256 in $(basename "$server_config")"
  log "      (remove the null lines to use the defaults), then turn them on in Settings"
fi
if [ -n "$gemini_key_file" ]; then
  install_secret_file "$(abs_path "$gemini_key_file")" "$data_dir/secrets/gemini-api-key"
fi
if [ -n "$ntfy_token_file" ]; then
  install_ntfy_token_env "$(abs_path "$ntfy_token_file")" "$ntfy_token_env"
fi
rendered="$data_dir/deploy"
rm -rf "$rendered"
mkdir -p "$rendered"
chmod 700 "$rendered"
render_all "$rendered"

units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$units"
if [ "$with_ntfy" -eq 1 ]; then
  mkdir -p "$data_dir/ntfy"
  chmod 700 "$data_dir/ntfy"
  install -m 600 "$rendered/server.yml" "$data_dir/ntfy/server.yml"
  install -m 644 "$rendered/$NTFY_UNIT" "$units/$NTFY_UNIT"
fi
install -m 644 "$rendered/$SERVER_UNIT" "$units/$SERVER_UNIT"
start_units=("$SERVER_UNIT")
[ "$with_ntfy" -eq 0 ] || start_units=("$NTFY_UNIT" "$SERVER_UNIT")
if command -v systemd-analyze >/dev/null; then
  for unit in "${start_units[@]}"; do
    systemd-analyze --user verify "$units/$unit" >/dev/null 2>&1 ||
      log "warning: systemd-analyze --user verify $units/$unit reports problems"
  done
fi
systemctl --user daemon-reload
# enable + restart: starts a stopped unit and picks up the new build in a running one.
for unit in "${start_units[@]}"; do
  systemctl --user enable --quiet "$unit"
  systemctl --user restart "$unit"
  log "started $unit"
done

log "done. Status: systemctl --user status $SERVER_UNIT; logs: journalctl --user -u $SERVER_UNIT"
