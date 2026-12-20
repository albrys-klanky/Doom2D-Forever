# Stage 3 Verification Report: Hybrid Bridge (`d2df-bridge` <-> Native ENet UDP) & Crossplay

## 1. Architectural Changes

### 1.1. Rust Bridge Server (`bridge/`)
- Implemented `d2df-bridge` in Rust (`tokio`, `tokio-tungstenite`, `wtransport` HTTP/3 QUIC datagrams, `clap`, `tracing`).
- **Binary 10-byte UDP frame protocol** (`bridge/src/protocol.rs`): `[version=1, type=1, peer_ip_be(4), src_port_be(2), dst_port_be(2), payload...]`.
- **Two operating modes**:
  - **Client Proxy (`open_proxy`)**: maps a native Doom 2D Forever UDP server to virtual IP `10.201.0.1` so browser clients join native servers seamlessly.
  - **Reverse Tunnel (`open_tunnel`)**: allocates a public UDP port from `--tunnel-port-start..--tunnel-port-end` and NATs native desktop clients into `10.201.0.2+` so native clients join a browser-hosted match alongside WebRTC P2P players.
- **ENet packet validation & hardening** (`bridge/src/enet_filter.rs`, `bridge/src/session.rs`):
  - Validates ENet framing and `"DF..."` server info pings.
  - Allocates new NAT slots only for initiators (`ENet CONNECT` or `"DF..."` ping) to resist spoofed-ACK exhaustion.
  - Handshake timeouts (`10s`), WebSocket frame size limits (`16 KiB`), control line length caps, and non-root `Dockerfile` (`USER 10001:10001`, `--features webtransport --locked`).

### 1.2. Browser Integration (`web/src/`)
- `web/src/net/bridge.ts` (`BridgeClient`): supports both WebSocket (`ws://`/`wss://`) and HTTP/3 WebTransport (`https://` with optional SHA-256 certificate hash pinning), monotonic `connectionId` guards, and shared `NetRouter` coexistence with WebRTC P2P.
- `web/src/net/lobbyUi.ts` & `web/src/main.ts`: unified **Network** tab (`P2P (SDP)`, `P2P (WS)`, `Native Bridge`) with in-memory-only token and certificate hash storage (never written to `localStorage`).

## 2. Verification Results

- Rust unit & integration tests (`cargo test --features webtransport --locked --manifest-path bridge/Cargo.toml`) — PASS.
- End-to-end crossplay verified:
  - Browser WASM Client <-> `d2df-bridge` <-> Native Linux Server + Native Linux Client.
  - Browser WASM Hybrid Host <-> `d2df-bridge` Reverse Tunnel <-> Native Linux Client.

## 3. Running `d2df-bridge`

```bash
# Build release binary (WebSocket + HTTP/3 WebTransport)
cargo build --release --features webtransport --locked --manifest-path bridge/Cargo.toml

# Production run (token auth + public host for reverse tunnels, private IPs blocked)
./bridge/target/release/d2df-bridge \
  --ws-listen 127.0.0.1:8788 \
  --wt-listen 0.0.0.0:8789 \
  --public-host play.example.com \
  --auth-token "replace-with-strong-token"

# Local LAN / localhost development only
./bridge/target/release/d2df-bridge \
  --ws-listen 127.0.0.1:8788 \
  --allow-private \
  --public-host 127.0.0.1
```
