# Stage 2 Verification Report: Browser P2P Multiplayer (WebRTC DataChannel + Real libenet 1.3.18)

**Date:** 2026-12-15  
**Stage Goal:** Replace the Stage 0 networking stub in `wasm-web` with real compiled `libenet 1.3.18` backed by a virtual UDP transport (`enet_web.c`), implement browser `NetRouter` + WebRTC DataChannel (unordered/unreliable) + zero-backend signaling, and add a P2P networking tab to the web shell.

---

## 1. Architectural Changes

### 1.1. Real `libenet 1.3.18` Inside `Doom2DF.wasm`

- **`Makefile.wasm`**: added the `enet-src` target cloning official `lsalzman/enet` (`v1.3.18`) into `build/enet-src` (not committed to git). `wasm-web` compiles all 7 platform-independent ENet modules (`callbacks.c`, `compress.c`, `host.c`, `list.c`, `packet.c`, `peer.c`, `protocol.c`) alongside the new `src/web/enet_web.c` using `wasi-sdk` (`clang --target=wasm32-wasip1 -O2`). `src/web/enet_stub.c` is retained solely for the Stage 0 headless smoke test (`wasm-headless`).
- **`src/web/enet_web.c`**: complete ENet 1.3.18 platform backend (replacing `unix.c`) implementing virtual UDP sockets over `d2df_web.net_*` imports (`net_socket_create/bind/get_address/destroy/send/receive/poll`, `net_resolve_host`), scatter-gather `ENetBuffer` assembly, strict IPv4 network-byte-order parsing/formatting, and an **Asyncify-compatible `enet_socket_wait`** built on the single existing Asyncify import `d2df_web.sys_yield`. Blocking engine waits (`g_Net_Connect`, `g_Game_StartClient`, `g_Net_Wait_MapInfo`, WAD transfer from host) run asynchronously without modifying `g_net.pas`.
- **`src/game/web/system.inc`**: added `d2df_web.sys_poll_cmd` (executes at most 1 queued console command per tick via `g_Console_Process`, guarded against re-entrancy and deferred until ENet is ready via `g_Net_IsNetworkAvailable()`).

### 1.2. Browser Networking & Signaling Stack (`web/src/net/`, `scripts/`)

- **`web/src/net/router.ts` (`NetRouter`)**:
  - Virtual IPv4 routing: `10.200.0.1` (host), `10.200.0.2..254` (WebRTC peers), `127.0.0.1` (loopback), plus reserved hooks for `10.201.0.0/16` and `10.202.0.0/16` (Stage 3 native-server bridge).
  - Virtual UDP socket table with ephemeral port allocation (`49152–65534`), bounded RX queues (max 512 datagrams/socket), FD recycling within POSIX `FD_SETSIZE` (`1..1023`), and a 4-byte `[srcPort, dstPort]` header over DataChannel so the game socket (`25666`) and ping socket (`57133`) operate simultaneously.
- **`web/src/net/webrtc.ts` (`P2PNetworkManager`)**:
  - Star topology (Browser Host ↔ up to 253 clients) over real `RTCPeerConnection` and **unordered/unreliable `RTCDataChannel`** (`{ ordered: false, maxRetransmits: 0 }`, `binaryType = 'arraybuffer'`), eliminating TCP-over-TCP double reliability and head-of-line blocking under ENet.
  - Configurable STUN/ICE servers with strict URL scheme validation (`stun:`/`stuns:`/`turn:`/`turns:`).
- **`web/src/net/signaling.ts`**:
  - **Serverless mode (default):** compact `D2DF1:` SDP codec (gzip via `CompressionStream`/`DecompressionStream` with 64 KiB zip-bomb limit + base64url) for manual Offer/Answer exchange over any chat app.
  - **Room-code mode (WebSocket):** real `SignalingClient` supporting invite links (`?room=XXXX&sig=...`), strict URL validation (`ws://`/`wss://`), and room code validation (`^[A-Z0-9]{4,12}$`).
- **`scripts/signaling-server.mjs`**: optional zero-dependency RFC 6455 WebSocket signaling server using built-in Node.js modules (`node:http`, `node:crypto`), enforcing client frame masking, payload size limits (64 KB), room limits (1,000), peer limits (32/room), and rate limiting (120 messages / 10 s).
- **`web/src/engine/asyncify.ts` & `runtime.ts`**:
  - Background Web Worker host ticker (~36 Hz / 28 ms) so a browser-hosted game server keeps ticking even when the tab is backgrounded (`requestAnimationFrame` throttling).
  - Immediate `wakeIfSleeping()` wakeup whenever an inbound UDP packet enters `NetRouter`, minimizing `enet_socket_wait` latency.
- **`web/src/net/lobbyUi.ts` & `web/src/main.ts`**: **P2P Network** drawer tab with signaling mode selector, server launcher (WAD/map/mode DM/TDM/CTF/COOP), manual SDP or room-code/invite-link workflow, live peer list (virtual IP, ICE/DataChannel state, TX/RX counters), and STUN/ICE settings.

---

## 2. Verification Results

| Check | Command / Scenario | Result |
| :--- | :--- | :--- |
| Build `Doom2DF.wasm` with real `libenet 1.3.18` + Asyncify | `make -f Makefile.wasm wasm-web` | **PASS** — `5.1M` raw → `5.7M` Asyncify (`wasm-validate` PASS on both stages) |
| WASM import audit | `wasm-dis` (Import section) | **PASS** — strictly `wasi_snapshot_preview1.*` and `d2df_web.*` (including 8 `net_*` and `sys_poll_cmd`) |
| **End-to-end P2P test of two real `Doom2DF.wasm` instances** | Node.js: Host (`10.200.0.1:25666`, `MAP01`, DM) ↔ Client (`10.200.0.2`, `WasmP2PPlayer`) | **PASS** — `ENet Version: 1.3.18` on both sides, ENet handshake, proto 188 authentication, `g_Net_Wait_MapInfo` (Asyncify), both players spawned, **286 real UDP datagrams exchanged** (170 Host→Client / 33.3 KB, 116 Client→Host / 2.5 KB), clean `disconnect` |
| **End-to-end WebSocket signaling test** | Node.js: `scripts/signaling-server.mjs` + 2 real `WebSocket` clients | **PASS** — room creation, client join, SDP Offer/Answer relay, `peer-left`, invalid room code rejection |
| Web frontend & TypeScript build | `npm --prefix web run build` (`tsc --noEmit && vite build`) | **PASS** — 0 errors, production bundle built in 2.59 s |
| Dependency audit | `npm --prefix web audit` | **PASS** — 0 vulnerabilities |
| Native Linux `x86_64` regression check | `make -f Makefile.wasm native-headless` (FPC 3.2.2) | **PASS** — 185,105 lines compiled without errors |
| Stage 0 headless WASM + Asyncify regression check | `make -f Makefile.wasm wasm-headless-asyncify` | **PASS** — `wasm-validate` PASS |

### Log Excerpt from Two Live `Doom2DF.wasm` Instances

```text
[HOST]   CON: ENet Version: 1.3.18
[CLIENT] CON: ENet Version: 1.3.18
[HOST]   CON: Starting net game (server)...
[HOST]   CON: NET: Starting server on the port 25666...
[CLIENT] CON: > p1_name WasmP2PPlayer
[CLIENT] CON: > connect 10.200.0.1 25666
[CLIENT] CON: NET: Connected!
[HOST]   CON: NET: Somebody is trying to connect from 10.200.0.2:49152.
[HOST]   CON: WasmP2PPlayer joined the game.
[HOST]   CON: NET: Client WasmP2PPlayer [0] connected. Assigned player #9495.
[HOST]   CON: *** client #0 (cid #9495) authenticated...
[CLIENT] CON: g_Net_Wait_MapInfo: got message 14 from server (dataLength=71)
[CLIENT] CON: NET: Connection successful.
[HOST]   CON: *** client #0 (cid #9495) first spawn
[CLIENT] CON: NET: Player WasmP2PPlayer [9495] added.
Datagrams exchanged: Host->Client=170 (33342 B), Client->Host=116 (2514 B)
[CLIENT] CON: > disconnect
[HOST]   CON: WasmP2PPlayer left the game.
[HOST]   CON: NET: Client WasmP2PPlayer [0] disconnected.
```

---

## 3. Security Controls Verified

- Strict validation of all external signaling inputs: room codes (`^[A-Z0-9]{4,12}$`), signaling URLs (`ws://`/`wss://`), ICE servers (`stun:`/`stuns:`/`turn:`/`turns:`), and SDP envelope/format (`D2DF1:`, `v=0`, 64 KiB decompressed size cap).
- All dynamic strings rendered in the lobby UI are escaped via `escapeHtml()`; `?room=` and `?sig=` query parameters are validated before use.
- DoS protections: bounded RX queues in `NetRouter` (512 packets), WASM linear-memory bounds checks in `net_socket_send`/`receive`, and frame size (64 KB), room count, and rate limits in `scripts/signaling-server.mjs`.
- In `src/game/web/system.inc`, queued JS console commands run at most once per tick with re-entrancy protection and only after networking is ready (`g_Net_IsNetworkAvailable()`).

---

## 4. Stage 2 Added & Modified Files

- **Engine & build:**
  - `src/web/enet_web.c` (new)
  - `src/game/web/system.inc` (added `sys_poll_cmd`)
  - `Makefile.wasm` (`enet-src` target and `libenet 1.3.18` compilation into `wasm-web`)
- **Web networking & UI:**
  - `web/src/net/router.ts` (new)
  - `web/src/net/signaling.ts` (new)
  - `web/src/net/webrtc.ts` (new)
  - `web/src/net/lobbyUi.ts` (new)
  - `web/src/engine/asyncify.ts` (Web Worker host keep-alive + `wakeIfSleeping`)
  - `web/src/engine/runtime.ts` (`NetRouter`, `P2PNetworkManager`, `sys_poll_cmd` integration)
  - `web/src/main.ts` (P2P Network tab and `?room=` invite auto-open)
- **Optional signaling server & docs:**
  - `scripts/signaling-server.mjs` (new)
  - `docs/stage2-verification-report.md` (new)
