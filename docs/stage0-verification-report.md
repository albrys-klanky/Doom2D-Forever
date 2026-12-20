# Stage 0 Verification Report: Porting Doom 2D Forever to WebAssembly (`wasm32-wasip1`)

## 1. Stage 0 Definition of Done (DoD) Status

- **WASM toolchain reproducibility:** `scripts/setup-wasm-toolchain.sh` and `Dockerfile.wasm` pin and assemble `FPC 3.3.1` (`ppcrosswasm32` targeting `wasm32-wasip1`), `wasi-sdk`, and `Binaryen` (`wasm-opt`).
- **Headless WASM compilation:** `Doom2DF.wasm` compiles cleanly from the existing Free Pascal engine codebase with zero destructive changes to upstream CP1251 `.pas`/`.dpr` files.
- **Asyncify integration:** `wasm-opt --asyncify` transforms the blocking main loop into a browser-compatible cooperative yield loop (`d2df_web.sys_yield`).
- **Native regression check:** Standard native Linux x86_64 headless build (`make -f Makefile.wasm native-headless`) continues to compile and run cleanly.

## 2. Architecture & Toolchain Findings

### 2.1. Codebase & Driver Architecture
Doom 2D Forever already isolates platform subsystems behind driver includes (`e_sys_*`, `e_graphics_*`, `e_sound_*`, `e_input_*`), enabling a clean `USE_WEB` driver set under `src/web/` without rewriting core game logic.

### 2.2. FPC -> WebAssembly & C Interop
- `ppcrosswasm32` produces `wasm32-wasip1` object modules linked via `wasm-ld` together with `wasi-sdk` C objects (`wasm_compat.c`, `enet_web.c`, `libenet 1.3.18`).
- `src/web/wasm_libc.pas` provides safe C-compatible heap symbols (`wasm_malloc`, `wasm_calloc`, `wasm_realloc`, `wasm_free`) with `PtrUInt` overflow guards and `ReturnNilIfGrowHeapFails := True`.

### 2.3. Architectural Risks Addressed
- **Blocking loop in browser main thread:** solved with Binaryen Asyncify unwind/rewind buffers (`d2df_asyncify_buf_ptr`, `d2df_asyncify_buf_size`).
- **Upstream CP1251 encoding preservation:** only minimal targeted `CPUWASM32` guards are added in binary-safe mode so Windows-1251 Cyrillic literals remain byte-identical to upstream.

## 3. Summary of Stage 0 Changes

- Added `Makefile.wasm`, `Dockerfile.wasm`, and `scripts/setup-wasm-toolchain.sh`.
- Added `src/web/wasm_libc.pas` and `src/web/wasm_compat.c`.
- Verified headless WASM compilation, Asyncify pass, and Wasmtime smoke execution alongside native x86_64 regression.

## 4. Verification Results

- **PoC & Headless WASM build:** PASS (`Doom2DF_asyncify.wasm` links cleanly with WASI + `d2df_web` imports).
- **Wasmtime smoke run:** PASS (clean startup, engine initialization, and graceful exit).
- **Native Linux x86_64 build:** PASS (`make -f Makefile.wasm native-headless`).
