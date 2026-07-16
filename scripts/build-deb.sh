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

for command_name in curl dpkg-buildpackage dpkg-parsechangelog dh rsync sha256sum tar xz; do
    if ! command -v "$command_name" >/dev/null 2>&1; then
        echo "Missing build command: $command_name" >&2
        exit 1
    fi
done

[[ -f "$PROJECT_DIR/package-lock.json" ]] || {
    echo "package-lock.json is required" >&2
    exit 1
}

APP_VERSION="$(
    sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' \
        "$PROJECT_DIR/package.json" | sed -n '1p'
)"
DEBIAN_VERSION="$(dpkg-parsechangelog -l"$PROJECT_DIR/debian/changelog" -SVersion)"
if [[ -z "$APP_VERSION" || "$APP_VERSION" != "$DEBIAN_VERSION" ]]; then
    echo "package.json version $APP_VERSION does not match Debian version $DEBIAN_VERSION" >&2
    exit 1
fi

"$PROJECT_DIR/packaging/fetch-lmn73-runtime.sh"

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
    --exclude='debian/.runtime-build/' \
    --exclude='debian/linbo-patchless/' \
    "$PROJECT_DIR/" "$BUILD_SOURCE/"

cd "$BUILD_SOURCE"

dpkg-buildpackage --build=binary --no-sign

shopt -s nullglob
packages=("$BUILD_ROOT"/linbo-patchless_*.deb)
if (( ${#packages[@]} == 0 )); then
    echo "Package build completed but no Debian package was found" >&2
    exit 1
fi
artifacts=(
    "${packages[@]}"
    "$BUILD_ROOT"/linbo-patchless_*.buildinfo
    "$BUILD_ROOT"/linbo-patchless_*.changes
)
install -m 0644 -- "${artifacts[@]}" "$DIST_DIR/"

for package_file in "${packages[@]}"; do
    package_name="$(basename "$package_file")"
    (
        cd "$DIST_DIR"
        sha256sum "$package_name" > "$package_name.sha256"
    )
done

echo "Debian package artifacts:"
printf '  %s\n' "$DIST_DIR"/*
