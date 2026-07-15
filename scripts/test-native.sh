#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOLS_ROOT="$ROOT_DIR/native/linuxmuster-tools/usr/lib/python3/dist-packages"
API_ROOT="$ROOT_DIR/native/linuxmuster-api/usr/lib/python3/dist-packages"
TOOLS_TESTS="$TOOLS_ROOT/linuxmusterTools/linbo/pytests"
API_TESTS="$API_ROOT/linuxmusterApi/pytests"

python3 -m compileall -q "$TOOLS_ROOT" "$API_ROOT"

if command -v ruff >/dev/null 2>&1; then
    ruff check "$ROOT_DIR/native"
fi

PYTHONPATH="$TOOLS_ROOT${PYTHONPATH:+:$PYTHONPATH}" \
    python3 -m pytest "$TOOLS_TESTS"

PYTHONPATH="$TOOLS_ROOT:$API_ROOT${PYTHONPATH:+:$PYTHONPATH}" \
    python3 -m pytest "$API_TESTS"
