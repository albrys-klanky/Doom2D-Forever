# Deploying the Web-Doom2D-Forever Release Package

This release archive bundles everything needed to host the Doom 2D Forever web frontend and its crossplay bridge proxy:

- `web/` — production static PWA assets (`index.html`, JS/CSS, Service Worker, `Doom2DF.wasm`, `assets/`).
- `bridge/d2df-bridge` — proxy server (WebSocket / HTTP/3 WebTransport <-> ENet UDP) for connecting to native Doom 2D Forever servers and hybrid hosting.
- `scripts/signaling-server.mjs` — optional WebRTC room-code signaling server.
- `deploy/Caddyfile` — sample Caddy reverse-proxy config with HTTPS, cache headers, and `/bridge` + `/signal` routes.
- `deploy/d2df-bridge.service` — hardened systemd unit for `d2df-bridge`.
- `deploy/docker-compose.yml` — sample full-stack Docker Compose configuration.

## 1. Verify Integrity & Provenance

```bash
sha256sum -c SHA256SUMS
```

Verify the GitHub SLSA build provenance attestation:

```bash
gh attestation verify web-doom2d-forever-<version>-linux-x86_64.tar.gz -R albrys-klanky/Web-Doom2D-Forever
```

## 2. Run `d2df-bridge` via systemd

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin d2df
sudo install -m 0755 bridge/d2df-bridge /usr/local/bin/d2df-bridge
sudo install -m 0644 deploy/d2df-bridge.service /etc/systemd/system/d2df-bridge.service

cat <<'ENV' | sudo tee /etc/d2df-bridge.env
D2DF_BRIDGE_WS_LISTEN=127.0.0.1:8788
D2DF_BRIDGE_PUBLIC_HOST=play.example.com
D2DF_BRIDGE_TOKEN=replace-with-a-strong-secret-token
D2DF_BRIDGE_ALLOW_PRIVATE=false
D2DF_BRIDGE_TUNNEL_PORT_START=25700
D2DF_BRIDGE_TUNNEL_PORT_END=25799
ENV
sudo chmod 0600 /etc/d2df-bridge.env

sudo systemctl daemon-reload
sudo systemctl enable --now d2df-bridge
```

## 3. Serve Static Web Assets (`web/`)

Copy `web/` to your web server root (for example `/srv/www`) and configure Caddy using `deploy/Caddyfile` (or an equivalent nginx configuration). For bare-metal systemd deployments, update the `reverse_proxy` upstreams in `deploy/Caddyfile` from Docker service names (`bridge:8788`, `signaling:8787`) to `127.0.0.1:8788` and `127.0.0.1:8787`. Note that `deploy/docker-compose.yml` is included as a reference configuration for building and running from a repository checkout.

Security recommendations:
- Keep `D2DF_BRIDGE_ALLOW_PRIVATE=false` on public hosts (SSRF protection).
- Set `D2DF_BRIDGE_TOKEN` or restrict destinations via `D2DF_BRIDGE_ALLOW_SERVERS`.
- Do not aggressively cache `sw.js`, `manifest.webmanifest`, `assets/manifest.json`, or `*.wasm`.
