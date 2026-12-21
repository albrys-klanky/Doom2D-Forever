# Stage 1 Verification Report — Singleplayer Browser Port of Doom 2D Forever (WASM)

**Date:** 2026-12-15  
**Target:** `wasm32-wasip1` (`-dUSE_WEB -dUSE_WEBGL -dUSE_WEBAUDIO -dWASM`) + Vite/TypeScript web shell  
**Status:** ✅ **Passed (all builds, WASM validation, asset packaging, end-to-end gameplay runs, and regression checks succeeded)**

---

## 1. Implemented Architecture

### 1.1. Free Pascal Engine Drivers (Zero Gameplay Logic Rewrites)

- **Build flags (`src/shared/a_modes.inc`):** added mutually exclusive `-dUSE_WEB`, `-dUSE_WEBGL`, `-dUSE_WEBAUDIO` options with guards for `HEADLESS` and `DISABLE_SOUND`.
- **System, input & Asyncify (`-dUSE_WEB`):**
  - `src/engine/e_input_web.inc` + `src/engine/e_input.pas` — USB HID / SDL2 scancode table (`e_MaxKbdKeys = 512`), fully compatible with existing `dfconfig.cfg` bindings.
  - `src/game/web/system.inc`, `src/game/web/touch.inc` + `src/game/g_system.pas`, `src/game/g_touch.pas` — keyboard input (including repeat and Unicode → CP1251 for Cyrillic text entry), gamepads, resize, focus/blur (with `ResetTimer()` on focus regain), and `sys_Repaint` / `sys_YieldTimeSlice` / `sys_Delay` via a single `d2df_web.sys_yield` import.
- **WebGL2 renderer (`-dUSE_WEBGL`):**
  - `src/nogl/noWEBGL.inc` + `src/nogl/noGLuses.inc`, `src/nogl/noGL.pas` — `PROJECTION`/`MODELVIEW` matrix stacks, 256 KB binary command buffer (20 opcodes `CMD_VIEWPORT..CMD_TEX_PARAM`), immediate-mode `glBegin`/`glEnd` batcher (`GL_QUADS` → triangles, `GL_LINES`, `GL_POINTS`), textures/FBO/RBO/`glReadPixels`, and local state-query cache avoiding JS roundtrips.
- **Sound & music (`-dUSE_WEBAUDIO`):**
  - `src/engine/e_sound_web.inc` + `src/engine/e_sound.pas` — full `TBasicSound` driver with channel management, `nRefs` (for `gMaxSimSounds`), and volume/pan/pause/position control via `d2df_web.snd_*`.
- **WASM infrastructure (`src/web/wasm_compat.c`, `src/web/metadce-web.json`, `Makefile.wasm`):**
  - Static 16-byte-aligned 64 KB Asyncify buffer (`d2df_asyncify_buf_ptr`, `d2df_asyncify_buf_size`), available immediately after WASM instantiation.
  - Targeted Asyncify instrumentation: `--pass-arg=asyncify-imports@d2df_web.sys_yield` — Binaryen instruments only call paths reaching `sys_yield` (adding only +0.5 MB instead of 3–4× code bloat).

### 1.2. Upstream FPC 3.3.1 WASI RTL Bug Found & Fixed

During the first end-to-end run of `Doom2DF.wasm`, we discovered that in upstream FPC 3.3.1 (`rtl/wasi/sysutils.pp`), `SYSUTILS_$$_MAYBEUPDATELASTOSERROR$LONGINT$$LONGINT` stores the error code in `LastOSError` but **always returns `0` instead of `err`**. Consequently, `FileGetAttr`, `FileExists`, `FileOpen`, `DeleteFile`, etc. treated `WASI_ERRNO_NOENT` (44) as success.

- **Fix:** added a 6-line wrapper `__wrap_SYSUTILS_$$_MAYBEUPDATELASTOSERROR$LONGINT$$LONGINT` in `src/web/wasm_compat.c`, wired via `wasm-ld` (`-k--wrap=...`) in `Makefile.wasm`. It invokes the original function (updating `LastOSError`) and returns the original `err`, fixing all 12 affected RTL functions globally without patching the compiler or game code.

### 1.3. Official Open Assets Pipeline (`scripts/fetch-df-assets.py`)

- Clones the official `https://github.com/Doom2D/DF-Assets` repository (`--depth 1`).
- Recursively builds **60 nested sub-WADs** bottom-up (animated textures and sprites, mirroring DF-Assets `make.cmd`).
- Packages 5 official `.pk3` archives (preserving exact extensionless entry names compatible with `sfsZipFS.pas` and `wadreader.pas`) plus bot name lists, and generates `manifest.json` with SHA-256 hashes:
  - `data/game.pk3` — 589 entries (8,889.0 KB)
  - `data/models/doomer.pk3` — 38 entries (238.0 KB)
  - `wads/standart.pk3` — 619 entries (4,958.5 KB)
  - `wads/shrshade.pk3` — 141 entries (32.1 KB)
  - `maps/megawads/doom2d.pk3` — 31 entries (470.9 KB)
  - `data/botlist.txt` (2,125 B), `data/botnames.txt` (1,608 B)
  - **Total:** 7 files, **14.25 MB**.

### 1.4. Vite + TypeScript Web Shell (`web/`)

- `web/src/wasi/vfs.ts` + `web/src/wasi/idb.ts` — full `wasi_snapshot_preview1` implementation (all 20 required syscalls), case-insensitive in-memory POSIX VFS, and automatic IndexedDB persistence for `/dfconfig.cfg`, `/data/saves/*`, `/logs/*`, and custom WADs.
- `web/src/engine/asyncify.ts` — Binaryen Asyncify state machine (`requestAnimationFrame` when `ms < 0`, `setTimeout` when `ms >= 0`, clean stop/restart).
- `web/src/engine/webgl2.ts` — WebGL2 renderer (GLSL ES 3.00, alpha test via `discard`, texture normalization to `RGBA8` for FBO compatibility, 20-byte zero-copy vertex stride, `glReadPixels`, stencil/scissor, FBO state restoration, and full state reset on `quit()`).
- `web/src/engine/webaudio.ts` — Web Audio API driver (WAV/OGG/MP3 via `decodeAudioData`, lazy-loaded `@audio/decode-mod` / `libopenmpt` WASM for `.xm`/`.mod`/`.s3m`/`.it` tracker music, `StereoPannerNode`, `GainNode`, user-gesture `AudioContext` unlock, and stale-decode race guards).
- `web/src/engine/input.ts` — `KeyboardEvent.code` → SDL2 scancode mapping, Unicode text input (including Cyrillic), Gamepad API polling, ResizeObserver, Fullscreen.
- `web/src/assets/dfAssets.ts` + `web/src/main.ts` — auto-fetch and IndexedDB caching of DF-Assets, local uploader for `.wad`/`.dfz`/`.pk3`/`.zip` (into `/maps`, `/maps/megawads`, `/data/models`, `/wads`, `/data`), JSON save export/import, language selector (`EN`/`RU`), pixel scale (`Auto`/`1x`/`2x`), volume control, and engine log viewer.

---

## 2. Verification Results

| Check | Command / Method | Result | Key Metrics |
| --- | --- | --- | --- |
| Web WASM + Asyncify build | `make -f Makefile.wasm wasm-web` | ✅ PASS | `Doom2DF_raw.wasm`: **5.1 MB**, `Doom2DF.wasm` (Asyncify `-O2`): **5.6 MB**, `wasm-validate`: OK |
| WASM import/export audit | `wasm-objdump -j Import / Export` | ✅ PASS | 62 imports strictly from `wasi_snapshot_preview1` (20) and `d2df_web` (42), 0 extraneous; 9 exports |
| DF-Assets packaging | `python3 scripts/fetch-df-assets.py` | ✅ PASS | 60 sub-WADs + 7 files in `manifest.json` (14.25 MB) |
| End-to-end menu boot (Node + WASI + Asyncify) | 16 frames + `WEB_EV_QUIT` | ✅ PASS | `yields=16`, `glExecs=2414`, `drawTris=14168`, `textures=1199`, `sounds=285`, `/dfconfig.cfg` created, `exit code=0` |
| End-to-end `MAP01` gameplay (`doom2d.pk3`) | `-map /maps/megawads/doom2d.pk3:\MAP01`, 46 frames + key inputs | ✅ PASS | `yields=46`, `drawTris=27870`, `textures=1224` (incl. animated & sky `RSKY1`), `sounds=286`, `music=6` (incl. CP1251 `Standart.wad:D2DMUS\PROSTOTA`), `Shutdown with no errors.` |
| Vite + TypeScript frontend build | `npm --prefix web run build` (`tsc --noEmit && vite build`) | ✅ PASS | 0 TS/Vite errors; tracker decoder split into a dedicated lazy chunk |
| Native Linux `x86_64` regression | `make -f Makefile.wasm native-headless` (FPC 3.2.2) | ✅ PASS | 185,105 lines compiled in 8.6 s, 0 errors |
| Stage 0 Headless WASM regression | `make -f Makefile.wasm wasm-headless-asyncify` | ✅ PASS | `wasm-validate`: OK |

---

## 3. Local Build & Run Commands

```bash
# Full build (WASM + open DF-Assets + production web/dist)
make -f Makefile.wasm web-build

# Run dev server after building wasm-web and assets
make -f Makefile.wasm wasm-web assets
npm --prefix web install
npm --prefix web run dev
```

---

## 4. Stage 1 File Inventory (Clean Git Tree)

- **Build & infrastructure:** `Makefile.wasm`, `scripts/fetch-df-assets.py`, `src/web/metadce-web.json`, `src/web/wasm_compat.c`, `docs/stage1-verification-report.md`
- **Engine drivers:** `src/shared/a_modes.inc`, `src/engine/e_input.pas`, `src/engine/e_input_web.inc`, `src/engine/e_sound.pas`, `src/engine/e_sound_web.inc`, `src/game/g_system.pas`, `src/game/g_touch.pas`, `src/game/web/system.inc`, `src/game/web/touch.inc`, `src/nogl/noGL.pas`, `src/nogl/noGLuses.inc`, `src/nogl/noWEBGL.inc`
- **Web shell:** `web/.gitignore`, `web/index.html`, `web/package.json`, `web/package-lock.json`, `web/tsconfig.json`, `web/vite.config.ts`, `web/src/**`

Generated build artifacts (`build/`, `src/lib/enet/ENet-Pascal/`, `web/node_modules/`, `web/dist/`, `web/public/doom2df.wasm`, `web/public/assets/`) are cleaned and ignored via `web/.gitignore`.
