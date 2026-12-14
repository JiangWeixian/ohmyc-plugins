#!/bin/sh
# Compatibility entry for hooks installed before the per-agent layout.
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 0
exec "$SCRIPT_DIR/claude/ingest.sh" "$@"
