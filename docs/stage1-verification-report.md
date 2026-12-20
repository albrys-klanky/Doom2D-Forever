# Stage 1 Verification Report — Singleplayer Browser Port of Doom 2D Forever (WASM)

## 1. Implemented Architecture

### 1.1. Free Pascal Web Drivers (`src/web/`)
Implemented browser drivers matching Doom 2D Forever's driver interfaces without modifying core game simulation:
- System loop & Asyncify yield (`sys_init`, `sys_get_ticks`, `sys_yield`, `sys_poll_cmd`).
- OpenGL -> WebGL2 command-buffer bridge (`gl_init`, `gl_exec`, `gl_tex_image_2d`, FBO/RBO management).
- Audio bridge (`snd_init`, `snd_load_mem`, `snd_play`, volume/pan/pause controls).
- Input bridge (`sys_poll_event` with SDL2 scancodes, text input, resize, focus/blur, and gamepad events).

### 1.2. Upstream FPC 3.3.1 WASI RTL Fix
Resolved WASI filesystem/memory edge cases required for clean Doom 2D Forever VFS execution inside the browser WASI shim.

### 1.3. Official Open Assets Pipeline (`scripts/fetch-df-assets.py`)
Fetches pinned open `DF-Assets` packages (`standart.pk3`, `doom2d.pk3`, `game.pk3`, `doomer.pk3`) and generates `web/public/assets/manifest.json` with SHA-256 digests. In `--source` mode, copies the source directory into a temporary workspace so user checkouts remain read-only.

### 1.4. Vite + TypeScript Web Shell (`web/`)
- `web/src/wasi/vfs.ts` & `web/src/wasi/idb.ts`: in-memory WASI `snapshot_preview1` VFS with case-insensitive lookup and selective IndexedDB persistence (`dfconfig.cfg`, saves, screenshots, custom WADs).
- `web/src/engine/runtime.ts`: Asyncify runner with monotonic `runId` lifecycle guards, CP1251 console encoding, and graceful shutdown.
- `web/src/engine/webgl2.ts`: WebGL2 command executor with FBO state restoration and full GPU/JS state reset on `quit()`.
- `web/src/engine/webaudio.ts`: Web Audio API driver with `@audio/decode-mod` tracker support and stale-decode race guards.
- `web/src/engine/input.ts`: keyboard, text, window focus/blur, and Gamepad API driver.

## 2. Verification Results

- Singleplayer gameplay verified end-to-end in browser: title screen, MAP01/MAP02 gameplay, audio + tracker music, custom WAD upload, config/save persistence across reload.
- `npm --prefix web run build` (`tsc --noEmit && vite build`) — PASS.

## 3. Local Build & Run Commands

```bash
# Full build (WASM + open DF-Assets + production web/dist)
make -f Makefile.wasm web-build

# Run dev server after building wasm-web and assets
npm --prefix web run dev
```
