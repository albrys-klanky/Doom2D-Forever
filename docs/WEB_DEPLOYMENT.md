# Doom 2D Forever WebAssembly Build & Deployment Guide

This guide covers building, packaging, and deploying the browser port of **Doom 2D Forever** (WASM + PWA + WebRTC P2P + Rust `d2df-bridge`).

---

## 1. Quick Local Build

### Prerequisites
- **WASM toolchain** (`FPC 3.3.1 wasm32-wasip1`, `wasi-sdk`, `Binaryen`): install via `make -f Makefile.wasm toolchain` or build `Dockerfile.wasm`.
- **Node.js 22+** and **Python 3.10+** (for the web frontend and official open `DF-Assets`).
- **Rust 1.85+** (optional, for building the `d2df-bridge` proxy).

### Build Commands
```bash
# 1. Build Doom2DF.wasm (with libenet 1.3.18 & Asyncify) + fetch DF-Assets + build production PWA
make -f Makefile.wasm web-build

# 2. Preview production bundle locally (with Service Worker)
npm --prefix web run preview

# 3. Build Rust bridge binary for native crossplay
make -f Makefile.wasm bridge

# 4. Package deterministic release archive (web/ + bridge/d2df-bridge + deploy configs + SHA256SUMS)
bash scripts/package-release.sh v0.1.0 linux-x86_64 dist-release
```

---

## 2. Full-Stack Deployment with Docker Compose

After building `web/dist` (via `make -f Makefile.wasm web-build`), launch the web server, Rust bridge, and optional signaling server together:

```bash
export D2DF_DOMAIN=play.example.com
export D2DF_BRIDGE_PUBLIC_HOST=play.example.com
export D2DF_BRIDGE_TOKEN="replace-with-a-strong-secret-token"
docker compose up -d --build
```

### Exposed Server Ports

| Port | Protocol | Purpose |
| :--- | :--- | :--- |
| `80`, `443` | TCP / UDP | HTTPS + PWA static assets + WebSocket reverse proxy (`/bridge`, `/signal`) |
| `8789` | UDP | HTTP/3 WebTransport QUIC endpoint (optional, low-latency datagrams) |
| `25700-25799` | UDP | Public UDP port pool for reverse tunnels (native clients -> browser host) |

---

## 3. Networking Modes

1. **Serverless P2P (Manual SDP):** works out of the box on any static host (GitHub Pages, Cloudflare Pages, Caddy/Nginx) — players exchange compact `D2DF1:...` codes.
2. **Room-Code P2P (WebSocket):** configure `wss://play.example.com/signal` in the Network panel or run `node scripts/signaling-server.mjs` locally.
3. **Native Doom 2D Forever Crossplay (`d2df-bridge`):**
   - **WebSocket:** `wss://play.example.com/bridge` (supported in all modern browsers).
   - **HTTP/3 WebTransport:** `https://play.example.com:8789` (QUIC datagrams without TCP head-of-line blocking). For production, pass valid TLS certificates via `--wt-cert` and `--wt-key`.
   - **Local LAN / localhost testing:** start the bridge with `--allow-private --public-host 127.0.0.1` (keep `--allow-private` disabled in production).

---

## 4. PWA, Offline Mode & Touch Controls

- **App Installation:** Chromium/Edge/Android browsers expose the **Install** button in the top bar; on iOS Safari the button opens a guided "Share -> Add to Home Screen" dialog.
- **Offline Play:** after the first load, `doom2df.wasm`, `DF-Assets`, custom WAD/PK3 files, and saves are cached in Service Worker + IndexedDB so singleplayer runs offline.
- **Touch Controls:** phones and tablets automatically show a multi-touch gamepad overlay (slide-capable D-pad + `FIRE`, `JUMP`, `USE`, `WEAP`, `ESC`, `ENTER`, `KEYB`). Toggle `AUTO` / `ON` / `OFF` manually in the **Controls** tab.
