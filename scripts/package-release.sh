#!/usr/bin/env bash
# Упаковывает релизный архив Doom 2D Forever Web:
#   - статические веб-ресурсы (web/dist: HTML, JS, CSS, Service Worker, Doom2DF.wasm, DF-Assets)
#   - скомпилированный прокси-бинарник d2df-bridge (WebSocket/WebTransport <-> UDP)
#   - конфигурации разворачивания (Caddyfile, docker-compose.yml, systemd unit, signaling-server.mjs)
#   - инструкцию README-DEPLOY.md и лицензию COPYING
# Формирует детерминированный tar.gz и файл контрольных сумм SHA256SUMS.

set -euo pipefail

VERSION="${1:-dev}"
ARCH="${2:-linux-x86_64}"
OUT_DIR="${3:-dist-release}"
WEB_DIST="${WEB_DIST:-web/dist}"
BRIDGE_BIN="${BRIDGE_BIN:-bridge/target/release/d2df-bridge}"
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2>/dev/null || date +%s)}"

if [[ ! -d "${WEB_DIST}" || ! -f "${WEB_DIST}/index.html" ]]; then
  echo "Ошибка: каталог веб-сборки '${WEB_DIST}' не найден или не содержит index.html" >&2
  exit 1
fi

if [[ ! -x "${BRIDGE_BIN}" ]]; then
  echo "Ошибка: бинарник прокси '${BRIDGE_BIN}' не найден или не является исполняемым" >&2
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

echo "Релизный пакет создан: ${ARCHIVE_PATH}"
cat "${OUT_DIR}/SHA256SUMS"
