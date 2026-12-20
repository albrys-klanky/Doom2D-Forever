# Doom 2D Forever — Equivalence Test Suite (Native Linux vs WebAssembly)

This suite verifies byte-for-byte and behavioral equivalence of the WebAssembly port (`Doom2DF.wasm` + `web/` + `bridge/` + `scripts/signaling-server.mjs`) against the reference native Linux build (`Doom2DF`) across singleplayer, networking protocols, browser drivers, multiplayer crossplay, and visual rendering.

---

## 1. Upstream Test Suite Audit (`src/shared/tests/`)

Empirical check of the original upstream test programs (`tests/equivalence/run-upstream-tests.sh`):

| File | Native Build (FPC 3.2.2) | WASM32 Build (`ppcrosswasm32` 3.3.1) | Notes / Status |
|---|---|---|---|
| `src/shared/tests/test_idpool.dpr` | **PASS** (10M random ops + `IDPOOL_CHECKS`) | **PASS** (10M random ops in Wasmtime) | Only compiling upstream test; passes identically on both architectures. |
| `src/shared/tests/test_heap.dpr` | **FAIL (upstream bit-rot)** | **FAIL (upstream bit-rot)** | References removed `TBinaryHeapInt` / `binHeapNewIntLess` instead of the current generic `TBinaryHeapIntLess.Create()`. |
| `src/shared/tests/test_hash.dpr` | **FAIL (upstream bit-rot)** | **FAIL (upstream bit-rot)** | Imports non-existent unit `hashtbl` (current unit is `hashtable`) and removed `hashNewIntInt` constructor. |

Both bit-rotted upstream tests are superseded by deterministic equivalence tests for `TBinaryHeapIntLess`, `THashIntInt`, and `TIdPool` in `tests/equivalence/pascal/test_core_equivalence.dpr`.

---

## 2. Equivalence Coverage Matrix

### Level 1 — Core Pascal, Binary Formats & C/ENet ABI (PR #6)
* `tests/equivalence/run-upstream-tests.sh` — upstream audit (`src/shared/tests/*`) and `test_idpool` execution on Native x86_64 and WASM32.
* `tests/equivalence/pascal/test_core_equivalence.dpr` + `tests/equivalence/run-core-equivalence.sh` (`diff -u` on 24/24 output lines and `cmp` on binary save files):
  * Deterministic `TBinaryHeapIntLess`, `THashIntInt`, and `TIdPool` collections.
  * Multiplayer wire format `TMsg` (all primitives, Windows-1251 strings, MD5, nested messages, overflow handling).
  * `geom.pas` collision math and `utils.pas` helpers (`utf2win`/`win2utf`, `formatstrf` via `wasm_compat.c` vs libc `snprintf`, `nlerp`, `nclamp`).
  * Cross-architecture save format (`DFSV`/`PLVW`/`_OBJ`): Native -> WASM and WASM -> Native byte-identical `.bin` verification.
  * Official `DF-Assets` parsing (`standart.pk3`, `doom2d.pk3`, `game.pk3`) with identical map lists and MD5 hashes.
  * `wasm_libc.pas` C-heap stress test.
* `tests/equivalence/c/test_enet_abi.c` (15/15 identical lines): Native `-lenet` vs WASM32 `src/web/enet_web.c` + `enet v1.3.18` — matching `sizeof`/`offsetof` ABI, IPv4 helpers, scatter-gather UDP, `enet_socket_wait`/`select`, and full 12-channel ENet Server<->Client handshake + reliable/unreliable transfer.

### Level 2 — Singleplayer (Real `Doom2DF` vs `Doom2DF.wasm`, PR #6)
* `tests/equivalence/lib/wasm-node-host.mjs` — reusable Node.js WASI + Asyncify + virtual UDP + CP1251 `sys_poll_cmd` host for running real `Doom2DF.wasm`.
* `tests/equivalence/singleplayer/run-sp-equivalence.mjs` (**SP1–SP5**):
  * **SP1**: Boot, official `DF-Assets` loading, and protocol version `proto 188` parity.
  * **SP2**: Byte-identical map geometry, physics grid, proxy counts, triggers, sky, and music metrics across `MAP01`, `MAP02`, and `MAP05`.
  * **SP3**: Gameplay commands (`god`, `give all`, `noclip`, `addbot`, `bot_removeall`, `suicide`) and Windows-1251 Cyrillic `echo`/`sv_name`.
  * **SP4**: Config file persistence (`dfserver.cfg` vs `dfconfig.cfg`) with parsed key parity (`sv_name`, `sv_public`, `g_gamemode`, `p1_name`).
  * **SP5**: Live `sys_poll_cmd` UTF-8 -> CP1251 command injection.

### Level 3 — Web Runtime, Drivers & Network Layer (PR #7)
* Vitest suite (`npm --prefix web test`, **20/20 passed**) + dedicated test typecheck (`npm --prefix web run typecheck:tests`):
  * `web/src/wasi/vfs.test.ts`: WASI `args_get` pointer table & strings, file I/O, persistence whitelist, root-escape prevention against real host files, `proc_exit`.
  * `web/src/engine/webgl2.test.ts`: FBO restoration (`gl_fbo_tex2d`/`rbo`/`check_fbo`), RGB->RGBA8 expansion, GL pipeline & JS state mirror reset on `quit()`.
  * `web/src/engine/drivers.test.ts`: `encodeCp1251`, `quoteConsoleArg`, `InputHost` FIFO marshaling & `WEB_EV_BLUR` behavioral test, `WebAudioHost` async decode race guards (both `snd_delete` and reload-same-ID mid-decode).
  * `web/src/net/network.test.ts`: `NetRouter` loopback/P2P/Bridge routing & FD recycling `1..1023`, 10-byte Bridge frame parity with Rust, gzip SDP codec + `SDP_TOO_LARGE` zip-bomb defense, live `scripts/signaling-server.mjs` integration on ephemeral `PORT=0`.

### Level 4 — Rust Bridge & Live Multiplayer / Crossplay (PR #8)
* `bridge/tests/multiplayer_equivalence.rs` (Rust integration tests **B1–B3**): `--auth-token` & SSRF protection (`target_blocked`), WS<->UDP proxy forwarding & filtering, reverse tunnel NAT & anti-spoofing.
* `tests/equivalence/multiplayer/run-mp-equivalence.mjs` (**M1–M5**):
  * **M1 (Reference)**: Native Server <-> Native Client (proto 188 handshake + MAP01).
  * **M2 (Mixed Crossplay, 3 nodes)**: Native Server + Native Client #1 (UDP) + WASM Client #2 (via `d2df-bridge` with `--auth-token`): simultaneous join, bidirectional CP1251 chat, RCON (`clientlist`, `rcon say`, `rcon addbot`), synchronous `MAP01 -> MAP02` switch with identical map metrics, player action streaming, and `rcon kick` replication.
  * **M3 (Hybrid Browser Host)**: WASM Host <-> `d2df-bridge` Reverse Tunnel <-> Native Linux Client.
  * **M4 (Browser P2P, 3 players)**: Live `scripts/signaling-server.mjs` + WASM Host + WASM Client A + WASM Client B (3-way chat, disconnect & reconnect).
  * **M5 (Fault Injection)**: 10% packet loss, 5% duplication, and 10% reordering between Native Server and WASM Client via `d2df-bridge` — verifies strict monotonic delivery of all 8/8 reliable ENet messages with `dropped > 0`, `duplicated > 0`, and `reordered > 0`.

### Level 5 — Screenshot Visual Equivalence (Native OpenGL vs Web WebGL2, PR #9)
* `tests/equivalence/visual/run-visual-equivalence.mjs` + `tests/equivalence/visual/image-compare.mjs` (zero-dependency PNG/XWD codecs with CRC32 & bounds validation, **SSIM**, **PSNR**, **MAE**, pixel match %, and `*-{native,web,diff}.png` artifacts):
  * Reference: Native Linux OpenGL/SDL2 (`make -f Makefile.wasm native-opengl`) in isolated `Xvfb -displayfd` (`800x600x24`) with Mesa `llvmpipe`.
  * Web: Built `web/dist` (`VITE_ENABLE_TEST_HOOK=1`) + `Doom2DF.wasm` in headless Chromium (SwiftShader WebGL2) over CDP at `800x600` (`pixelScale=1x`).
  * Measured scenarios (**V1–V8**):
    * **V1 (`title_en`)** — Title screen & English menu fonts: **SSIM 0.9998**, **PSNR 62.34 dB**, **Match 100.00%**.
    * **V2 (`title_ru`)** — Title screen & CP1251 Cyrillic menu fonts: **SSIM 0.9998**, **PSNR 62.34 dB**, **Match 100.00%**.
    * **V3 (`map01_paused`)** — MAP01 gameplay (sky, tiles, monsters, player sprite, HUD, pause overlay): **SSIM 0.9996**, **PSNR 52.99 dB**, **Match 99.97%**.
    * **V4 (`map02_giveall`)** — MAP02 gameplay + `give all` weapon/ammo HUD: **SSIM 0.9998**, **PSNR 53.18 dB**, **Match 99.97%**.
    * **V5 (`map05_blend`)** — MAP05 geometry & translucent liquid alpha blending: **SSIM 0.9997**, **PSNR 53.01 dB**, **Match 99.97%**.
    * **V6 (`map01_automap`)** — Automap/minimap vector primitives & overlay: **SSIM 0.9996**, **PSNR 53.00 dB**, **Match 99.97%**.
    * **V7 (`console_cyrillic`)** — Open console (alpha backdrop + ASCII & CP1251 Cyrillic): **SSIM 0.9996**, **PSNR 59.08 dB**, **Match 100.00%**.
    * **V8 (`mp_crossplay_map01`)** — Live simultaneous multiplayer crossplay (Native Dedicated Server + Native OpenGL Client + Web WebGL2 Client via `d2df-bridge`).

---

## 3. Running the Suites

```bash
# Run all equivalence levels
make -f Makefile.wasm test-equivalence

# Individual targets
make -f Makefile.wasm test-upstream
make -f Makefile.wasm test-core
make -f Makefile.wasm test-web
make -f Makefile.wasm test-bridge
make -f Makefile.wasm test-singleplayer
make -f Makefile.wasm test-multiplayer
make -f Makefile.wasm test-visual
```
