# Sourced by the Claude and Codex Stop hooks after resolving PLUGIN_DIR.
INGEST_MJS="$PLUGIN_DIR/dist/ingest.mjs"

export OHMYC_HOME="${OHMYC_HOME:-$HOME/.config/ohmyc}"

log_error() { echo "[timeline] $1" >&2; }
log_info()  { echo "[timeline] $1" >&2; }

if ! command -v node >/dev/null 2>&1; then
  log_error "node not found on PATH. Cannot ingest session."
  exit 0
fi

if [ ! -f "$INGEST_MJS" ]; then
  log_error "ingest bundle not found at $INGEST_MJS (did you run \`bun run build\`?)"
  exit 0
fi

transcript_size() {
  stat -f%z "$1" 2>/dev/null || stat -c%s "$1" 2>/dev/null || echo 0
}
