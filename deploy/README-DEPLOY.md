# Разворачивание релизного пакета Doom 2D Forever Web

Этот архив содержит всё необходимое для запуска веб-версии Doom 2D Forever и серверного прокси-моста:

- `web/` — готовая статическая PWA-сборка (`index.html`, JS/CSS, Service Worker, `Doom2DF.wasm`, ресурсы `assets/`).
- `bridge/d2df-bridge` — прокси-мост (WebSocket / HTTP/3 WebTransport ↔ ENet UDP) для подключения к классическим серверам Doom 2D Forever и гибридного хостинга.
- `scripts/signaling-server.mjs` — опциональный WebRTC-сигналинг для комнат по короткому коду.
- `deploy/Caddyfile` — пример конфигурации Caddy с HTTPS, кэшированием и проксированием `/bridge` и `/signal`.
- `deploy/d2df-bridge.service` — hardened systemd-юнит для `d2df-bridge`.
- `deploy/docker-compose.yml` — пример запуска всего стека через Docker Compose.

## 1. Проверка контрольной суммы

```bash
sha256sum -c SHA256SUMS
```

При необходимости также можно проверить подлинность сборки (SLSA provenance):

```bash
gh attestation verify doom2d-forever-web-*.tar.gz -R albrys-klanky/Doom2D-Forever
```

## 2. Запуск прокси-моста `d2df-bridge` (systemd)

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin d2df
sudo install -m 0755 bridge/d2df-bridge /usr/local/bin/d2df-bridge
sudo install -m 0644 deploy/d2df-bridge.service /etc/systemd/system/d2df-bridge.service

cat <<'ENV' | sudo tee /etc/d2df-bridge.env
D2DF_BRIDGE_WS_LISTEN=127.0.0.1:8788
D2DF_BRIDGE_PUBLIC_HOST=play.example.com
D2DF_BRIDGE_TOKEN=замените-на-длинный-секретный-токен
D2DF_BRIDGE_ALLOW_PRIVATE=false
D2DF_BRIDGE_TUNNEL_PORT_START=25700
D2DF_BRIDGE_TUNNEL_PORT_END=25799
ENV
sudo chmod 0600 /etc/d2df-bridge.env

sudo systemctl daemon-reload
sudo systemctl enable --now d2df-bridge
```

## 3. Публикация веб-ресурсов (`web/`)

Скопируйте содержимое `web/` в корень вашего веб-сервера (например, `/srv/www`) и подключите `deploy/Caddyfile` (или эквивалентную конфигурацию nginx).

Рекомендации безопасности:
- Не включайте `D2DF_BRIDGE_ALLOW_PRIVATE=true` на публичном сервере (защита от SSRF).
- Задайте `D2DF_BRIDGE_TOKEN` или ограничьте список целей через `D2DF_BRIDGE_ALLOW_SERVERS`.
- Отдавайте `sw.js`, `manifest.webmanifest`, `assets/manifest.json` и `*.wasm` без агрессивного кэширования.
