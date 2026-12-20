# Stage 2 Verification Report: Browser P2P Multiplayer (WebRTC DataChannel + Real libenet 1.3.18)

## 1. Architectural Changes

### 1.1. Real `libenet 1.3.18` Inside `Doom2DF.wasm`
- Compiled upstream `enet v1.3.18` C sources directly into `Doom2DF.wasm` backed by `src/web/enet_web.c`.
- Virtualized POSIX UDP socket operations (`net_socket_create`, `bind`, `send`, `receive`, `poll`, `destroy`, `net_resolve_host`) routed through the browser `NetRouter` (`1..1023` FD recycling within `FD_SETSIZE`).
- Fixed `enet_socketset_select` readiness accounting to eliminate TOCTOU mismatches.

### 1.2. Browser Networking & Signaling Stack (`web/src/net/`, `scripts/`)
- `web/src/net/router.ts`: virtual IPv4 subnet router (`127.0.0.1` loopback, `10.200.0.0/16` WebRTC P2P, `10.201.0.0/16` Bridge).
- `web/src/net/signaling.ts`: compact `D2DF1:` gzipped SDP codec with streaming `DecompressionStream` and a hard 64 KiB `MAX_DECOMPRESSED_SDP_BYTES` zip-bomb defense, plus WebSocket room-code client.
- `web/src/net/webrtc.ts`: star-topology `P2PNetworkManager` with unreliable/unordered `RTCDataChannel` transport, monotonic `sessionId` race guards, and background Web Worker host keep-alive (~36 Hz).
- `scripts/signaling-server.mjs`: zero-dependency RFC 6455 WebSocket room signaling server enforcing star topology, frame size limits, connection limits (`MAX_CONNECTIONS = 1000`), and idle timeouts (`120s`).

## 2. Verification Results

- Verified live 2-player and 3-player browser-to-browser `Doom2DF.wasm` matches over WebRTC DataChannel (both manual SDP and WebSocket room-code signaling).
- Verified reliable chat (including CP1251 Cyrillic), player replication, disconnect, and reconnect without engine crashes or desyncs.

## 3. Security Controls Verified

- Streaming gzip decompression cap (`64 KiB`) against SDP zip bombs.
- Star-topology enforcement in `scripts/signaling-server.mjs` and `webrtc.ts` (clients may only signal the host).
- Console argument quoting (`quoteConsoleArg`) and CP1251 encoding (`encodeCp1251`) preventing command injection.
