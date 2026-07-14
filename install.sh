#!/bin/bash
#
# LINBO Patchless — Install Script
# Installs or updates the patchless driver manager on a linuxmuster server.
#
# Supported platform: Ubuntu 26.04 with linuxmuster-linbo7.
# Usage: sudo ./install.sh
#
set -Eeuo pipefail
umask 027

RED='\033[0;31m'; GREEN='\033[0;32m'; BLUE='\033[0;34m'; YELLOW='\033[1;33m'; NC='\033[0m'
log_info()  { echo -e "${BLUE}[INFO]${NC}  $1"; }
log_ok()    { echo -e "  ${GREEN}[OK]${NC}    $1"; }
log_warn()  { echo -e "  ${YELLOW}[WARN]${NC}  $1"; }
log_error() { echo -e "  ${RED}[FAIL]${NC}  $1" >&2; }

SERVICE_NAME="linbo-patchless.service"
SERVICE_USER="linbo-patchless"
SERVICE_GROUP="linbo-patchless"
INSTALL_DIR="/opt/linbo-patchless"
CONFIG_DIR="/etc/linbo-patchless"
ENV_FILE="$CONFIG_DIR/env"
UNIT_FILE="/etc/systemd/system/linbo-patchless.service"
LEGACY_API_KEY_FILE="$CONFIG_DIR/api-key"
CLIENT_KEY="$CONFIG_DIR/client_key"
CLIENT_PUB="/root/.ssh/id_linbo_patchless.pub"
CLIENT_KEY_MARKER="$CONFIG_DIR/client-key-linbofs.sha256"
DRIVERS_BASE="/srv/linbo/drivers"
IMAGES_DIR="/srv/linbo/images"
STATE_DIR="/var/lib/linbo-patchless"
HWINFO_DIR="$STATE_DIR/hwinfo"
SERVER_HWINFO_DIR="/var/log/linuxmuster/linbo"
DEVICES_CSV="/etc/linuxmuster/sophomorix/default-school/devices.csv"
DROPBEAR_HOST_KEY="/etc/linuxmuster/linbo/dropbear_ed25519_host_key"
LINBOFS_ARCHIVE="/srv/linbo/linbofs64"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
STAGING_DIR=""
PREVIOUS_INSTALL_DIR=""
RELEASE_SWAPPED=0
RELEASE_HAD_PREVIOUS=0
ENV_ROLLBACK_FILE=""
ENV_WAS_PRESENT=0
ENV_ROLLBACK_ARMED=0
UNIT_ROLLBACK_FILE=""
UNIT_WAS_PRESENT=0
UNIT_ROLLBACK_ARMED=0
UNIT_WRITE_TMP=""
SERVICE_WAS_ACTIVE=0
SERVICE_WAS_ENABLED=0
SERVICE_ENABLE_ATTEMPTED=0
SERVICE_RESTART_ATTEMPTED=0
INSTALL_COMPLETE=0

cleanup() {
    local exit_code=$?
    if [[ "$INSTALL_COMPLETE" -ne 1 ]]; then
        if [[ "$RELEASE_SWAPPED" -eq 1 ]]; then
            systemctl stop "$SERVICE_NAME" >/dev/null 2>&1 || true
            if [[ "$RELEASE_HAD_PREVIOUS" -eq 1 && -n "$PREVIOUS_INSTALL_DIR" && \
                  ( -e "$PREVIOUS_INSTALL_DIR" || -L "$PREVIOUS_INSTALL_DIR" ) ]]; then
                if [[ -e "$INSTALL_DIR" || -L "$INSTALL_DIR" ]]; then
                    rm -rf -- "$INSTALL_DIR"
                fi
                mv -- "$PREVIOUS_INSTALL_DIR" "$INSTALL_DIR" || true
            elif [[ "$RELEASE_HAD_PREVIOUS" -eq 0 && \
                    ( -e "$INSTALL_DIR" || -L "$INSTALL_DIR" ) ]]; then
                rm -rf -- "$INSTALL_DIR"
            fi
            RELEASE_SWAPPED=0
        fi
        if [[ "$ENV_ROLLBACK_ARMED" -eq 1 ]]; then
            if [[ "$ENV_WAS_PRESENT" -eq 1 && -f "$ENV_ROLLBACK_FILE" ]]; then
                install -o root -g "$SERVICE_GROUP" -m 0640 "$ENV_ROLLBACK_FILE" "$ENV_FILE" || true
            else
                rm -f -- "$ENV_FILE"
            fi
        fi
        if [[ "$UNIT_ROLLBACK_ARMED" -eq 1 ]]; then
            if [[ "$UNIT_WAS_PRESENT" -eq 1 && -f "$UNIT_ROLLBACK_FILE" ]]; then
                install -o root -g root -m 0644 "$UNIT_ROLLBACK_FILE" "$UNIT_FILE" || true
            else
                rm -f -- "$UNIT_FILE"
            fi
            systemctl daemon-reload >/dev/null 2>&1 || true
        fi
        if [[ "$SERVICE_WAS_ACTIVE" -eq 1 ]]; then
            systemctl start "$SERVICE_NAME" >/dev/null 2>&1 || true
        elif [[ "$SERVICE_RESTART_ATTEMPTED" -eq 1 ]]; then
            # Preserve the pre-install state. In particular, do not leave a
            # newly installed but non-ready service running after a failed
            # first installation.
            systemctl stop "$SERVICE_NAME" >/dev/null 2>&1 || true
        fi
        if [[ "$SERVICE_ENABLE_ATTEMPTED" -eq 1 && "$SERVICE_WAS_ENABLED" -eq 0 ]]; then
            systemctl disable "$SERVICE_NAME" >/dev/null 2>&1 || true
        fi
    fi
    if [[ -n "$STAGING_DIR" && -d "$STAGING_DIR" ]]; then
        rm -rf -- "$STAGING_DIR"
    fi
    [[ -z "$ENV_ROLLBACK_FILE" ]] || rm -f -- "$ENV_ROLLBACK_FILE"
    [[ -z "$UNIT_ROLLBACK_FILE" ]] || rm -f -- "$UNIT_ROLLBACK_FILE"
    [[ -z "$UNIT_WRITE_TMP" ]] || rm -f -- "$UNIT_WRITE_TMP"
    return "$exit_code"
}
trap cleanup EXIT

echo ""
echo -e "${BLUE}+--------------------------------------------------+${NC}"
echo -e "${BLUE}|     LINBO Patchless — Driver Manager Install     |${NC}"
echo -e "${BLUE}+--------------------------------------------------+${NC}"
echo ""

[[ "$EUID" -eq 0 ]] || { log_error "Must run as root"; exit 1; }

if dpkg-query -W -f='${db:Status-Abbrev}' linbo-patchless 2>/dev/null | grep -q '^ii'; then
    log_error "The linbo-patchless Debian package is installed; use apt to update it instead of install.sh"
    exit 1
fi

# =============================================================================
# Distribution and packages
# =============================================================================
[[ -r /etc/os-release ]] || { log_error "/etc/os-release is not readable"; exit 1; }
# shellcheck disable=SC1091
source /etc/os-release
if [[ "${ID:-}" != "ubuntu" || "${VERSION_ID:-}" != "26.04" ]]; then
    log_error "The host installer currently supports Ubuntu 26.04 only (found: ${PRETTY_NAME:-unknown})"
    exit 1
fi
log_ok "Operating system: ${PRETTY_NAME}"

# Fail before modifying APT state when this is not a compatible LINBO server.
dpkg-query -W -f='${db:Status-Abbrev}' linuxmuster-linbo7 2>/dev/null | grep -q '^ii' || {
    log_error "linuxmuster-linbo7 is not installed"
    exit 1
}
LINBO_PKG_VERSION="$(dpkg-query -W -f='${Version}' linuxmuster-linbo7)"
dpkg --compare-versions "$LINBO_PKG_VERSION" ge "4.3.33-0" || {
    log_error "linuxmuster-linbo7 >= 4.3.33-0 is required for native .driverpostsync support (installed: $LINBO_PKG_VERSION)"
    exit 1
}
if dpkg --compare-versions "$LINBO_PKG_VERSION" lt "7.4.5"; then
    log_warn "LINBO $LINBO_PKG_VERSION provides the native hook but has not been end-to-end verified; the reference baseline is 7.4.5"
fi
[[ -d /srv/linbo ]] || { log_error "/srv/linbo does not exist"; exit 1; }
[[ -d "$IMAGES_DIR" ]] || { log_error "$IMAGES_DIR does not exist"; exit 1; }

export DEBIAN_FRONTEND=noninteractive
log_info "Refreshing APT metadata..."
apt-get update -qq

log_info "Installing system dependencies..."
apt-get install -y --no-install-recommends \
    ca-certificates curl gnupg \
    rsync unzip innoextract acl openssl openssh-client dropbear-bin \
    cpio xz-utils

apt_candidate_available() {
    local candidate
    candidate="$(apt-cache policy "$1" 2>/dev/null | awk '/Candidate:/ { print $2; exit }')"
    [[ -n "$candidate" && "$candidate" != "(none)" ]]
}

if apt_candidate_available 7zip; then
    apt-get install -y --no-install-recommends 7zip
elif ! command -v 7zz >/dev/null 2>&1 && ! command -v 7z >/dev/null 2>&1 && \
     apt_candidate_available p7zip-full; then
    apt-get install -y --no-install-recommends p7zip-full
fi

SEVEN_ZIP_BIN=""
SEVEN_ZIP_VERSION=""
for candidate in 7zz 7z; do
    command -v "$candidate" >/dev/null 2>&1 || continue
    candidate_path="$(command -v "$candidate")"
    candidate_version="$("$candidate_path" i 2>&1 | grep -Eo '[0-9]{2,3}\.[0-9]{2}' | sed -n '1p')"
    if [[ -n "$candidate_version" ]] && dpkg --compare-versions "$candidate_version" ge "25.01"; then
        SEVEN_ZIP_BIN="$candidate_path"
        SEVEN_ZIP_VERSION="$candidate_version"
        break
    fi
    log_warn "Ignoring unsupported $candidate_path ${candidate_version:-unknown}; version 25.01 or newer is required"
done
if [[ -z "$SEVEN_ZIP_BIN" ]]; then
    log_error "A trusted 7-Zip 25.01 or newer is required for safe 7z/EXE extraction"
    exit 1
fi
log_ok "7-Zip extractor: $SEVEN_ZIP_BIN ($SEVEN_ZIP_VERSION)"

system_node_major() {
    [[ -x /usr/bin/node ]] || { echo 0; return; }
    /usr/bin/node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0
}

if (( $(system_node_major) < 20 )); then
    NODE_CANDIDATE="$(apt-cache policy nodejs 2>/dev/null | awk '/Candidate:/ { print $2; exit }')"
    if [[ -z "$NODE_CANDIDATE" || "$NODE_CANDIDATE" == "(none)" ]] || \
       ! dpkg --compare-versions "$NODE_CANDIDATE" ge "20"; then
        log_info "Ubuntu's configured repositories do not provide Node.js >= 20; enabling NodeSource 22.x..."
        install -d -o root -g root -m 0755 /etc/apt/keyrings
        NODE_KEY_TMP="$(mktemp)"
        curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o "$NODE_KEY_TMP"
        gpg --batch --yes --dearmor -o /etc/apt/keyrings/nodesource.gpg "$NODE_KEY_TMP"
        rm -f -- "$NODE_KEY_TMP"
        chmod 0644 /etc/apt/keyrings/nodesource.gpg
        cat > /etc/apt/sources.list.d/nodesource.list <<'EOF'
deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main
EOF
        apt-get update -qq
    fi
    apt-get install -y --no-install-recommends nodejs
fi

# Native Ubuntu Node packages may ship npm separately; NodeSource bundles it.
if ! command -v npm >/dev/null 2>&1; then
    apt-get install -y --no-install-recommends npm
fi
if (( $(system_node_major) < 20 )); then
    log_error "Node.js >= 20 is required at /usr/bin/node (found: $(/usr/bin/node --version 2>/dev/null || echo missing))"
    exit 1
fi
log_ok "Node.js $(/usr/bin/node --version), npm $(npm --version)"

# =============================================================================
# LINBO prerequisites
# =============================================================================
[[ -r "$DROPBEAR_HOST_KEY" ]] || { log_error "LINBO Ed25519 host key not found: $DROPBEAR_HOST_KEY"; exit 1; }
command -v update-linbofs >/dev/null 2>&1 || { log_error "update-linbofs is not available"; exit 1; }
log_ok "linuxmuster-linbo7 $LINBO_PKG_VERSION with native .driverpostsync support"

# =============================================================================
# Service account and directories
# =============================================================================
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    useradd --system --user-group --shell /usr/sbin/nologin --home-dir "$INSTALL_DIR" "$SERVICE_USER"
    log_ok "System user '$SERVICE_USER' created"
fi
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"

install -d -o root -g "$SERVICE_GROUP" -m 0750 "$CONFIG_DIR"
install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0750 "$STATE_DIR" "$HWINFO_DIR"
install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0755 "$DRIVERS_BASE"

# =============================================================================
# Dedicated LINBO client authentication key
# =============================================================================
for sensitive_file in "$CLIENT_KEY" "$ENV_FILE"; do
    [[ ! -L "$sensitive_file" ]] || { log_error "Refusing symbolic link at $sensitive_file"; exit 1; }
done

if [[ -L "$LEGACY_API_KEY_FILE" ]]; then
    log_warn "Obsolete API-key symlink left untouched: $LEGACY_API_KEY_FILE"
elif [[ -f "$LEGACY_API_KEY_FILE" ]]; then
    rm -f -- "$LEGACY_API_KEY_FILE"
    log_ok "Obsolete API key removed"
fi

if [[ ! -s "$CLIENT_KEY" ]]; then
    rm -f -- "$CLIENT_KEY" "$CLIENT_KEY.pub"
    ssh-keygen -q -t ed25519 -N '' -C linbo-patchless -f "$CLIENT_KEY"
    log_ok "Dedicated Ed25519 client key generated"
fi
# OpenSSH rejects private keys with any group-readable mode, even when that
# group is the dedicated service account. Exclusive service ownership lets the
# unprivileged process read the key while keeping the required 0600 mode.
chown "$SERVICE_USER":"$SERVICE_GROUP" "$CLIENT_KEY"
chmod 0600 "$CLIENT_KEY"
[[ -f "$CLIENT_KEY.pub" ]] && { chown root:root "$CLIENT_KEY.pub"; chmod 0644 "$CLIENT_KEY.pub"; }

install -d -o root -g root -m 0700 /root/.ssh
CLIENT_PUB_TMP="$(mktemp "$CONFIG_DIR/.client-pub.XXXXXX")"
ssh-keygen -y -f "$CLIENT_KEY" > "$CLIENT_PUB_TMP"
if [[ ! -f "$CLIENT_PUB" ]] || ! cmp -s "$CLIENT_PUB_TMP" "$CLIENT_PUB"; then
    install -o root -g root -m 0644 "$CLIENT_PUB_TMP" "$CLIENT_PUB"
fi
rm -f -- "$CLIENT_PUB_TMP"

# update-linbofs imports /root/.ssh/id_*.pub into the client image. The marker
# records exactly which public key was incorporated and avoids needless rebuilds.
CLIENT_PUB_HASH="$(sha256sum "$CLIENT_PUB" | awk '{ print $1 }')"
INSTALLED_PUB_HASH="$(cat "$CLIENT_KEY_MARKER" 2>/dev/null || true)"
CLIENT_PUB_TYPE="$(awk 'NR == 1 { print $1 }' "$CLIENT_PUB")"
CLIENT_PUB_BODY="$(awk 'NR == 1 { print $2 }' "$CLIENT_PUB")"

linbofs_contains_client_key() {
    [[ -r "$LINBOFS_ARCHIVE" && -n "$CLIENT_PUB_TYPE" && -n "$CLIENT_PUB_BODY" ]] || return 1
    xz -dc -- "$LINBOFS_ARCHIVE" 2>/dev/null \
        | cpio -i --quiet --to-stdout .ssh/authorized_keys 2>/dev/null \
        | awk -v type="$CLIENT_PUB_TYPE" -v body="$CLIENT_PUB_BODY" '
            $1 == type && $2 == body { found = 1 }
            END { exit(found ? 0 : 1) }
        '
}

LINBOFS_HAS_CLIENT_KEY=0
if linbofs_contains_client_key; then
    LINBOFS_HAS_CLIENT_KEY=1
fi

if [[ "$CLIENT_PUB_HASH" != "$INSTALLED_PUB_HASH" || \
      ! -f "$LINBOFS_ARCHIVE" || \
      "$LINBOFS_HAS_CLIENT_KEY" -ne 1 || \
      ( -f "$LINBOFS_ARCHIVE" && "$LINBOFS_ARCHIVE" -nt "$CLIENT_KEY_MARKER" ) ]]; then
    log_info "Embedding the dedicated public key into linbofs..."
    update-linbofs
    if ! linbofs_contains_client_key; then
        log_error "update-linbofs completed, but the dedicated key was not found in $LINBOFS_ARCHIVE"
        exit 1
    fi
    MARKER_TMP="$(mktemp "$CONFIG_DIR/.client-key-marker.XXXXXX")"
    printf '%s\n' "$CLIENT_PUB_HASH" > "$MARKER_TMP"
    install -o root -g root -m 0644 "$MARKER_TMP" "$CLIENT_KEY_MARKER"
    rm -f -- "$MARKER_TMP"
    log_ok "linbofs updated with the dedicated client key"
else
    log_ok "linbofs contains the current client key"
fi

# Every LINBO client boots with this common Dropbear Ed25519 host key. Pinning
# its fingerprint prevents silent man-in-the-middle acceptance by the SSH API.
HOST_FINGERPRINT="$(dropbearkey -y -f "$DROPBEAR_HOST_KEY" 2>/dev/null | awk '/^Fingerprint:/ { print $2; exit }')"
HOST_FINGERPRINT="${HOST_FINGERPRINT%=}"
if [[ ! "$HOST_FINGERPRINT" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]]; then
    log_error "Could not derive a valid SHA256 fingerprint from $DROPBEAR_HOST_KEY"
    exit 1
fi

# =============================================================================
# Environment file (atomic updates; unknown/operator settings are retained)
# =============================================================================
if [[ -f "$ENV_FILE" ]]; then
    ENV_WAS_PRESENT=1
    ENV_ROLLBACK_FILE="$(mktemp /tmp/linbo-patchless-env.rollback.XXXXXX)"
    cp -a -- "$ENV_FILE" "$ENV_ROLLBACK_FILE"
fi
ENV_ROLLBACK_ARMED=1

if [[ ! -f "$ENV_FILE" ]]; then
    ENV_TMP="$(mktemp "$CONFIG_DIR/.env.XXXXXX")"
    cat > "$ENV_TMP" <<'EOF'
# LINBO Patchless runtime configuration. Managed keys may be refreshed by install.sh.
EOF
    chown root:"$SERVICE_GROUP" "$ENV_TMP"
    chmod 0640 "$ENV_TMP"
    mv -f -- "$ENV_TMP" "$ENV_FILE"
fi

upsert_env() {
    local key="$1" value="$2" tmp
    tmp="$(mktemp "$CONFIG_DIR/.env.XXXXXX")"
    awk -v key="$key" -v value="$value" '
        BEGIN { found = 0 }
        $0 ~ "^[[:space:]]*#?[[:space:]]*" key "=" {
            if (!found) print key "=" value
            found = 1
            next
        }
        { print }
        END { if (!found) print key "=" value }
    ' "$ENV_FILE" > "$tmp"
    chown root:"$SERVICE_GROUP" "$tmp"
    chmod 0640 "$tmp"
    mv -f -- "$tmp" "$ENV_FILE"
}

ensure_env() {
    local key="$1" value="$2"
    if ! grep -Eq "^[[:space:]]*${key}=" "$ENV_FILE"; then
        upsert_env "$key" "$value"
    fi
}

remove_env() {
    local key="$1" tmp
    tmp="$(mktemp "$CONFIG_DIR/.env.XXXXXX")"
    awk -v key="$key" '
        $0 ~ "^[[:space:]]*#?[[:space:]]*" key "[[:space:]]*=" { next }
        { print }
    ' "$ENV_FILE" > "$tmp"
    chown root:"$SERVICE_GROUP" "$tmp"
    chmod 0640 "$tmp"
    mv -f -- "$tmp" "$ENV_FILE"
}

read_env_value() {
    local key="$1"
    awk -v key="$key" '
        $0 ~ "^[[:space:]]*" key "[[:space:]]*=" {
            value = $0
            sub("^[[:space:]]*" key "[[:space:]]*=[[:space:]]*", "", value)
            sub(/[[:space:]]+$/, "", value)
            first = substr(value, 1, 1)
            last = substr(value, length(value), 1)
            single_quote = sprintf("%c", 39)
            if ((first == "\"" && last == "\"") ||
                (first == single_quote && last == single_quote)) {
                value = substr(value, 2, length(value) - 2)
            }
        }
        END { print value }
    ' "$ENV_FILE"
}

is_private_ipv4() {
    local address="$1" first second third fourth
    [[ "$address" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
    IFS=. read -r first second third fourth <<< "$address"
    (( 10#$first <= 255 && 10#$second <= 255 && 10#$third <= 255 && 10#$fourth <= 255 )) || return 1
    (( 10#$first == 10 )) && return 0
    (( 10#$first == 172 && 10#$second >= 16 && 10#$second <= 31 )) && return 0
    (( 10#$first == 192 && 10#$second == 168 ))
}

is_local_ipv4() {
    local expected="$1"
    ip -4 -o address show scope global 2>/dev/null \
        | awk '{ value = $4; sub(/\/.*/, "", value); print value }' \
        | grep -Fqx -- "$expected"
}

detect_server_ipv4() {
    local device address role candidate="" count=0

    if [[ -r "$DEVICES_CSV" ]]; then
        while IFS=';' read -r device _ _ _ address _ _ _ role _; do
            if [[ "$device" == "server" && "$role" == "addc" ]] && \
               is_private_ipv4 "$address" && is_local_ipv4 "$address"; then
                printf '%s\n' "$address"
                return 0
            fi
        done < "$DEVICES_CSV"
    fi

    while read -r address; do
        is_private_ipv4 "$address" || continue
        if [[ "$address" != "$candidate" ]]; then
            candidate="$address"
            count=$((count + 1))
        fi
    done < <(ip -4 -o address show scope global 2>/dev/null \
        | awk '{ value = $4; sub(/\/.*/, "", value); print value }' \
        | sort -u)

    if (( count == 1 )); then
        printf '%s\n' "$candidate"
        return 0
    fi
    return 1
}

DEFAULT_PATCHLESS_HOST="127.0.0.1"
DEFAULT_ALLOW_PLAINTEXT_REMOTE="false"
if [[ "$ENV_WAS_PRESENT" -eq 0 ]]; then
    if DETECTED_SERVER_IP="$(detect_server_ipv4)"; then
        DEFAULT_PATCHLESS_HOST="$DETECTED_SERVER_IP"
        DEFAULT_ALLOW_PLAINTEXT_REMOTE="true"
        log_info "Fresh installation will listen on detected internal server address $DETECTED_SERVER_IP"
    else
        log_warn "Could not determine one unambiguous private server address; keeping the loopback-only listener"
    fi
fi

ensure_env PATCHLESS_HOST "$DEFAULT_PATCHLESS_HOST"
ensure_env PATCHLESS_ALLOW_PLAINTEXT_REMOTE "$DEFAULT_ALLOW_PLAINTEXT_REMOTE"
ensure_env PATCHLESS_PORT "3001"
if [[ "$DEFAULT_ALLOW_PLAINTEXT_REMOTE" == "true" ]]; then
    ensure_env PATCHLESS_ALLOWED_HOSTS "$DEFAULT_PATCHLESS_HOST"
fi
remove_env PATCHLESS_API_KEY_FILE
remove_env PATCHLESS_API_KEY
upsert_env DRIVERS_BASE "$DRIVERS_BASE"
upsert_env LINBO_DIR "/srv/linbo"
upsert_env HWINFO_DIR "$HWINFO_DIR"
upsert_env LINBO_HWINFO_DIR "$SERVER_HWINFO_DIR"
upsert_env LINBO_DEVICES_CSV "$DEVICES_CSV"
ensure_env HWINFO_STALE_HOURS "168"
upsert_env LINBO_CLIENT_SSH_KEY "$CLIENT_KEY"
ensure_env LINBO_CLIENT_SSH_PORT "2222"
ensure_env SSH_TIMEOUT "10000"
ensure_env SSH_ALLOWED_CIDRS "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"
ensure_env PATCHLESS_ARCHIVE_MAX_EXTRACTED_GIB "8"
upsert_env SSH_STRICT_HOST_KEY "true"
upsert_env SSH_HOST_KEY_ALGORITHM "ssh-ed25519"
upsert_env SSH_HOST_FINGERPRINT "$HOST_FINGERPRINT"
upsert_env SEVEN_ZIP_BIN "$SEVEN_ZIP_BIN"
ensure_env HEALTH_REQUIRE_SSH "true"
ensure_env HEALTH_REQUIRE_INVENTORY "true"

# Migrate every non-loopback bind unless an administrator explicitly
# acknowledges remote plaintext HTTP. This includes specific addresses from
# older configurations that predate the acknowledgement flag.
CONFIGURED_HOST="$(read_env_value PATCHLESS_HOST)"
ALLOW_PLAINTEXT_REMOTE="$(read_env_value PATCHLESS_ALLOW_PLAINTEXT_REMOTE)"
case "$CONFIGURED_HOST" in
    0.0.0.0|::|::0|0:0:0:0:0:0:0:0|"[::]"|"[::0]"|"[0:0:0:0:0:0:0:0]")
        if [[ "${ALLOW_PLAINTEXT_REMOTE,,}" != "true" ]]; then
            upsert_env PATCHLESS_HOST "127.0.0.1"
            CONFIGURED_HOST="127.0.0.1"
            log_warn "Migrated the legacy wildcard HTTP bind to 127.0.0.1; use a TLS reverse proxy or explicitly set PATCHLESS_ALLOW_PLAINTEXT_REMOTE=true"
        fi
        ;;
    127.0.0.1|localhost|::1|"[::1]") ;;
    *)
        if [[ "${ALLOW_PLAINTEXT_REMOTE,,}" != "true" ]]; then
            upsert_env PATCHLESS_HOST "127.0.0.1"
            CONFIGURED_HOST="127.0.0.1"
            log_warn "Migrated unconfirmed remote HTTP bind to 127.0.0.1; set PATCHLESS_ALLOW_PLAINTEXT_REMOTE=true only for a deliberate direct exposure"
        fi
        ;;
esac
log_ok "Runtime configuration written to $ENV_FILE"

# =============================================================================
# Staged application update and one deterministic production dependency install
# =============================================================================
[[ -f "$SCRIPT_DIR/package-lock.json" ]] || { log_error "package-lock.json is required for npm ci"; exit 1; }
STAGING_DIR="$(mktemp -d /opt/.linbo-patchless.staging.XXXXXX)"
log_info "Preparing staged application release..."
rsync -a \
    --exclude='.git/' \
    --exclude='.env' \
    --exclude='local/' \
    --exclude='node_modules/' \
    --exclude='coverage/' \
    --exclude='.agents/' \
    --exclude='.codex/' \
    --exclude='.claude/' \
    --exclude='.omc/' \
    "$SCRIPT_DIR/" "$STAGING_DIR/"
(
    cd "$STAGING_DIR"
    npm ci --omit=dev --no-audit --no-fund
)

# Preserve explicitly local runtime data across the whole-directory swap.
if [[ -d "$INSTALL_DIR/local" && ! -L "$INSTALL_DIR/local" ]]; then
    install -d -m 0755 "$STAGING_DIR/local"
    rsync -a "$INSTALL_DIR/local/" "$STAGING_DIR/local/"
fi
if [[ -f "$INSTALL_DIR/.env" && ! -L "$INSTALL_DIR/.env" ]]; then
    install -m 0600 "$INSTALL_DIR/.env" "$STAGING_DIR/.env"
fi

if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
    SERVICE_WAS_ACTIVE=1
fi
if systemctl cat "$SERVICE_NAME" >/dev/null 2>&1; then
    log_info "Stopping $SERVICE_NAME before updating $INSTALL_DIR..."
    systemctl stop "$SERVICE_NAME"
fi

chown -R root:root "$STAGING_DIR"
chmod 0755 "$STAGING_DIR"

# Swap whole release directories on the same filesystem. The service therefore
# sees either the previous complete tree or the new complete tree, never a
# mixture produced by an in-place rsync. The EXIT trap restores the previous
# tree if any subsequent permission, systemd, or readiness step fails.
if [[ -e "$INSTALL_DIR" || -L "$INSTALL_DIR" ]]; then
    if [[ -L "$INSTALL_DIR" || ! -d "$INSTALL_DIR" ]]; then
        log_error "Refusing unexpected installation path type at $INSTALL_DIR"
        exit 1
    fi
    PREVIOUS_INSTALL_DIR="$(mktemp -d /opt/.linbo-patchless.previous.XXXXXX)"
    rmdir -- "$PREVIOUS_INSTALL_DIR"
    RELEASE_HAD_PREVIOUS=1
    RELEASE_SWAPPED=1
    mv -- "$INSTALL_DIR" "$PREVIOUS_INSTALL_DIR"
else
    RELEASE_HAD_PREVIOUS=0
    RELEASE_SWAPPED=1
fi
if ! mv -- "$STAGING_DIR" "$INSTALL_DIR"; then
    if [[ -n "$PREVIOUS_INSTALL_DIR" && -d "$PREVIOUS_INSTALL_DIR" ]]; then
        mv -- "$PREVIOUS_INSTALL_DIR" "$INSTALL_DIR" || true
        PREVIOUS_INSTALL_DIR=""
    fi
    RELEASE_SWAPPED=0
    log_error "Could not activate the staged application release"
    exit 1
fi
STAGING_DIR=""
log_ok "Complete staged application release activated atomically"

# =============================================================================
# Runtime permissions
# =============================================================================
chown -R "$SERVICE_USER":"$SERVICE_GROUP" "$DRIVERS_BASE" "$STATE_DIR"
find "$DRIVERS_BASE" -type d -exec chmod 0755 {} +
find "$DRIVERS_BASE" -type f -exec chmod 0644 {} +

# Server-side hwinfo is normally world-readable on linuxmuster. Named/default
# ACLs keep inventory access working if an administrator later tightens modes.
if [[ -d "$SERVER_HWINFO_DIR" ]]; then
    setfacl -R -m "u:${SERVICE_USER}:rX" "$SERVER_HWINFO_DIR"
    find "$SERVER_HWINFO_DIR" -type d -exec setfacl -m "d:u:${SERVICE_USER}:rX" {} +
fi
if [[ -f "$DEVICES_CSV" ]]; then
    setfacl -m "u:${SERVICE_USER}:r" "$DEVICES_CSV"
fi

# Keep linuxmuster's ownership on images. The root stays read/search-only for
# the service; current first-level image directories receive the write/search
# permission required for atomic hook replacement. A default ACL helps with
# future image directories, but mkdir(0755) can still reduce its effective mask
# to r-x. /health therefore checks every real qcow2 image directory separately.
if setfacl -m "u:${SERVICE_USER}:rX,d:u:${SERVICE_USER}:rwx,d:m::rwx" "$IMAGES_DIR" && \
   find "$IMAGES_DIR" -mindepth 1 -maxdepth 1 -type d \
       -exec setfacl -m "u:${SERVICE_USER}:rwx,m::rwx" {} +; then
    log_ok "Current image-directory access and root default ACL granted"
else
    log_error "Could not apply the required ACLs to $IMAGES_DIR"
    exit 1
fi

# =============================================================================
# Hardened systemd service
# =============================================================================
if systemctl is-enabled --quiet "$SERVICE_NAME" 2>/dev/null; then
    SERVICE_WAS_ENABLED=1
fi
if [[ -f "$UNIT_FILE" ]]; then
    UNIT_WAS_PRESENT=1
    UNIT_ROLLBACK_FILE="$(mktemp /tmp/linbo-patchless-unit.rollback.XXXXXX)"
    cp -a -- "$UNIT_FILE" "$UNIT_ROLLBACK_FILE"
fi
UNIT_ROLLBACK_ARMED=1
UNIT_WRITE_TMP="$(mktemp /etc/systemd/system/.linbo-patchless.service.XXXXXX)"
cat > "$UNIT_WRITE_TMP" <<'EOF'
[Unit]
Description=LINBO Patchless Driver Manager
Documentation=https://github.com/amolani/linbo-patchless
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=linbo-patchless
Group=linbo-patchless
WorkingDirectory=/opt/linbo-patchless
ExecStartPre=/usr/bin/test -r /etc/linbo-patchless/client_key
ExecStartPre=/usr/bin/test -w /srv/linbo/drivers
ExecStartPre=/usr/bin/test -r /srv/linbo/images
ExecStartPre=/usr/bin/test -x /srv/linbo/images
ExecStart=/usr/bin/node /opt/linbo-patchless/src/index.js
Restart=on-failure
RestartSec=5s
TimeoutStopSec=30s
UMask=0022

Environment=NODE_ENV=production
EnvironmentFile=/etc/linbo-patchless/env

MemoryMax=2G
MemorySwapMax=512M
CPUQuota=100%
TasksMax=64
LimitNOFILE=4096

NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHostname=yes
ProtectClock=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
LockPersonality=yes
RestrictSUIDSGID=yes
RestrictNamespaces=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
SystemCallArchitectures=native

ReadOnlyPaths=/etc/linbo-patchless
ReadOnlyPaths=-/etc/linuxmuster/sophomorix/default-school/devices.csv
ReadOnlyPaths=-/var/log/linuxmuster/linbo
ReadWritePaths=/srv/linbo/drivers /srv/linbo/images /var/lib/linbo-patchless

[Install]
WantedBy=multi-user.target
EOF
chown root:root "$UNIT_WRITE_TMP"
chmod 0644 "$UNIT_WRITE_TMP"
mv -f -- "$UNIT_WRITE_TMP" "$UNIT_FILE"
UNIT_WRITE_TMP=""

systemctl daemon-reload
SERVICE_ENABLE_ATTEMPTED=1
systemctl enable "$SERVICE_NAME" >/dev/null
SERVICE_RESTART_ATTEMPTED=1
systemctl restart "$SERVICE_NAME"

HEALTH_PORT="$(read_env_value PATCHLESS_PORT)"
if [[ ! "$HEALTH_PORT" =~ ^[0-9]+$ ]] || (( HEALTH_PORT < 1 || HEALTH_PORT > 65535 )); then
    log_error "Invalid PATCHLESS_PORT in $ENV_FILE: $HEALTH_PORT"
    exit 1
fi

HEALTH_HOST="$(read_env_value PATCHLESS_HOST)"
case "$HEALTH_HOST" in
    ""|0|0.0.0.0|::|::0|0:0:0:0:0:0:0:0|"[::]"|"[::0]"|"[0:0:0:0:0:0:0:0]")
        HEALTH_CONNECT_HOST="127.0.0.1"
        HEALTH_HOST_IS_WILDCARD=1
        ;;
    *)
        HEALTH_CONNECT_HOST="$HEALTH_HOST"
        HEALTH_HOST_IS_WILDCARD=0
        ;;
esac
if [[ "$HEALTH_CONNECT_HOST" == *:* && "$HEALTH_CONNECT_HOST" != \[*\] ]]; then
    HEALTH_URL_HOST="[${HEALTH_CONNECT_HOST}]"
else
    HEALTH_URL_HOST="$HEALTH_CONNECT_HOST"
fi

log_info "Waiting for the readiness check..."
HEALTHY=0
for _ in {1..20}; do
    if curl -fsS --noproxy '*' --max-time 3 "http://${HEALTH_URL_HOST}:${HEALTH_PORT}/health" >/dev/null; then
        HEALTHY=1
        break
    fi
    sleep 1
done
if [[ "$HEALTHY" -ne 1 ]]; then
    log_error "Readiness check failed; inspect: systemctl status $SERVICE_NAME"
    exit 1
fi

INSTALL_COMPLETE=1
SERVICE_WAS_ACTIVE=0
RELEASE_SWAPPED=0
ENV_ROLLBACK_ARMED=0
UNIT_ROLLBACK_ARMED=0
if [[ -n "$PREVIOUS_INSTALL_DIR" && -d "$PREVIOUS_INSTALL_DIR" ]]; then
    rm -rf -- "$PREVIOUS_INSTALL_DIR" || log_warn "Could not remove previous release: $PREVIOUS_INSTALL_DIR"
fi
PREVIOUS_INSTALL_DIR=""
log_ok "Service enabled, started, and ready"

HOST_IP="$(hostname -I 2>/dev/null | awk '{ print $1 }')"
HOST_IP="${HOST_IP:-localhost}"
if [[ "$HEALTH_HOST_IS_WILDCARD" -eq 1 ]]; then
    DISPLAY_HOST="$HOST_IP"
else
    DISPLAY_HOST="$HEALTH_URL_HOST"
fi
echo ""
echo -e "${GREEN}+--------------------------------------------------+${NC}"
echo -e "${GREEN}|           Installation Complete                  |${NC}"
echo -e "${GREEN}+--------------------------------------------------+${NC}"
echo ""
echo "  UI:       http://${DISPLAY_HOST}:${HEALTH_PORT}/"
echo "  API:      http://${DISPLAY_HOST}:${HEALTH_PORT}/api/v1/drivers"
echo "  Health:   http://${DISPLAY_HOST}:${HEALTH_PORT}/health"
echo "  Config:   $ENV_FILE"
echo ""
log_warn "Rerun this installer if /health reports a new image directory unwritable or after restoring /srv/linbo/images."
