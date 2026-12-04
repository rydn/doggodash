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
