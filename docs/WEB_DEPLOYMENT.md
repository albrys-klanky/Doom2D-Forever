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
| `25666` | UDP | Optional co-located hybrid dedicated game server (ENet 1.3.x, native + web) |
| `57133` | UDP | Optional co-located game server browser ping replies (`NET_PING_PORT = 0xDF2D`) |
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

---

## 5. Co-Located Hybrid Dedicated Game Server (Native + Web Crossplay)

You can run a headless **Doom 2D Forever** dedicated server on the same VPS as `d2df-bridge` so **native players** (direct UDP) and **browser players** (via `d2df-bridge`) play together in the same match, and the server appears in the public master server list (`dfms.doom2d.org` / `dfms2.doom2d.org`).

### How Traffic Flows (Without WARP on the Game Server)

- **Native players** connect directly to `<PUBLIC_IP>:25666/udp` (ENet) and ping `<PUBLIC_IP>:57133/udp`.
- **Master server announcements** go directly from the VPS's public IPv4. Because `d2df-server.service` runs under its own unprivileged system user (`d2df-server`, distinct from `d2df`), any per-UID WARP routing or `nftables` killswitch configured for `d2df-bridge` does **not** wrap or interfere with the game server.
- **Web players** select the server from the in-game server list (or connect by `<PUBLIC_IP>:25666`). `d2df-bridge` matches exact entries in `D2DF_BRIDGE_LOCAL_TARGETS` (or `--local-target`) and routes only those `(public_host, public_port)` pairs over loopback (`127.0.0.1`), bypassing hairpin NAT / WARP while keeping `D2DF_BRIDGE_ALLOW_PRIVATE=false` and full SSRF protection intact.

### Automated Installation (Ubuntu / Debian systemd)

```bash
sudo bash deploy/hybrid-server/install-hybrid-server.sh \
  --public-ip 203.0.113.10 \
  --proxy-domain play.example.com \
  --port 25666 \
  --server-name "Doom2DF Hybrid Server (Web+Native)"
```

What the installer configures:
1. Creates a dedicated unprivileged `d2df-server` user (verified distinct from `d2df`).
2. Builds `make -f Makefile.wasm native-headless` and installs `/usr/local/bin/Doom2DF-server`.
3. Packs official open `DF-Assets` into `/usr/local/share/d2df-server` (read-only `root:root`) so native and browser clients share identical WADs (`doom2d.pk3`).
4. Installs `/etc/d2df-server/server.cfg` (mode `0640`, `root:d2df-server`, RCON disabled, IP-level autoban disabled for `127.0.0.1` web proxy compatibility while `d2df-bridge` enforces per-session ENet filtering and rate limits).
5. Installs and enables the hardened `deploy/hybrid-server/d2df-server.service` systemd unit so the server starts automatically on reboot and restarts on failure.
6. Rebuilds `d2df-bridge` and adds explicit loopback aliases to `/etc/d2df-bridge.env` (mode `0600`) without modifying WARP or `nftables`:

```ini
D2DF_BRIDGE_ALLOW_PRIVATE=false
D2DF_BRIDGE_LOCAL_TARGETS=203.0.113.10:25666=127.0.0.1:25666,203.0.113.10:57133=127.0.0.1:57133,play.example.com:25666=127.0.0.1:25666,play.example.com:57133=127.0.0.1:57133
```

### Firewall & Verification

Open inbound UDP ports `25666/udp` and `57133/udp` in your host/cloud firewall for native players, then verify the full stack:

```bash
sudo bash deploy/hybrid-server/verify-hybrid-server.sh \
  --public-ip 203.0.113.10 \
  --port 25666 \
  --bridge-ws wss://play.example.com/bridge
```

The verification script checks systemd reboot persistence, non-WARP UID isolation, UDP listeners on `25666` and `57133`, direct server-browser `DF` ping/pong, master-server registration logs, SSRF rejection of direct `127.0.0.1` requests, and live ENet `CONNECT` <-> `VERIFY_CONNECT` relay through `d2df-bridge`.

