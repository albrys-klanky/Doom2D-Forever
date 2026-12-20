#!/usr/bin/env bash
# Packages the deterministic Doom 2D Forever Web release archive:
#   - Static web assets (web/dist: HTML, JS, CSS, Service Worker, Doom2DF.wasm, DF-Assets)
#   - Compiled d2df-bridge proxy binary (WebSocket/WebTransport <-> UDP)
#   - Deployment configs (Caddyfile, docker-compose.yml, systemd unit, signaling-server.mjs)
#   - Deployment guide (README-DEPLOY.md) and GPLv3 license (COPYING)
# Produces a reproducible tar.gz archive and SHA256SUMS checksum file.

set -euo pipefail

VERSION="${1:-dev}"
ARCH="${2:-linux-x86_64}"
OUT_DIR="${3:-dist-release}"
WEB_DIST="${WEB_DIST:-web/dist}"
BRIDGE_BIN="${BRIDGE_BIN:-bridge/target/release/d2df-bridge}"
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2>/dev/null || date +%s)}"

if [[ ! "${VERSION}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ || "${VERSION}" == *".."* ]]; then
  echo "Error: invalid VERSION '${VERSION}' (must match ^[A-Za-z0-9][A-Za-z0-9._-]*$ without '..')" >&2
  exit 1
fi

if [[ ! "${ARCH}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ || "${ARCH}" == *".."* ]]; then
  echo "Error: invalid ARCH '${ARCH}' (must match ^[A-Za-z0-9][A-Za-z0-9._-]*$ without '..')" >&2
  exit 1
fi

if [[ ! -d "${WEB_DIST}" || ! -f "${WEB_DIST}/index.html" ]]; then
  echo "Error: web build directory '${WEB_DIST}' not found or missing index.html" >&2
  exit 1
fi

if [[ ! -x "${BRIDGE_BIN}" ]]; then
  echo "Error: proxy binary '${BRIDGE_BIN}' not found or not executable" >&2
  exit 1
fi

PKG_NAME="doom2d-forever-web-${VERSION}-${ARCH}"
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGE_DIR}"' EXIT

mkdir -p "${STAGE_DIR}/${PKG_NAME}/web" \
         "${STAGE_DIR}/${PKG_NAME}/bridge" \
         "${STAGE_DIR}/${PKG_NAME}/deploy" \
         "${STAGE_DIR}/${PKG_NAME}/scripts" \
         "${OUT_DIR}"

cp -a "${WEB_DIST}/." "${STAGE_DIR}/${PKG_NAME}/web/"
install -m 0755 "${BRIDGE_BIN}" "${STAGE_DIR}/${PKG_NAME}/bridge/d2df-bridge"
install -m 0644 deploy/Caddyfile "${STAGE_DIR}/${PKG_NAME}/deploy/Caddyfile"
install -m 0644 deploy/d2df-bridge.service "${STAGE_DIR}/${PKG_NAME}/deploy/d2df-bridge.service"
install -m 0644 docker-compose.yml "${STAGE_DIR}/${PKG_NAME}/deploy/docker-compose.yml"
install -m 0644 scripts/signaling-server.mjs "${STAGE_DIR}/${PKG_NAME}/scripts/signaling-server.mjs"
install -m 0644 deploy/README-DEPLOY.md "${STAGE_DIR}/${PKG_NAME}/README-DEPLOY.md"
install -m 0644 COPYING "${STAGE_DIR}/${PKG_NAME}/COPYING"

# Normalize permissions across hosts so release archive hashes are reproducible
chmod -R a+rX,go-w "${STAGE_DIR}/${PKG_NAME}"
chmod 0755 "${STAGE_DIR}/${PKG_NAME}/bridge/d2df-bridge"

ARCHIVE_PATH="$(cd "${OUT_DIR}" && pwd)/${PKG_NAME}.tar.gz"
tar -C "${STAGE_DIR}" \
  --sort=name \
  --mtime="@${SOURCE_DATE_EPOCH}" \
  --owner=0 \
  --group=0 \
  --numeric-owner \
  -cf - "${PKG_NAME}" | gzip -n > "${ARCHIVE_PATH}"

(
  cd "${OUT_DIR}"
  sha256sum "${PKG_NAME}.tar.gz" > SHA256SUMS
)

echo "Release archive created: ${ARCHIVE_PATH}"
cat "${OUT_DIR}/SHA256SUMS"
