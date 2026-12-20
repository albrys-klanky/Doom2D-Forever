# Stage 3 Verification Report: Hybrid Bridge (Rust Bridge Server ↔ Native ENet UDP) & Crossplay

**Date:** 2026-12-15  
**Stage Goal:** Deliver full crossplay between browser WASM players and native desktop Doom 2D Forever servers/clients via a dedicated Rust bridge `d2df-bridge` (WebSocket binary + HTTP/3 WebTransport ↔ UDP ENet 1.3.x) in two modes: **Client Proxy** (browser → native server) and **Hybrid Reverse Tunnel** (native clients → browser host alongside WebRTC P2P players).

---

## 1. Architectural Changes

### 1.1. Bridge Server `d2df-bridge` (`bridge/`)

Written in Rust (`tokio 1.43`, `tokio-tungstenite 0.26`, `wtransport 0.6`, `clap 4.5`, `tracing 0.1`) with zero edits to the Pascal/C game engine sources (reusing the `10.201.0.0/16` subnet reserved in Stage 2's `NetRouter` and real `libenet 1.3.18` inside `Doom2DF.wasm`):

- **`bridge/src/main.rs` & `bridge/src/config.rs`**:
  - Single binary supporting both CLI flags and environment variables (`--ws-listen`, `--wt-listen`, `--wt-cert`, `--wt-key`, `--auth-token`, `--allow-private`, `--allow-server`, `--min/max-target-port`, `--tunnel-port-start/end`, `--tunnel-bind-ip`, `--max-sessions`, `--max-tunnel-clients`, `--max-pps`, `--max-bps`, `--idle-timeout-secs`).
  - Global semaphore capping concurrent sessions (`--max-sessions`), graceful `Ctrl+C` shutdown, handshake timeouts, frame size limits, and constant-time token verification.
- **`bridge/src/protocol.rs`**:
  - JSON control protocol (`open_proxy`, `open_tunnel`, `ping`, `close` ↔ `proxy_opened`, `tunnel_opened`, `tunnel_peer`, `pong`, `error`).
  - Compact 10-byte binary UDP frame `[ver=1][type=0x01][peer_ip: 4B][src_port: be16][dst_port: be16][payload <= 4096 B]`.
- **`bridge/src/session.rs`**:
  - **Client Proxy mode**: binds an ephemeral UDP socket connected to the validated target server and maps it to virtual IP `10.201.0.1` in the browser.
  - **Hybrid Reverse Tunnel mode**: allocates a free public UDP port from the configured pool (`25700–25799` by default), maintains a NAT table for inbound native clients (`10.201.0.2..254`), sends `tunnel_peer` control events to the browser, evicts idle peers after 60 s, and releases the UDP port automatically when the session closes.
- **`bridge/src/webtransport.rs`**:
  - HTTP/3 WebTransport support (`wtransport`, enabled by default via the `webtransport` feature): loads PEM cert/key or auto-generates a self-signed dev certificate and logs its 64-hex-char SHA-256 fingerprint (`cert_sha256_hex`).
  - JSON control messages travel over a single bidirectional QUIC stream (with bounded line reading) while 10-byte game UDP frames use unreliable HTTP/3 datagrams with zero head-of-line blocking.
- **`bridge/src/ssrf.rs` & `bridge/src/enet_filter.rs`**:
  - Strict destination host/IP validation (blocks loopback, RFC1918, CGNAT `100.64.0.0/10`, link-local / cloud metadata `169.254.0.0/16`, multicast/broadcast, IPv6 ULA/link-local, and IPv4-mapped private addresses by default; bypassable only via explicit `--allow-private` for LAN testing).
  - Resolve-once DNS binding directly to the verified `SocketAddr`, destination port bounds (`1024–65535`), and optional explicit server allowlist (`--allow-server host:port`).
  - Strict ENet 1.3.x packet filter: validates ENet header layout, rejects the compression flag (`0x4000`) unused by Doom 2D Forever, validates command flag bits, command range (`1..=12`), per-command minimum lengths, and `channelID`/`peerID` bounds; Doom 2D Forever ping queries (`'D','F'`) are permitted only on `NET_PING_PORT = 57133`.
  - Per-session token-bucket rate limiter (`max_pps` + `max_bps`).
- **`bridge/Dockerfile`, `bridge/.gitignore`, `Makefile.wasm`**:
  - Hardened multi-stage Docker image (`rust:1.85-slim` → `debian:bookworm-slim`, non-root user, `--features webtransport --locked`) exposing `8788/tcp`, `8789/udp`, `25700-25799/udp`, plus `make -f Makefile.wasm bridge`.

### 1.2. Browser Integration (`web/src/`)

- **`web/src/net/bridge.ts` (`BridgeClient`)**:
  - Supports both binary WebSocket (`ws://`/`wss://`) and HTTP/3 WebTransport (`https://`, with optional SHA-256 certificate hash pinning for self-signed setups).
  - Fully compatible 10-byte datagram codec, strict bridge URL and `host:port` validation, monotonic `connectionId` lifecycle guards, and simultaneous coexistence with `P2PNetworkManager` on the shared `NetRouter` (`10.200.0.0/16` for WebRTC, `10.201.0.0/16` for Bridge).
- **`web/src/engine/runtime.ts`**:
  - Integrated `BridgeClient` (`getBridge()`, `connectToBridgeServer()`, `onBridgeStateChange`, `onBridgeError`).
  - Background Web Worker host keep-alive remains active while either a P2P host or a Bridge reverse tunnel is running; leaving a multiplayer game cleanly shuts down both transports.
- **`web/src/net/lobbyUi.ts` & `web/src/main.ts`**:
  - Tab renamed to **Network** with three modes: `P2P (SDP)`, `P2P (WS)`, and **Native Bridge**.
  - **Native Bridge** mode supports joining a native server (Client Proxy with live connection card and TX/RX counters) and starting a **hybrid host** with a reverse tunnel (copyable `connect <host> <port>` command for desktop players and live list of connected native clients `10.201.0.2+`).
  - Auth token and SHA-256 certificate hash are kept strictly in tab memory and never written to `localStorage`.

---

## 2. Verification Results

| Check | Command / Scenario | Result |
| :--- | :--- | :--- |
| Rust bridge unit tests | `cargo test --manifest-path bridge/Cargo.toml` | **PASS** — **11/11** tests passed, **0 warnings** (protocol, ENet filter, IPv4/IPv6 SSRF, rate limiter, constant-time auth) |
| Rust bridge release build (WS + HTTP/3 WebTransport) | `cargo build --release --manifest-path bridge/Cargo.toml` | **PASS** — optimized `d2df-bridge` binary (**5.4 MB**) |
| Web frontend build & TypeScript check | `npm --prefix web run build` (`tsc --noEmit && vite build`) | **PASS** — 0 errors, production bundle built in **2.65 s** (`index.js` 42.53 KB gzip, `index.css` 4.58 KB gzip) |
| Frontend dependency audit | `npm --prefix web audit` | **PASS** — **0 vulnerabilities** |
| **Live E2E Test 1: Security + HTTP/3 WebTransport** | Real `d2df-bridge` in prod mode (`--auth-token`, `--wt-listen`) + test client | **PASS** — QUIC WebTransport listener started with SHA-256 fingerprint; missing/wrong token rejected (`unauthorized`); `127.0.0.1`, `169.254.169.254`, `10.0.0.1`, `192.168.1.1`, port `53`, and unlisted servers blocked (`target_blocked`); ENet filter dropped **3/3** non-game payloads (DNS, SSDP `M-SEARCH`, arbitrary text) and forwarded **1/1** valid ENet CONNECT |
| **Live E2E Test 2: Client Proxy crossplay** | Real `Doom2DF` client → 10-byte WS protocol → real `d2df-bridge` (ENet filter ON) → real native `Doom2DF` Dedicated Server (`127.0.0.1:25666`, `MAP01`, `libenet 1.3.17`) | **PASS** — tunnel `10.201.0.1 -> 127.0.0.1:25666`, server logged `Player366 joined the game.`, client logged `NET: Connected!`, tunneled **TX=67 packets (1,428 B)** and **RX=98 packets (16,074 B)** of real ENet traffic |
| **Live E2E Test 3: Hybrid Reverse Tunnel crossplay** | Real native `Doom2DF` client → public UDP `:25700` on `d2df-bridge` → 10-byte host WS protocol → real `Doom2DF` host (`MAP01`) | **PASS** — allocated tunnel `T000001` on UDP `:25700`, assigned virtual IP `10.201.0.2` (`tunnel_peer`) to incoming native client, host logged `Player1292 joined the game.`, client logged `NET: Connected!`, tunneled **Native→Host=67 packets (1,525 B)** and **Host→Native=98 packets (26,165 B)**; on tunnel close, port `:25700` was released and immediately reallocated without error |

### End-to-End Verification Log Excerpt

```text
[TEST 1] Security & HTTP/3 WebTransport:
  WT listener bound on 127.0.0.1:18789 (cert_sha256_hex=36e5f564925aaff1...1a0efa)
  Auth rejection (missing/wrong token): PASS (unauthorized)
  Private/Loopback/Metadata/Port53/Allowlist checks: PASS (target_blocked)
  ENet 1.3.x filter: 3/3 non-ENet payloads dropped, 1/1 ENet CONNECT forwarded

[TEST 2] Client Proxy (Browser Protocol -> Rust Bridge -> Native Doom2DF Server):
  Client Proxy opened: 10.201.0.1 -> 127.0.0.1:25666
  [SERVER] CON: Player366 joined the game.
  [CLIENT] CON: NET: Connected!
  Traffic tunneled: TX=67 pkts (1428 B), RX=98 pkts (16074 B)

[TEST 3] Hybrid Reverse Tunnel (Native Desktop Client -> Rust Bridge UDP :25700 -> Browser Host):
  Reverse Tunnel opened: T000001 listening on UDP :25700
  Assigned virtual IP 10.201.0.2 to incoming native client (remote UDP :20257)
  [HOST]   CON: Player1292 joined the game.
  [NATIVE] CON: NET: Connected!
  Traffic tunneled: Native->Host=67 pkts (1525 B), Host->Native=98 pkts (26165 B)
  Port release & immediate reuse (:25700): PASS
```

---

## 3. Bridge & Browser Client Security Controls

- **SSRF protection:** by default the bridge only permits outbound connections to public IP addresses on unprivileged ports (`1024–65535`), blocks loopback, private, and cloud metadata ranges, and supports an explicit server allowlist (`--allow-server`).
- **Game protocol validation & traffic caps:** all outbound UDP packets pass ENet 1.3.x framing validation (plus Doom 2D Forever ping validation on port `57133`), preventing arbitrary UDP amplification/proxying; per-session concurrency, packet-rate, and bandwidth limits are enforced.
- **Browser UI hygiene:** auth tokens and certificate hashes stay in memory only (never persisted to `localStorage`), addresses and ports are validated before opening connections, and displayed player names and errors are escaped.

---

## 4. Running & Operating `d2df-bridge`

### Local Build & Run

```bash
# Build release binary (WS + HTTP/3 WebTransport)
make -f Makefile.wasm bridge

# Production run (auth token + public host for reverse tunnels)
./bridge/target/release/d2df-bridge \
  --ws-listen 0.0.0.0:8788 \
  --wt-listen 0.0.0.0:8789 \
  --wt-cert /etc/ssl/bridge/fullchain.pem \
  --wt-key /etc/ssl/bridge/privkey.pem \
  --public-host bridge.example.com \
  --auth-token "your-secret-token" \
  --tunnel-port-start 25700 \
  --tunnel-port-end 25799

# Local LAN testing (permits 127.0.0.1 and RFC1918 networks)
./bridge/target/release/d2df-bridge --allow-private --public-host 127.0.0.1
```

### Running via Docker

```bash
docker build -t d2df-bridge ./bridge
docker run --rm -p 8788:8788/tcp -p 8789:8789/udp -p 25700-25799:25700-25799/udp \
  -e D2DF_BRIDGE_PUBLIC_HOST=bridge.example.com \
  -e D2DF_BRIDGE_TOKEN="your-secret-token" \
  d2df-bridge
```

---

## 5. Stage 3 Added & Modified Files

- **Rust bridge (`bridge/`):**
  - `bridge/Cargo.toml` (new)
  - `bridge/.gitignore` (new)
  - `bridge/Dockerfile` (new)
  - `bridge/src/main.rs` (new)
  - `bridge/src/config.rs` (new)
  - `bridge/src/protocol.rs` (new)
  - `bridge/src/ssrf.rs` (new)
  - `bridge/src/enet_filter.rs` (new)
  - `bridge/src/session.rs` (new)
  - `bridge/src/webtransport.rs` (new)
- **Browser shell & build:**
  - `web/src/net/bridge.ts` (new)
  - `web/src/engine/runtime.ts` (`BridgeClient` integration and reverse-tunnel keep-alive)
  - `web/src/net/lobbyUi.ts` (Native Bridge mode, Client Proxy, and Hybrid Host)
  - `web/src/main.ts` (Network drawer updates and bridge state subscriptions)
  - `Makefile.wasm` (added `bridge` target)
- **Documentation:**
  - `docs/stage3-verification-report.md` (new)
