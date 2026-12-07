#!/usr/bin/env bash
# Self-test for the deploy scripts. Touches nothing outside a temp dir: no launchctl, no sudo,
# no cameras.
#   1. shellcheck on every script
#   2. install.sh --render-only: plists pass plutil -lint, values are XML-escaped, no
#      placeholder is left, newsyslog lines have the expected fields, token file handling
#   3. dd-daemon and model install (the lib/common.sh helpers install.sh uses): the RF-DETR,
#      YAMNet and DINOv2-S hashes agree everywhere they are written down, the YAMNet and DINOv2-S
#      models are optional unless --audio-model / --embed-model names them, a model with another
#      sha256 is refused and leaves
#      nothing behind, installs rename into place and are idempotent, and the linkage check
#      refuses non-system libraries (and passes target/release/dd-daemon when it is built);
#      llama.cpp (VLM) installs its whole directory with the pinned sha256 and build; the
#      Gemini key file (--gemini-key-file) is installed 0600 and never printed
#   4. install-go2rtc.sh refuses a tampered archive and leaves the destination absent
#   5. install-go2rtc.sh installs the pinned release (downloaded, or the archive named by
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

# 3. dd-daemon and model install. Helpers run in subshells: their die() exits.
# shellcheck source=lib/common.sh
. "$DEPLOY_DIR/lib/common.sh"
repo="$(cd "$DEPLOY_DIR/.." && pwd)"
sha="$(rfdetr_n_sha256 "$repo")" || fail "RFDETR_N_SHA256 not found in packages/shared"
# "- **sha256:** `<hex>`" in the RF-DETR N section (the "." match the backticks)
doc_sha="$(sed -n '/^### RF-DETR N$/,/^- \*\*sha256:\*\*/s/^- \*\*sha256:\*\* .\([0-9a-f]\{64\}\).$/\1/p' \
  "$repo/models/MODELS.md")"
[ "$doc_sha" = "$sha" ] || fail "RFDETR_N_SHA256 differs from the RF-DETR N sha256 in models/MODELS.md"
# Only the analytics block: vlm has a model_sha256 of its own.
example_sha="$(sed -n '/^analytics:/,/^[a-z]/ s/^  model_sha256: "\([0-9a-f]\{64\}\)"$/\1/p' "$repo/config/server.example.yaml")"
[ "$example_sha" = "$sha" ] || fail "RFDETR_N_SHA256 differs from model_sha256 in config/server.example.yaml"
ok "model sha256 agrees in packages/shared, models/MODELS.md and the example config"

models="$tmp/data dir & more/models"
mkdir -p "$models" "$tmp/src" "$tmp/daemon-bin"
printf 'not a model\n' >"$tmp/src/model.onnx"
if (install_file "$tmp/src/model.onnx" "$models/rfdetr-n.onnx" 644 "$sha") 2>/dev/null; then
  fail "install_file accepted a model with another sha256"
fi
[ -z "$(ls -A "$models")" ] || fail "a refused model left files behind"
good="$(sha256_of "$tmp/src/model.onnx")"
(install_file "$tmp/src/model.onnx" "$models/rfdetr-n.onnx" 644 "$good") 2>/dev/null ||
  fail "install_file with the matching sha256"
cmp -s "$tmp/src/model.onnx" "$models/rfdetr-n.onnx" || fail "installed model differs from its source"
[ "$(stat -f '%Lp' "$models/rfdetr-n.onnx")" = 644 ] || fail "model mode"
[ "$(ls -A "$models")" = rfdetr-n.onnx ] || fail "install left a staged file behind"
case "$( (install_file "$tmp/src/model.onnx" "$models/rfdetr-n.onnx" 644 "$good") 2>&1)" in
*"up to date"*) ;;
*) fail "installing the same model again was not a no-op" ;;
esac
ok "model with another sha256 refused; matching model installed, idempotent"

# The YAMNet model (bark detection): the same hash checks; it is optional unless --audio-model.
ysha="$(yamnet_sha256 "$repo")" || fail "YAMNET_SHA256 not found in packages/shared"
ydoc_sha="$(sed -n '/^### YAMNet$/,/^- \*\*sha256:\*\*/s/^- \*\*sha256:\*\* .\([0-9a-f]\{64\}\).$/\1/p' \
  "$repo/models/MODELS.md")"
[ "$ydoc_sha" = "$ysha" ] || fail "YAMNET_SHA256 differs from the YAMNet sha256 in models/MODELS.md"
yexample_sha="$(sed -n 's/^  audio_model_sha256: "\([0-9a-f]\{64\}\)"$/\1/p' "$repo/config/server.example.yaml")"
[ "$yexample_sha" = "$ysha" ] ||
  fail "YAMNET_SHA256 differs from audio_model_sha256 in config/server.example.yaml"
ok "YAMNet sha256 agrees in packages/shared, models/MODELS.md and the example config"

ymodels="$tmp/yamnet models"
mkdir -p "$ymodels"
ydest="$ymodels/yamnet.onnx"
# Missing and optional: a warning, nothing to install.
out="$( (optional_model_source "$tmp/src/absent.onnx" "$ydest" "$ysha" 0 "audio stays off") 2>&1 >/dev/null)" ||
  fail "a missing optional audio model failed the install"
case "$out" in *"warning: no model"*"audio stays off"*) ;; *) fail "no warning for a missing audio model" ;; esac
[ -z "$( (optional_model_source "$tmp/src/absent.onnx" "$ydest" "$ysha" 0 x) 2>/dev/null)" ] ||
  fail "a missing optional audio model was selected"
# Missing but named with --audio-model: refused.
if (optional_model_source "$tmp/src/absent.onnx" "$ydest" "$ysha" 1 x) 2>/dev/null; then
  fail "a missing --audio-model was accepted"
fi
# Another sha256: refused, optional or not.
for required in 0 1; do
  if (optional_model_source "$tmp/src/model.onnx" "$ydest" "$ysha" "$required" x) 2>/dev/null; then
    fail "an audio model with another sha256 was accepted (required=$required)"
  fi
done
# Matching: selected, installed, then up to date (nothing selected).
[ "$( (optional_model_source "$tmp/src/model.onnx" "$ydest" "$good" 0 x) 2>/dev/null)" = "$tmp/src/model.onnx" ] ||
  fail "a matching audio model was not selected"
(install_file "$tmp/src/model.onnx" "$ydest" 644 "$good") 2>/dev/null || fail "install_file (audio model)"
[ -z "$( (optional_model_source "$tmp/src/absent.onnx" "$ydest" "$good" 1 x) 2>/dev/null)" ] ||
  fail "an installed audio model with the right sha256 was selected again"
[ "$(ls -A "$ymodels")" = yamnet.onnx ] || fail "audio model install left a staged file behind"
ok "audio model: missing is a warning (an error with --audio-model), another sha256 refused, installed once"

# The DINOv2-S model (dog identity): the same hash checks; optional unless --embed-model.
esha="$(dinov2_s_sha256 "$repo")" || fail "DINOV2_S_SHA256 not found in packages/shared"
edoc_sha="$(sed -n '/^### DINOv2-S$/,/^- \*\*sha256:\*\*/s/^- \*\*sha256:\*\* .\([0-9a-f]\{64\}\).$/\1/p' \
  "$repo/models/MODELS.md")"
[ "$edoc_sha" = "$esha" ] || fail "DINOV2_S_SHA256 differs from the DINOv2-S sha256 in models/MODELS.md"
eexample_sha="$(sed -n 's/^  embed_model_sha256: "\([0-9a-f]\{64\}\)"$/\1/p' "$repo/config/server.example.yaml")"
[ "$eexample_sha" = "$esha" ] ||
  fail "DINOV2_S_SHA256 differs from embed_model_sha256 in config/server.example.yaml"
ok "DINOv2-S sha256 agrees in packages/shared, models/MODELS.md and the example config"

emodels="$tmp/dinov2 models"
mkdir -p "$emodels"
edest="$emodels/dinov2-s.onnx"
out="$( (optional_model_source "$tmp/src/absent.onnx" "$edest" "$esha" 0 "dog identity stays off") 2>&1 >/dev/null)" ||
  fail "a missing optional embedding model failed the install"
case "$out" in *"warning: no model"*"dog identity stays off"*) ;; *) fail "no warning for a missing embedding model" ;; esac
if (optional_model_source "$tmp/src/absent.onnx" "$edest" "$esha" 1 x) 2>/dev/null; then
  fail "a missing --embed-model was accepted"
fi
for required in 0 1; do
  if (optional_model_source "$tmp/src/model.onnx" "$edest" "$esha" "$required" x) 2>/dev/null; then
    fail "an embedding model with another sha256 was accepted (required=$required)"
  fi
done
if (install_file "$tmp/src/model.onnx" "$edest" 644 "$esha") 2>/dev/null; then
  fail "install_file accepted an embedding model with another sha256"
fi
[ -z "$(ls -A "$emodels")" ] || fail "a refused embedding model left files behind"
[ "$( (optional_model_source "$tmp/src/model.onnx" "$edest" "$good" 0 x) 2>/dev/null)" = "$tmp/src/model.onnx" ] ||
  fail "a matching embedding model was not selected"
(install_file "$tmp/src/model.onnx" "$edest" 644 "$good") 2>/dev/null || fail "install_file (embedding model)"
[ -z "$( (optional_model_source "$tmp/src/absent.onnx" "$edest" "$good" 1 x) 2>/dev/null)" ] ||
  fail "an installed embedding model with the right sha256 was selected again"
[ "$(ls -A "$emodels")" = dinov2-s.onnx ] || fail "embedding model install left a staged file behind"
# install.sh wires it: the option, the destination the server expects and the sha check.
grep -q -- '--embed-model) need_arg' "$DEPLOY_DIR/install.sh" || fail "install.sh has no --embed-model"
# shellcheck disable=SC2016 # literal text of install.sh, not expansions
grep -q 'embed_model_dest="$data_dir/models/dinov2-s.onnx"' "$DEPLOY_DIR/install.sh" ||
  fail "install.sh does not install to <data dir>/models/dinov2-s.onnx"
# shellcheck disable=SC2016
grep -q 'install_file "$embed_model" "$embed_model_dest" 644 "$embed_model_sha"' "$DEPLOY_DIR/install.sh" ||
  fail "install.sh does not check the embedding model's sha256"
ok "embedding model: missing is a warning (an error with --embed-model), another sha256 refused, installed once"

printf '#!/bin/sh\necho 1\n' >"$tmp/src/dd-daemon"
(install_file "$tmp/src/dd-daemon" "$tmp/daemon-bin/dd-daemon" 755) 2>/dev/null || fail "install_file (binary)"
inode="$(stat -f '%i' "$tmp/daemon-bin/dd-daemon")"
exec 3<"$tmp/daemon-bin/dd-daemon" # stands in for a running daemon
printf '#!/bin/sh\necho 2\n' >"$tmp/src/dd-daemon"
(install_file "$tmp/src/dd-daemon" "$tmp/daemon-bin/dd-daemon" 755) 2>/dev/null || fail "install_file (upgrade)"
[ "$(stat -f '%i' "$tmp/daemon-bin/dd-daemon")" != "$inode" ] || fail "upgrade rewrote the binary in place"
[ "$(sed -n 2p <&3)" = "echo 1" ] || fail "upgrade changed the file a running process has open"
exec 3<&-
[ "$(stat -f '%Lp' "$tmp/daemon-bin/dd-daemon")" = 755 ] || fail "binary mode"
ok "binary upgrade renames a new file into place"

mkdir -p "$tmp/stub"
cat >"$tmp/stub/otool" <<'EOF'
#!/bin/sh
cat "$STUB_OTOOL_OUTPUT"
EOF
chmod +x "$tmp/stub/otool"
# otool_fixture <file> <library>...: what otool -L prints for a binary loading these libraries
otool_fixture() {
  local file="$1" lib
  shift
  printf 'dd-daemon:\n' >"$file"
  for lib in "$@"; do
    printf '\t%s (compatibility version 1.0.0, current version 1.0.0)\n' "$lib" >>"$file"
  done
}
# linkage_ok <fixture>: check_system_linkage with otool replaced by the fixture's output
linkage_ok() {
  (
    export PATH="$tmp/stub:$PATH" STUB_OTOOL_OUTPUT="$1"
    check_system_linkage dd-daemon
  ) 2>/dev/null
}
otool_fixture "$tmp/otool-system" /usr/lib/libc++.1.dylib /usr/lib/libSystem.B.dylib \
  /System/Library/Frameworks/CoreML.framework/Versions/A/CoreML
otool_fixture "$tmp/otool-ort" /usr/lib/libSystem.B.dylib @rpath/libonnxruntime.1.22.0.dylib
otool_fixture "$tmp/otool-brew" /usr/lib/libSystem.B.dylib /opt/homebrew/opt/xz/lib/liblzma.5.dylib
linkage_ok "$tmp/otool-system" || fail "linkage check refused system libraries"
if linkage_ok "$tmp/otool-ort"; then fail "linkage check accepted a dynamic onnxruntime"; fi
if linkage_ok "$tmp/otool-brew"; then fail "linkage check accepted a Homebrew library"; fi
ok "linkage check accepts only libraries macOS ships"
if [ -x "$repo/target/release/dd-daemon" ]; then
  (check_system_linkage "$repo/target/release/dd-daemon") || fail "target/release/dd-daemon linkage"
  ok "target/release/dd-daemon loads system libraries only (onnxruntime is linked statically)"
else
  printf 'skip release dd-daemon linkage (no target/release/dd-daemon)\n'
fi

# 3b. llama.cpp (the VLM server): the whole llama-<tag> directory, sha256-checked, linked as
# <bin>/llama-server, idempotent; libraries must be macOS ones or siblings in that directory.
mkdir -p "$tmp/llama-dir"
: >"$tmp/llama-dir/libmtmd.1.dylib"
otool_fixture "$tmp/otool-llama" /usr/lib/libSystem.B.dylib @rpath/libmtmd.1.dylib \
  /System/Library/Frameworks/Metal.framework/Versions/A/Metal
otool_fixture "$tmp/otool-llama-missing" /usr/lib/libSystem.B.dylib @rpath/libggml-cuda.dylib
otool_fixture "$tmp/otool-llama-brew" @rpath/libmtmd.1.dylib /opt/homebrew/lib/libcurl.4.dylib
bundle_ok() {
  (
    export PATH="$tmp/stub:$PATH" STUB_OTOOL_OUTPUT="$1"
    check_bundle_linkage "$tmp/llama-dir" llama-server
  ) 2>/dev/null
}
bundle_ok "$tmp/otool-llama" || fail "bundle linkage refused a sibling library"
if bundle_ok "$tmp/otool-llama-missing"; then fail "bundle linkage accepted a missing sibling"; fi
if bundle_ok "$tmp/otool-llama-brew"; then fail "bundle linkage accepted a Homebrew library"; fi
# make_llama_archive <file> <build>: a stand-in release archive (script binary + one dylib)
make_llama_archive() {
  local d="$tmp/llama-src-$2"
  mkdir -p "$d/llama-$LLAMA_CPP_TAG"
  printf '#!/bin/sh\necho "version: 1.1.1-dev (build %s, commit 0000000)"\n' "$2" \
    >"$d/llama-$LLAMA_CPP_TAG/llama-server"
  chmod +x "$d/llama-$LLAMA_CPP_TAG/llama-server"
  : >"$d/llama-$LLAMA_CPP_TAG/libmtmd.1.dylib"
  tar -czf "$1" -C "$d" "llama-$LLAMA_CPP_TAG"
}
make_llama_archive "$tmp/llama.tar.gz" "${LLAMA_CPP_TAG#b}"
make_llama_archive "$tmp/llama-other.tar.gz" 1
llama_install() { # <archive> <bin dir> <pinned sha>
  (
    export PATH="$tmp/stub:$PATH" STUB_OTOOL_OUTPUT="$tmp/otool-llama"
    LLAMA_CPP_ARCHIVE_SHA256="$3"
    install_llama_cpp "$1" "$2"
  )
}
llama_sha="$(sha256_of "$tmp/llama.tar.gz")"
mkdir -p "$tmp/llama-bin"
llama_install "$tmp/llama.tar.gz" "$tmp/llama-bin" "$llama_sha" 2>/dev/null || fail "install_llama_cpp"
[ "$(readlink "$tmp/llama-bin/llama-server")" = "llama-$LLAMA_CPP_TAG/llama-server" ] ||
  fail "llama-server is not linked into llama-$LLAMA_CPP_TAG"
[ -e "$tmp/llama-bin/llama-$LLAMA_CPP_TAG/libmtmd.1.dylib" ] || fail "sibling dylibs not installed"
grep -q "build ${LLAMA_CPP_TAG#b}," <<<"$("$tmp/llama-bin/llama-server")" ||
  fail "linked llama-server does not run"
again="$(llama_install "$tmp/llama.tar.gz" "$tmp/llama-bin" "$llama_sha" 2>&1)" || fail "second llama install"
case "$again" in *"up to date"*) ;; *) fail "second llama install was not a no-op" ;; esac
mkdir -p "$tmp/llama-bad"
if llama_install "$tmp/llama.tar.gz" "$tmp/llama-bad" "$(printf '0%.0s' {1..64})" 2>/dev/null; then
  fail "install_llama_cpp accepted an archive with another sha256"
fi
if llama_install "$tmp/llama-other.tar.gz" "$tmp/llama-bad" "$(sha256_of "$tmp/llama-other.tar.gz")" 2>/dev/null; then
  fail "install_llama_cpp accepted another build"
fi
[ -z "$(ls -A "$tmp/llama-bad")" ] || fail "a refused llama install left files behind"
# install.sh wires it, and the model files go where the server looks by default.
grep -q -- '--vlm-server) need_arg' "$DEPLOY_DIR/install.sh" || fail "install.sh has no --vlm-server"
# shellcheck disable=SC2016
grep -q 'install_llama_cpp "$vlm_server" "$data_dir/bin"' "$DEPLOY_DIR/install.sh" ||
  fail "install.sh does not install llama.cpp into <data dir>/bin"
grep -q 'models/vlm/qwen3-vl-2b-instruct-q4_k_m.gguf' "$DEPLOY_DIR/install.sh" ||
  fail "install.sh does not install the VLM to its default path"
grep -q 'VLM_MODEL_FILE = "vlm/qwen3-vl-2b-instruct-q4_k_m.gguf"' "$repo/packages/shared/src/server-config.ts" ||
  fail "VLM_MODEL_FILE changed: update install.sh"
grep -q 'VLM_MMPROJ_FILE = "vlm/qwen3-vl-2b-instruct-mmproj-f16.gguf"' "$repo/packages/shared/src/server-config.ts" ||
  fail "VLM_MMPROJ_FILE changed: update install.sh"
grep -q "$VLM_MODEL_SHA256" "$repo/models/MODELS.md" || fail "VLM_MODEL_SHA256 is not in models/MODELS.md"
grep -q "$VLM_MMPROJ_SHA256" "$repo/models/MODELS.md" || fail "VLM_MMPROJ_SHA256 is not in models/MODELS.md"
grep -q "$VLM_MODEL_SHA256" "$repo/config/server.example.yaml" || fail "VLM_MODEL_SHA256 is not in the example config"
[ "$(shared_sha256 "$repo" QWEN3_VL_2B_Q4_K_M_SHA256)" = "$VLM_MODEL_SHA256" ] ||
  fail "VLM_MODEL_SHA256 differs from QWEN3_VL_2B_Q4_K_M_SHA256 in packages/shared"
[ "$(shared_sha256 "$repo" QWEN3_VL_2B_MMPROJ_F16_SHA256)" = "$VLM_MMPROJ_SHA256" ] ||
  fail "VLM_MMPROJ_SHA256 differs from QWEN3_VL_2B_MMPROJ_F16_SHA256 in packages/shared"
[ "$(sed -n '/^vlm:/,/^[a-z]/ s/^  model_sha256: "\([0-9a-f]\{64\}\)"$/\1/p' "$repo/config/server.example.yaml")" = \
  "$VLM_MODEL_SHA256" ] || fail "vlm.model_sha256 in the example config is not VLM_MODEL_SHA256"
[ "$(sed -n '/^vlm:/,/^[a-z]/ s/^  mmproj_sha256: "\([0-9a-f]\{64\}\)"$/\1/p' "$repo/config/server.example.yaml")" = \
  "$VLM_MMPROJ_SHA256" ] || fail "vlm.mmproj_sha256 in the example config is not VLM_MMPROJ_SHA256"
psha="$(rtmpose_sha256 "$repo")" || fail "RTMPOSE_M_AP10K_SHA256 not found in packages/shared"
grep -q "$psha" "$repo/models/MODELS.md" || fail "RTMPOSE_M_AP10K_SHA256 is not in models/MODELS.md"
ok "llama.cpp: whole directory installed and linked, sha256 and build checked, idempotent"

# The optional Gemini key (--gemini-key-file): 0600 in a 0700 dir, trimmed, never printed.
printf '  test-key-not-real \n' >"$tmp/gemini-key"
keyout="$( (install_secret_file "$tmp/gemini-key" "$tmp/kd/secrets/gemini-api-key") 2>&1)" ||
  fail "install_secret_file"
[ "$(cat "$tmp/kd/secrets/gemini-api-key")" = "test-key-not-real" ] || fail "secret file content"
[ "$(stat -f '%Lp' "$tmp/kd/secrets/gemini-api-key")" = 600 ] || fail "secret file mode"
[ "$(stat -f '%Lp' "$tmp/kd/secrets")" = 700 ] || fail "secrets dir mode"
[ "$(ls -A "$tmp/kd/secrets")" = gemini-api-key ] || fail "secret install left a staged file behind"
case "$keyout" in *test-key-not-real*) fail "install_secret_file printed the key" ;; esac
printf 'k\303\251y\n' >"$tmp/bad-key"
if (install_secret_file "$tmp/bad-key" "$tmp/kd2/k") 2>/dev/null; then
  fail "install_secret_file accepted a key that is not printable ASCII"
fi
printf '\n' >"$tmp/empty-key"
if (install_secret_file "$tmp/empty-key" "$tmp/kd3/k") 2>/dev/null; then
  fail "install_secret_file accepted an empty key"
fi
grep -q -- '--gemini-key-file) need_arg' "$DEPLOY_DIR/install.sh" || fail "install.sh has no --gemini-key-file"
# shellcheck disable=SC2016 # literal text of install.sh, not expansions
grep -q 'install_secret_file "$(abs_path "$gemini_key_file")" "$data_dir/secrets/gemini-api-key"' \
  "$DEPLOY_DIR/install.sh" || fail "install.sh does not install the key to <data dir>/secrets/gemini-api-key"
ok "Gemini key file installed 0600, trimmed, never printed"

# 4. tampered archive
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

# 5. real install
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
