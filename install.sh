#!/bin/bash
#
# LINBO Patchless — Install Script
# Installs the patchless driver manager on any linuxmuster server
#
# Usage: sudo ./install.sh
#
set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; BLUE='\033[0;34m'; NC='\033[0m'
log_info()  { echo -e "${BLUE}[INFO]${NC}  $1"; }
log_ok()    { echo -e "  ${GREEN}[OK]${NC}    $1"; }
log_error() { echo -e "  ${RED}[FAIL]${NC}  $1"; }

echo ""
echo -e "${BLUE}+--------------------------------------------------+${NC}"
echo -e "${BLUE}|     LINBO Patchless — Driver Manager Install      |${NC}"
echo -e "${BLUE}+--------------------------------------------------+${NC}"
echo ""

# Root check
[[ "$EUID" -ne 0 ]] && { log_error "Must run as root"; exit 1; }

# Check prerequisites
log_info "Checking prerequisites..."
command -v node &>/dev/null || { log_error "Node.js not found — install nodejs first"; exit 1; }
log_ok "Node.js $(node --version)"

dpkg -l linuxmuster-linbo7 2>/dev/null | grep -q '^ii' || { log_error "linuxmuster-linbo7 not installed"; exit 1; }
log_ok "linuxmuster-linbo7 installed"

[[ -d /srv/linbo ]] || { log_error "/srv/linbo not found"; exit 1; }
log_ok "/srv/linbo exists"

# Create drivers directory
DRIVERS_BASE="/srv/linbo/drivers"
mkdir -p "$DRIVERS_BASE"
log_ok "Drivers directory: $DRIVERS_BASE"

# Install npm dependencies
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
log_info "Installing dependencies..."
cd "$SCRIPT_DIR"
npm install --production 2>&1 | tail -1
log_ok "Dependencies installed"

# Create systemd service
cat > /etc/systemd/system/linbo-patchless.service << 'EOF'
[Unit]
Description=LINBO Patchless Driver Manager
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/node /opt/linbo-patchless/src/index.js
WorkingDirectory=/opt/linbo-patchless
Restart=on-failure
RestartSec=5s
Environment=NODE_ENV=production
Environment=PATCHLESS_PORT=3001

[Install]
WantedBy=multi-user.target
EOF

# Install to /opt
if [[ "$SCRIPT_DIR" != "/opt/linbo-patchless" ]]; then
    log_info "Installing to /opt/linbo-patchless..."
    mkdir -p /opt/linbo-patchless
    rsync -a --exclude=node_modules --exclude=.git "$SCRIPT_DIR/" /opt/linbo-patchless/
    cd /opt/linbo-patchless && npm install --production 2>&1 | tail -1
    log_ok "Installed to /opt/linbo-patchless"
fi

# Enable and start
systemctl daemon-reload
systemctl enable linbo-patchless
systemctl start linbo-patchless
log_ok "Service enabled and started"

echo ""
echo -e "${GREEN}+--------------------------------------------------+${NC}"
echo -e "${GREEN}|           Installation Complete                   |${NC}"
echo -e "${GREEN}+--------------------------------------------------+${NC}"
echo ""
echo "  UI:     http://$(hostname -I | awk '{print $1}'):3001/"
echo "  API:    http://$(hostname -I | awk '{print $1}'):3001/api/v1/drivers"
echo "  Health: http://$(hostname -I | awk '{print $1}'):3001/health"
echo ""
