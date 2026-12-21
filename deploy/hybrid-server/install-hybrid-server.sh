#!/usr/bin/env bash
# Idempotent setup script for a co-located Doom 2D Forever Hybrid Dedicated Server
# (Native UDP + Web Crossplay via d2df-bridge loopback alias, without WARP on the game server).
#
# Usage:
#   sudo bash deploy/hybrid-server/install-hybrid-server.sh \
#     --public-ip 203.0.113.10 \
#     --proxy-domain play.example.com \
#     --port 25666 \
#     --server-name "My Hybrid DM Server"
#
# Notes:
#   - Runs Doom2DF-server under a dedicated `d2df-server` system user (separate from `d2df`),
#     so any per-UID WARP routing or nftables killswitch for `d2df-bridge` is NEVER modified
#     and NEVER wraps game server traffic.
#   - Configures `D2DF_BRIDGE_LOCAL_TARGETS` in `/etc/d2df-bridge.env` so web players connecting
#     to `<PUBLIC_IP>:<PORT>` or `<PUBLIC_IP>:57133` via `d2df-bridge` reach the local server
#     over `127.0.0.1` without enabling `D2DF_BRIDGE_ALLOW_PRIVATE`.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

PUBLIC_IP=""
PROXY_DOMAIN=""
GAME_PORT="25666"
PING_PORT="57133"
SERVER_NAME="Doom2DF Hybrid Server (Web+Native)"
BRIDGE_ENV_FILE="/etc/d2df-bridge.env"
SKIP_SERVER_BUILD=0
SKIP_BRIDGE_REBUILD=0
SKIP_ASSETS=0

usage() {
  cat <<'EOF'
Usage: sudo bash deploy/hybrid-server/install-hybrid-server.sh [options]

Options:
  --public-ip <IPv4>        Public IPv4 of this VPS (required unless auto-detected)
  --proxy-domain <host>     Optional public domain of d2df-bridge (e.g. play.example.com)
  --port <1024-65535>       Game server ENet UDP port (default: 25666)
  --server-name <name>      Server name advertised on master servers
  --bridge-env <path>       Path to d2df-bridge env file (default: /etc/d2df-bridge.env)
  --skip-server-build       Use existing build/native-headless/Doom2DF or /usr/local/bin/Doom2DF-server
  --skip-bridge-rebuild     Skip rebuilding/reinstalling /usr/local/bin/d2df-bridge
  --skip-assets             Skip fetching DF-Assets if already installed
  -h, --help                Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-ip) PUBLIC_IP="${2:-}"; shift 2 ;;
    --proxy-domain) PROXY_DOMAIN="${2:-}"; shift 2 ;;
    --port) GAME_PORT="${2:-}"; shift 2 ;;
    --server-name) SERVER_NAME="${2:-}"; shift 2 ;;
    --bridge-env) BRIDGE_ENV_FILE="${2:-}"; shift 2 ;;
    --skip-server-build) SKIP_SERVER_BUILD=1; shift ;;
    --skip-bridge-rebuild) SKIP_BRIDGE_REBUILD=1; shift ;;
    --skip-assets) SKIP_ASSETS=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ ${EUID} -ne 0 ]]; then
  echo "ERROR: this script must be run as root (use sudo)." >&2
  exit 1
fi

# Validate port strictly
if ! [[ "${GAME_PORT}" =~ ^[0-9]+$ ]] || (( GAME_PORT < 1024 || GAME_PORT > 65535 )); then
  echo "ERROR: --port must be an integer between 1024 and 65535 (got '${GAME_PORT}')." >&2
  exit 1
fi

# Strictly validate --server-name to prevent config corruption or console command injection into server.cfg
if [[ -z "${SERVER_NAME}" || ${#SERVER_NAME} -gt 64 ]] || [[ "${SERVER_NAME}" == *$'\n'* || "${SERVER_NAME}" == *$'\r'* ]] || [[ "${SERVER_NAME}" =~ [\"\'\\\;\`\$[:cntrl:]] ]]; then
  echo "ERROR: --server-name must be 1..64 printable characters and must not contain quotes, backslashes, semicolons, newlines, or control characters." >&2
  exit 1
fi

# Auto-detect public IPv4 if not provided
if [[ -z "${PUBLIC_IP}" ]]; then
  PUBLIC_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1; i<=NF; i++) if ($i=="src") {print $(i+1); exit}}' || true)"
fi

if ! [[ "${PUBLIC_IP}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
  echo "ERROR: could not determine a valid public IPv4 address. Pass --public-ip <IPv4>." >&2
  exit 1
fi

# Auto-read D2DF_BRIDGE_PUBLIC_HOST from bridge env file if --proxy-domain was omitted
if [[ -z "${PROXY_DOMAIN}" && -f "${BRIDGE_ENV_FILE}" ]]; then
  PROXY_DOMAIN="$(grep -E '^D2DF_BRIDGE_PUBLIC_HOST=' "${BRIDGE_ENV_FILE}" | tail -n 1 | cut -d= -f2- | tr -d '[:space:]"'\''' || true)"
fi

if [[ -n "${PROXY_DOMAIN}" ]]; then
  if ! [[ "${PROXY_DOMAIN}" =~ ^[A-Za-z0-9.-]+$ ]]; then
    echo "ERROR: invalid --proxy-domain '${PROXY_DOMAIN}'." >&2
    exit 1
  fi
fi

echo "==> Installing Doom 2D Forever Hybrid Dedicated Server"
echo "    Public IPv4 : ${PUBLIC_IP}"
echo "    Game Port   : ${GAME_PORT}/udp (ENet)"
echo "    Ping Port   : ${PING_PORT}/udp (Server browser DF ping)"
[[ -n "${PROXY_DOMAIN}" ]] && echo "    Proxy Host  : ${PROXY_DOMAIN}"

# 1. Create dedicated unprivileged system user (distinct from `d2df` so WARP never wraps game traffic)
if ! id -u d2df-server >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin d2df-server
  echo "==> Created system user 'd2df-server'"
fi

SERVER_UID="$(id -u d2df-server)"
if id -u d2df >/dev/null 2>&1; then
  BRIDGE_UID="$(id -u d2df)"
  if [[ "${SERVER_UID}" == "${BRIDGE_UID}" ]]; then
    echo "ERROR: d2df-server UID (${SERVER_UID}) must differ from d2df UID (${BRIDGE_UID}) to avoid WARP wrapping." >&2
    exit 1
  fi
  echo "==> Verified UID isolation: d2df-server=${SERVER_UID} != d2df=${BRIDGE_UID} (no WARP wrapping)"
fi

# 2. Build & install headless native Doom2DF-server binary
if [[ ${SKIP_SERVER_BUILD} -eq 0 ]]; then
  if ! command -v fpc >/dev/null 2>&1 || ! command -v make >/dev/null 2>&1 || ! command -v ld >/dev/null 2>&1 || ! ldconfig -p 2>/dev/null | grep -q 'libenet\.so'; then
    if command -v apt-get >/dev/null 2>&1; then
      echo "==> Installing Free Pascal, make, binutils, and libenet build dependencies..."
      DEBIAN_FRONTEND=noninteractive apt-get update -qq
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
        fp-compiler fp-units-rtl fp-units-base fp-units-fcl fp-utils libenet-dev make binutils git python3
    else
      echo "ERROR: fpc, make, ld, or libenet-dev is missing and apt-get is unavailable. Install them or pass --skip-server-build." >&2
      exit 1
    fi
  fi
  echo "==> Building headless Doom2DF-server..."
  make -C "${REPO_ROOT}" -f Makefile.wasm native-headless
fi

if [[ -f "${REPO_ROOT}/build/native-headless/Doom2DF" ]]; then
  install -m 0755 -o root -g root "${REPO_ROOT}/build/native-headless/Doom2DF" /usr/local/bin/Doom2DF-server
elif [[ ! -x /usr/local/bin/Doom2DF-server ]]; then
  echo "ERROR: /usr/local/bin/Doom2DF-server not found and build/native-headless/Doom2DF missing." >&2
  exit 1
fi

# 3. Install official open DF-Assets (read-only root:root) so native & web clients share identical WADs
install -d -m 0755 -o root -g root /usr/local/share/d2df-server
if [[ ${SKIP_ASSETS} -eq 0 && ! -f /usr/local/share/d2df-server/data/game.pk3 ]]; then
  echo "==> Fetching and packing official open DF-Assets into /usr/local/share/d2df-server..."
  python3 "${REPO_ROOT}/scripts/fetch-df-assets.py" --out /usr/local/share/d2df-server
  chown -R root:root /usr/local/share/d2df-server
  find /usr/local/share/d2df-server -type d -exec chmod 0755 {} +
  find /usr/local/share/d2df-server -type f -exec chmod 0644 {} +
fi

# 4. Provision runtime state dir and read-only server config
install -d -m 0750 -o d2df-server -g d2df-server /var/lib/d2df-server
install -d -m 0750 -o root -g d2df-server /etc/d2df-server

if [[ ! -f /etc/d2df-server/server.cfg ]]; then
  {
    while IFS= read -r line || [[ -n "${line}" ]]; do
      case "${line}" in
        "sv_name "*) printf 'sv_name "%s"\n' "${SERVER_NAME}" ;;
        "sv_port "*) printf 'sv_port %s\n' "${GAME_PORT}" ;;
        "host 0.0.0.0 "*) printf 'host 0.0.0.0 %s doom2d.pk3 MAP01 0\n' "${GAME_PORT}" ;;
        *) printf '%s\n' "${line}" ;;
      esac
    done < "${SCRIPT_DIR}/server.cfg.example"
  } > /etc/d2df-server/server.cfg
  chown root:d2df-server /etc/d2df-server/server.cfg
  chmod 0640 /etc/d2df-server/server.cfg
  echo "==> Created /etc/d2df-server/server.cfg (mode 0640, root:d2df-server)"
else
  echo "==> Keeping existing /etc/d2df-server/server.cfg"
fi

# 5. Install and enable hardened systemd unit (auto-starts on reboot)
install -m 0644 -o root -g root "${SCRIPT_DIR}/d2df-server.service" /etc/systemd/system/d2df-server.service
systemctl daemon-reload
systemctl enable --now d2df-server
echo "==> Enabled and started d2df-server.service"

# 6. Rebuild & configure d2df-bridge with explicit --local-target loopback aliases (without touching WARP/nftables)
if [[ ${SKIP_BRIDGE_REBUILD} -eq 0 ]]; then
  if command -v cargo >/dev/null 2>&1; then
    echo "==> Rebuilding d2df-bridge with --local-target support..."
    make -C "${REPO_ROOT}" -f Makefile.wasm bridge
    install -m 0755 -o root -g root "${REPO_ROOT}/bridge/target/release/d2df-bridge" /usr/local/bin/d2df-bridge
  else
    echo "WARNING: cargo not found; skipping d2df-bridge rebuild. Ensure /usr/local/bin/d2df-bridge supports --local-target." >&2
  fi
fi

LOCAL_TARGETS="${PUBLIC_IP}:${GAME_PORT}=127.0.0.1:${GAME_PORT},${PUBLIC_IP}:${PING_PORT}=127.0.0.1:${PING_PORT}"
if [[ -n "${PROXY_DOMAIN}" && "${PROXY_DOMAIN}" != "${PUBLIC_IP}" ]]; then
  LOCAL_TARGETS="${LOCAL_TARGETS},${PROXY_DOMAIN}:${GAME_PORT}=127.0.0.1:${GAME_PORT},${PROXY_DOMAIN}:${PING_PORT}=127.0.0.1:${PING_PORT}"
fi

if [[ -f "${BRIDGE_ENV_FILE}" ]]; then
  # Create temp file in the same directory as BRIDGE_ENV_FILE with 0600 permissions before writing
  # so mv performs an atomic same-filesystem rename without briefly exposing secrets under /etc.
  TMP_ENV="$(mktemp "${BRIDGE_ENV_FILE}.tmp.XXXXXX")"
  trap 'rm -f "${TMP_ENV:-}"' EXIT
  chown root:root "${TMP_ENV}"
  chmod 0600 "${TMP_ENV}"
  grep -vE '^D2DF_BRIDGE_LOCAL_TARGETS=' "${BRIDGE_ENV_FILE}" > "${TMP_ENV}" || true
  printf 'D2DF_BRIDGE_LOCAL_TARGETS=%s\n' "${LOCAL_TARGETS}" >> "${TMP_ENV}"
  mv -f "${TMP_ENV}" "${BRIDGE_ENV_FILE}"
  trap - EXIT
  echo "==> Updated D2DF_BRIDGE_LOCAL_TARGETS in ${BRIDGE_ENV_FILE} (mode 0600)"

  restarted_bridge=0
  for bridge_unit in d2df-bridge.service d2df-bridge-warp.service; do
    if systemctl is-active --quiet "${bridge_unit}"; then
      systemctl restart "${bridge_unit}"
      echo "==> Restarted active ${bridge_unit} (WARP & nftables untouched)"
      restarted_bridge=1
    fi
  done
  if [[ ${restarted_bridge} -eq 0 ]]; then
    echo "NOTE: no active d2df-bridge.service or d2df-bridge-warp.service found; restart your bridge unit manually when ready."
  fi
else
  echo "NOTE: ${BRIDGE_ENV_FILE} does not exist yet. Add the following line when configuring d2df-bridge:"
  echo "  D2DF_BRIDGE_LOCAL_TARGETS=${LOCAL_TARGETS}"
fi

echo ""
echo "==> Done! Remember to allow inbound UDP ports in your host/cloud firewall for native players:"
echo "      - ${GAME_PORT}/udp (Doom 2D Forever ENet game traffic)"
echo "      - ${PING_PORT}/udp (Doom 2D Forever server-browser ping replies)"
echo "    Verify everything with:"
echo "      sudo bash deploy/hybrid-server/verify-hybrid-server.sh --public-ip ${PUBLIC_IP} --port ${GAME_PORT}"
