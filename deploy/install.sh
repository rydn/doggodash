#!/usr/bin/env bash
# Builds DoggoDash (web app, server, dd-daemon) and installs it as LaunchAgents of the current
# (auto-login) user. Re-running it upgrades in place: the agents are reloaded with the new build.
#
# Usage: deploy/install.sh [options]
#   --data-dir DIR          server data dir; must match data_dir in the server config
#                           (default: ~/Library/Application Support/DoggoDash)
#   --log-dir DIR           log files, rotated by newsyslog; no spaces allowed
#                           (default: ~/Library/Logs/DoggoDash)
#   --server-config FILE    default: <repo>/config/server.local.yaml
#   --cameras FILE          default: <repo>/config/cameras.local.yaml
#   --node PATH             Node 26 binary (default: node on PATH)
#   --model FILE            RF-DETR N model to install as <data dir>/models/rfdetr-n.onnx; its
#                           sha256 must be RFDETR_N_SHA256 (default: <repo>/models/rfdetr-n.onnx)
#   --audio-model FILE      YAMNet model to install as <data dir>/models/yamnet.onnx; its sha256
#                           must be YAMNET_SHA256 (default: <repo>/models/yamnet.onnx; without
#                           it bark detection stays off, with a warning)
#   --embed-model FILE      DINOv2-S model to install as <data dir>/models/dinov2-s.onnx; its
#                           sha256 must be DINOV2_S_SHA256 (default: <repo>/models/dinov2-s.onnx;
#                           without it dog identity stays off, with a warning)
#   --pose-model FILE       RTMPose-m AP-10K model for <data dir>/models/rtmpose-m-ap10k.onnx;
#                           sha256 RTMPOSE_M_AP10K_SHA256 (default: <repo>/models/
#                           rtmpose-m-ap10k.onnx; without it poses stay off, with a warning)
#   --vlm-server FILE       llama.cpp release archive (llama-<tag>-bin-macos-arm64.tar.gz) whose
#                           whole llama-<tag> directory goes to <data dir>/bin/llama-<tag>, with
#                           <data dir>/bin/llama-server linked to it; its sha256 must be
#                           LLAMA_CPP_ARCHIVE_SHA256 (default: the one tools/fetch-vlm put in
#                           <repo>/models/vlm; without it captions stay off, with a warning)
#   --vlm-model FILE        VLM GGUF for <data dir>/models/vlm/qwen3-vl-2b-instruct-q4_k_m.gguf;
#                           sha256 VLM_MODEL_SHA256 (default: <repo>/models/vlm/
#                           Qwen3VL-2B-Instruct-Q4_K_M.gguf; optional like the archive)
#   --vlm-mmproj FILE       its projector for <data dir>/models/vlm/
#                           qwen3-vl-2b-instruct-mmproj-f16.gguf; sha256 VLM_MMPROJ_SHA256
#                           (default: <repo>/models/vlm/mmproj-Qwen3VL-2B-Instruct-F16.gguf)
#   --skip-build            install the existing build (including target/release/dd-daemon)
#   --ntfy                  also install the ntfy agent; needs --ntfy-base-url
#   --ntfy-bin PATH         default: ntfy on PATH
#   --ntfy-base-url URL     the URL phones use, e.g. https://<mac>.<tailnet>.ts.net:8443
#   --ntfy-port PORT        loopback port ntfy listens on (default: 2586)
#   --ntfy-token-file FILE  file holding the server's ntfy access token; passed to the
#                           server as DOGGODASH_NTFY_TOKEN (the plist is then written 0600)
#   --gemini-key-file FILE  file holding a Google Gemini API key for the optional cloud caption
#                           provider; copied to <data dir>/secrets/gemini-api-key (mode 600)
#                           and never printed. Gemini stays off until chosen in Settings.
#   --newsyslog             install the log rotation file into /etc/newsyslog.d (uses sudo);
#                           without it the sudo command is printed
#   --render-only DIR       only render the files into DIR (no checks, build or launchctl)
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$DEPLOY_DIR/.." && pwd)"
# shellcheck source=lib/common.sh
. "$DEPLOY_DIR/lib/common.sh"

SERVER_LABEL="com.doggodash.server"
NTFY_LABEL="com.doggodash.ntfy"

data_dir="$HOME/Library/Application Support/DoggoDash"
log_dir="$HOME/Library/Logs/DoggoDash"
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
skip_build=0
with_ntfy=0
ntfy_bin=""
ntfy_base_url=""
ntfy_port="2586"
ntfy_token_file=""
gemini_key_file=""
with_newsyslog=0
render_only=""

usage() { sed -n '2,47p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

need_arg() { [ "$2" -ge 2 ] || die "$1 needs a value"; }

while [ $# -gt 0 ]; do
  case "$1" in
  --data-dir) need_arg "$1" $# && data_dir="$2" && shift 2 ;;
  --log-dir) need_arg "$1" $# && log_dir="$2" && shift 2 ;;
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
  --skip-build) skip_build=1 && shift ;;
  --ntfy) with_ntfy=1 && shift ;;
  --ntfy-bin) need_arg "$1" $# && ntfy_bin="$2" && shift 2 ;;
  --ntfy-base-url) need_arg "$1" $# && ntfy_base_url="$2" && shift 2 ;;
  --ntfy-port) need_arg "$1" $# && ntfy_port="$2" && shift 2 ;;
  --ntfy-token-file) need_arg "$1" $# && ntfy_token_file="$2" && shift 2 ;;
  --gemini-key-file) need_arg "$1" $# && gemini_key_file="$2" && shift 2 ;;
  --newsyslog) with_newsyslog=1 && shift ;;
  --render-only) need_arg "$1" $# && render_only="$2" && shift 2 ;;
  -h | --help)
    usage
    exit 0
    ;;
  *) die "unknown argument: $1 (see --help)" ;;
  esac
done

data_dir="$(abs_path "$data_dir")"
log_dir="$(abs_path "$log_dir")"
server_config="$(abs_path "$server_config")"
cameras="$(abs_path "$cameras")"
model="$(abs_path "$model")"
audio_model="$(abs_path "$audio_model")"
embed_model="$(abs_path "$embed_model")"
pose_model="$(abs_path "$pose_model")"
vlm_server="$(abs_path "$vlm_server")"
vlm_model="$(abs_path "$vlm_model")"
vlm_mmproj="$(abs_path "$vlm_mmproj")"
for pair in "data dir=$data_dir" "log dir=$log_dir" "server config=$server_config" \
  "cameras file=$cameras" "model=$model" "audio model=$audio_model" \
  "embed model=$embed_model" "pose model=$pose_model" "vlm server=$vlm_server" "vlm model=$vlm_model" \
  "vlm mmproj=$vlm_mmproj" "repo=$REPO"; do
  check_path_chars "${pair%%=*}" "${pair#*=}"
done
if [ -n "$gemini_key_file" ]; then
  [ -f "$gemini_key_file" ] || die "Gemini key file not found"
fi
# Where the server looks for them by default (analytics.binary, .model, .audio_model and
# .embed_model).
daemon_dest="$data_dir/bin/dd-daemon"
model_dest="$data_dir/models/rfdetr-n.onnx"
audio_model_dest="$data_dir/models/yamnet.onnx"
embed_model_dest="$data_dir/models/dinov2-s.onnx"
pose_model_dest="$data_dir/models/rtmpose-m-ap10k.onnx"
# vlm.server_binary, .model and .mmproj defaults (VLM_MODEL_FILE / VLM_MMPROJ_FILE in
# packages/shared).
vlm_server_dest="$data_dir/bin/llama-server"
vlm_model_dest="$data_dir/models/vlm/qwen3-vl-2b-instruct-q4_k_m.gguf"
vlm_mmproj_dest="$data_dir/models/vlm/qwen3-vl-2b-instruct-mmproj-f16.gguf"
# cargo resolves a relative CARGO_TARGET_DIR against the directory it runs in (the repo).
daemon_build="$(cd "$REPO" && abs_path "${CARGO_TARGET_DIR:-target}")/release/dd-daemon"
case "$log_dir" in
*" "*) die "log dir must not contain spaces (newsyslog cannot quote file names)" ;;
esac
case "$ntfy_port" in
'' | *[!0-9]*) die "--ntfy-port must be a number" ;;
esac

if [ -z "$node" ]; then node="$(command -v node || true)"; fi
if [ "$with_ntfy" -eq 1 ] && [ -z "$ntfy_bin" ]; then ntfy_bin="$(command -v ntfy || true)"; fi
if [ -n "$render_only" ]; then
  # Rendering needs no real binaries; placeholders keep the output well formed.
  [ -n "$node" ] || node="/usr/local/bin/node"
  [ -n "$ntfy_bin" ] || ntfy_bin="/usr/local/bin/ntfy"
  [ -n "$ntfy_base_url" ] || ntfy_base_url="https://doggodash.example.ts.net:8443"
fi
[ -n "$node" ] || die "node not found; pass --node"
node="$(abs_path "$node")"
check_path_chars "node" "$node"
if [ "$with_ntfy" -eq 1 ]; then
  [ -n "$ntfy_bin" ] || die "ntfy not found (brew install ntfy); pass --ntfy-bin"
  [ -n "$ntfy_base_url" ] || die "--ntfy needs --ntfy-base-url"
  ntfy_bin="$(abs_path "$ntfy_bin")"
  check_path_chars "ntfy binary" "$ntfy_bin"
  check_path_chars "ntfy base url" "$ntfy_base_url"
fi

# render_all <out-dir>: writes every file for this install into out-dir.
render_all() {
  local out="$1"
  mkdir -p "$out"
  local token="" entry="" content
  if [ -n "$ntfy_token_file" ]; then
    [ -f "$ntfy_token_file" ] || die "ntfy token file not found"
    token="$(tr -d '[:space:]' <"$ntfy_token_file")"
    case "$token" in
    tk_*[!A-Za-z0-9_]*) die "ntfy token file must hold just the tk_... token" ;;
    tk_?*) ;;
    *) die "ntfy token file must hold just the tk_... token" ;;
    esac
    entry="<key>DOGGODASH_NTFY_TOKEN</key><string>$token</string>"
  fi
  # The token goes into the plist only through shell builtins (never argv, so never visible
  # in ps), and the file is created 0600 from the start (umask 077): no readable window.
  (
    umask 077
    render_template "$DEPLOY_DIR/launchd/$SERVER_LABEL.plist.template" "$out/$SERVER_LABEL.plist" xml \
      "NODE=$node" "REPO=$REPO" "SERVER_CONFIG=$server_config" "CAMERAS=$cameras" \
      "LOG_DIR=$log_dir"
    content="$(cat "$out/$SERVER_LABEL.plist")"
    printf '%s\n' "${content//'<!--ntfy-token-entry-->'/$entry}" >"$out/$SERVER_LABEL.plist"
    if [ -n "$token" ]; then chmod 600 "$out/$SERVER_LABEL.plist"; fi
  ) || exit 1
  render_template "$DEPLOY_DIR/newsyslog.d/doggodash.conf.template" "$out/doggodash.conf" raw \
    "LOG_DIR=$log_dir" "OWNER=$(id -un)" "GROUP=$(id -gn)"
  if [ "$with_ntfy" -eq 1 ]; then
    render_template "$DEPLOY_DIR/launchd/$NTFY_LABEL.plist.template" "$out/$NTFY_LABEL.plist" xml \
      "NTFY=$ntfy_bin" "NTFY_CONFIG=$data_dir/ntfy/server.yml" "DATA_DIR=$data_dir" \
      "LOG_DIR=$log_dir"
    render_template "$DEPLOY_DIR/ntfy/server.yml.template" "$out/server.yml" raw \
      "NTFY_BASE_URL=$ntfy_base_url" "NTFY_PORT=$ntfy_port" "DATA_DIR=$data_dir"
  fi
  local plist
  for plist in "$out"/*.plist; do
    plutil -lint -s "$plist" || die "rendered plist is invalid: $(basename "$plist")"
  done
}

if [ -n "$render_only" ]; then
  render_all "$(abs_path "$render_only")"
  log "rendered into $render_only"
  exit 0
fi

# ---- checks ----
[ "$(uname -s)" = Darwin ] || die "macOS only (deploy/linux/install.sh is the Linux installer)"
[ "$(id -u)" -ne 0 ] || die "run as the DoggoDash user, not root (LaunchAgents live in the user's session)"
major="$(node_major "$node")"
[ "$major" = 26 ] || die "Node 26 required, $node reports major '${major:-none}'"
for f in "$server_config" "$cameras"; do
  [ -f "$f" ] || die "missing $(basename "$f"); see deploy/README.md"
  mode="$(stat -f '%Lp' "$f")"
  [ "$mode" = 600 ] || die "$(basename "$f") must be mode 600 (chmod 600 it); it is $mode"
done
if [ ! -x "$data_dir/bin/go2rtc" ]; then
  log "warning: no go2rtc at $data_dir/bin/go2rtc; run deploy/install-go2rtc.sh unless"
  log "         go2rtc.binary in the server config points elsewhere"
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
# The YAMNet model (bark detection) is optional: without it the daemon reports audio no_model.
audio_model_sha="$(yamnet_sha256 "$REPO")" || exit 1
audio_model="$(optional_model_source "$audio_model" "$audio_model_dest" "$audio_model_sha" \
  "$audio_model_required" "bark detection stays off (audio no_model) until it is installed; export it (tools/export-yamnet, models/MODELS.md) and re-run")" ||
  exit 1
# The DINOv2-S model (dog identity) is optional too: without it the daemon reports embed no_model.
embed_model_sha="$(dinov2_s_sha256 "$REPO")" || exit 1
embed_model="$(optional_model_source "$embed_model" "$embed_model_dest" "$embed_model_sha" \
  "$embed_model_required" "dog identity stays off (embeddings no_model) until it is installed; export it (tools/export-dinov2, models/MODELS.md) and re-run")" ||
  exit 1
pose_model_sha="$(rtmpose_sha256 "$REPO")" || exit 1
pose_model="$(optional_model_source "$pose_model" "$pose_model_dest" "$pose_model_sha" \
  "$pose_model_required" "poses stay off (pose no_model) until it is installed; export it (tools/export-rtmpose, models/MODELS.md) and re-run")" ||
  exit 1
# The VLM (captions, off by default) is optional too: llama-server plus the GGUF and projector
# from tools/fetch-vlm. Without them the VLM status is no_model. Checked before the build.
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
    cargo build --release --locked -p dd-daemon
  )
fi
[ -f "$REPO/apps/server/dist/main.js" ] || die "apps/server/dist/main.js missing; build failed?"
[ -x "$daemon_build" ] || die "$daemon_build missing; build failed?"
check_system_linkage "$daemon_build"

# ---- files ----
mkdir -p "$data_dir" "$log_dir"
chmod 700 "$data_dir" "$log_dir"
(umask 077 && mkdir -p "$data_dir/bin" "$data_dir/models")
# Renamed into place, so a running daemon keeps its old file until the server reload below
# restarts it with the new one.
install_file "$daemon_build" "$daemon_dest" 755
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
# The hashes default to the installed files; a config from before they did sets them to null.
if [ -f "$vlm_model_dest" ] && [ -f "$server_config" ] &&
  grep -q '^  [a-z]*_sha256: null' <<<"$(sed -n '/^vlm:/,/^[a-z]/p' "$server_config")"; then
  log "note: captions need vlm.model_sha256 and vlm.mmproj_sha256 in $(basename "$server_config")"
  log "      (remove the null lines to use the defaults), then turn them on in Settings"
fi
# The optional Gemini key: the server's default vlm.gemini.api_key_file. Never printed.
if [ -n "$gemini_key_file" ]; then
  install_secret_file "$(abs_path "$gemini_key_file")" "$data_dir/secrets/gemini-api-key"
fi
rendered="$data_dir/deploy"
rm -rf "$rendered"
mkdir -p "$rendered"
chmod 700 "$rendered"
render_all "$rendered"

agents="$HOME/Library/LaunchAgents"
mkdir -p "$agents"
uid="$(id -u)"

# load_agent <label> <rendered plist>
load_agent() {
  local label="$1" src="$2" dst="$agents/$1.plist" mode=644
  [ "$(stat -f '%Lp' "$src")" = 600 ] && mode=600
  launchctl bootout "gui/$uid/$label" 2>/dev/null || true
  (umask 077 && install -m "$mode" "$src" "$dst") || die "cannot install $dst"
  launchctl enable "gui/$uid/$label"
  # bootout returns before the old job is fully gone; bootstrap fails until it is.
  local tries=0
  until launchctl bootstrap "gui/$uid" "$dst" 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 10 ] || die "launchctl bootstrap failed for $label"
    sleep 1
  done
  log "loaded $label"
}

if [ "$with_ntfy" -eq 1 ]; then
  mkdir -p "$data_dir/ntfy"
  chmod 700 "$data_dir/ntfy"
  install -m 600 "$rendered/server.yml" "$data_dir/ntfy/server.yml"
  load_agent "$NTFY_LABEL" "$rendered/$NTFY_LABEL.plist"
fi
load_agent "$SERVER_LABEL" "$rendered/$SERVER_LABEL.plist"

newsyslog_cmd="sudo install -m 644 -o root -g wheel '$rendered/doggodash.conf' /etc/newsyslog.d/doggodash.conf"
if [ "$with_newsyslog" -eq 1 ]; then
  sudo install -m 644 -o root -g wheel "$rendered/doggodash.conf" /etc/newsyslog.d/doggodash.conf
  log "installed /etc/newsyslog.d/doggodash.conf"
elif ! cmp -s "$rendered/doggodash.conf" /etc/newsyslog.d/doggodash.conf 2>/dev/null; then
  log "log rotation is not installed or out of date; run:"
  log "  $newsyslog_cmd"
fi

log "done. Status: launchctl print gui/$uid/$SERVER_LABEL | head; logs in $log_dir"
