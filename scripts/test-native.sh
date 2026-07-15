#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOLS_ROOT="$ROOT_DIR/native/linuxmuster-tools/usr/lib/python3/dist-packages"
API_ROOT="$ROOT_DIR/native/linuxmuster-api/usr/lib/python3/dist-packages"
TOOLS_TESTS="$TOOLS_ROOT/linuxmusterTools/linbo/pytests"
API_TESTS="$API_ROOT/linuxmusterApi/pytests"
WINDOWS_TESTS="$ROOT_DIR/windows/pytests"

python3 -m compileall -q "$TOOLS_ROOT" "$API_ROOT" "$WINDOWS_TESTS"
python3 -m ruff check "$ROOT_DIR/native" "$WINDOWS_TESTS"

PYTHONPATH="$TOOLS_ROOT${PYTHONPATH:+:$PYTHONPATH}" \
    python3 -m pytest "$TOOLS_TESTS"

PYTHONPATH="$TOOLS_ROOT:$API_ROOT${PYTHONPATH:+:$PYTHONPATH}" \
    python3 -m pytest "$API_TESTS"

python3 -m pytest "$WINDOWS_TESTS"
