#!/bin/bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME_DIR="$SCRIPT_DIR/runtime"

NODE_VERSION="24.18.0"
NODE_ARCHIVE="node-v${NODE_VERSION}-linux-x64.tar.xz"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE}"
NODE_SHA256="55aa7153f9d88f28d765fcdad5ae6945b5c0f98a36881703817e4c450fa76742"

SEVEN_ZIP_VERSION="26.02"
SEVEN_ZIP_ARCHIVE="7z2602-linux-x64.tar.xz"
SEVEN_ZIP_URL="https://github.com/ip7z/7zip/releases/download/${SEVEN_ZIP_VERSION}/${SEVEN_ZIP_ARCHIVE}"
SEVEN_ZIP_SHA256="41aaba7b1235304ab5aa0624530c67ae829496cd29e875925271efdccc28c03e"

for command_name in curl sha256sum; do
    command -v "$command_name" >/dev/null 2>&1 || {
        echo "Missing runtime fetch command: $command_name" >&2
        exit 1
    }
done

mkdir -p "$RUNTIME_DIR"

fetch_verified() {
    local url="$1" destination="$2" expected="$3" temporary

    if [[ -f "$destination" ]] && \
       printf '%s  %s\n' "$expected" "$destination" | sha256sum --check --status; then
        printf 'Using verified runtime asset: %s\n' "$destination"
        return
    fi

    temporary="${destination}.download.$$"
    rm -f -- "$temporary"
    trap 'rm -f -- "$temporary"' RETURN
    curl --fail --location --retry 3 --output "$temporary" "$url"
    printf '%s  %s\n' "$expected" "$temporary" | sha256sum --check --status || {
        echo "Runtime checksum mismatch: $url" >&2
        exit 1
    }
    mv -f -- "$temporary" "$destination"
    trap - RETURN
}

fetch_verified "$NODE_URL" "$RUNTIME_DIR/$NODE_ARCHIVE" "$NODE_SHA256"
fetch_verified \
    "$SEVEN_ZIP_URL" \
    "$RUNTIME_DIR/$SEVEN_ZIP_ARCHIVE" \
    "$SEVEN_ZIP_SHA256"

echo "Pinned linuxmuster.net 7.3 runtime assets are ready."
