#!/bin/bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DIST_DIR="$PROJECT_DIR/dist"
BUILD_ROOT=""

cleanup() {
    [[ -z "$BUILD_ROOT" ]] || rm -rf -- "$BUILD_ROOT"
}
trap cleanup EXIT

for command_name in dpkg-buildpackage dpkg-parsechangelog dh npm node rsync; do
    if ! command -v "$command_name" >/dev/null 2>&1; then
        echo "Missing build command: $command_name" >&2
        exit 1
    fi
done

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 20 )); then
    echo "Node.js 20 or newer is required for package builds" >&2
    exit 1
fi

[[ -f "$PROJECT_DIR/package-lock.json" ]] || {
    echo "package-lock.json is required" >&2
    exit 1
}

APP_VERSION="$(node -p "require('$PROJECT_DIR/package.json').version")"
DEBIAN_VERSION="$(dpkg-parsechangelog -l"$PROJECT_DIR/debian/changelog" -SVersion)"
if [[ "$APP_VERSION" != "$DEBIAN_VERSION" ]]; then
    echo "package.json version $APP_VERSION does not match Debian version $DEBIAN_VERSION" >&2
    exit 1
fi

mkdir -p "$DIST_DIR"
BUILD_ROOT="$(mktemp -d /tmp/linbo-patchless-build.XXXXXX)"
BUILD_SOURCE="$BUILD_ROOT/source"
mkdir -p "$BUILD_SOURCE"

rsync -a \
    --exclude='.git/' \
    --exclude='coverage/' \
    --exclude='dist/' \
    --exclude='node_modules/' \
    --exclude='debian/.debhelper/' \
    --exclude='debian/.node-build/' \
    --exclude='debian/linbo-patchless/' \
    "$PROJECT_DIR/" "$BUILD_SOURCE/"

cd "$BUILD_SOURCE"

dpkg-buildpackage --build=binary --no-sign

shopt -s nullglob
artifacts=("$BUILD_ROOT"/linbo-patchless_*.deb "$BUILD_ROOT"/linbo-patchless_*.buildinfo "$BUILD_ROOT"/linbo-patchless_*.changes)
if (( ${#artifacts[@]} == 0 )); then
    echo "Package build completed but no artifacts were found" >&2
    exit 1
fi
install -m 0644 -- "${artifacts[@]}" "$DIST_DIR/"

echo "Debian package artifacts:"
printf '  %s\n' "$DIST_DIR"/*
