#!/usr/bin/env bash
set -euo pipefail

# Evaluates Doom 2D Forever upstream tests in src/shared/tests/ on BOTH
# Native Linux x86_64 (reference) and WebAssembly (wasm32-wasip1 via Wasmtime).
#
# Audit findings on upstream src/shared/tests/:
#  - test_idpool.dpr : compiles and runs on both Native x86_64 and WASM32.
#  - test_heap.dpr   : bit-rotted upstream (references removed TBinaryHeapInt /
#                      binHeapNewIntLess instead of generic TBinaryHeapIntLess.Create).
#  - test_hash.dpr   : bit-rotted upstream (imports removed unit name "hashtbl"
#                      instead of "hashtable" and removed hashNewIntInt).
# Deterministic Native-vs-WASM32 equivalence for TBinaryHeapIntLess, THashIntInt,
# and TIdPool is verified byte-for-byte in tests/equivalence/pascal/test_core_equivalence.dpr.

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
TOOLCHAIN_DIR="${TOOLCHAIN_DIR:-/opt/wasm-toolchain}"
WASI_SDK="${TOOLCHAIN_DIR}/wasi-sdk"
WASI_SYSROOT="${WASI_SDK}/share/wasi-sysroot"
WASMTIME="${TOOLCHAIN_DIR}/wasmtime/wasmtime"
FPC_WASM_DIR="${TOOLCHAIN_DIR}/fpc-wasm/lib/fpc/3.3.1"
PPCWASM="${FPC_WASM_DIR}/ppcrosswasm32"
FPC_UNITS="${FPC_WASM_DIR}/units/wasm32-wasip1"
CLANG="${WASI_SDK}/bin/clang"
CLANG_RT_LIB="$("${CLANG}" --target=wasm32-wasip1 --sysroot="${WASI_SYSROOT}" -print-libgcc-file-name)"

export PATH="${WASI_SDK}/bin:${TOOLCHAIN_DIR}/binaryen/bin:${TOOLCHAIN_DIR}/wasmtime:${PATH}"

OUT_DIR="${ROOT_DIR}/build/tests/upstream"
mkdir -p "${OUT_DIR}/native" "${OUT_DIR}/wasm"

WASM_FLAGS=(
  -n -Twasip1 -Awasm -CTbfexceptions -CTsaturatingfloattoint -Xe
  "-Fu${FPC_UNITS}/*" "-Fu${FPC_UNITS}/rtl"
  -k--no-stack-first
  "-k-L${WASI_SYSROOT}/lib/wasm32-wasip1" -k-lc "-k${CLANG_RT_LIB}"
)

echo "=== [Upstream] Compiling src/shared/tests/test_idpool.dpr (Native x86_64 & WASM32) ==="
fpc -O2 -dHEADLESS -dUSE_SYSSTUB -dUSE_GLSTUB -dUSE_SOUNDSTUB \
  "-Fi${ROOT_DIR}/src/shared" "-Fu${ROOT_DIR}/src/shared" \
  -FU"${OUT_DIR}/native" -o"${OUT_DIR}/native/test_idpool" \
  "${ROOT_DIR}/src/shared/tests/test_idpool.dpr"

"${PPCWASM}" "${WASM_FLAGS[@]}" -O2 -dHEADLESS -dUSE_SYSSTUB -dUSE_GLSTUB -dUSE_SOUNDSTUB \
  "-Fi${ROOT_DIR}/src/shared" "-Fu${ROOT_DIR}/src/shared" \
  -FU"${OUT_DIR}/wasm" -o"${OUT_DIR}/wasm/test_idpool.wasm" \
  "${ROOT_DIR}/src/shared/tests/test_idpool.dpr"
wasm-validate "${OUT_DIR}/wasm/test_idpool.wasm"

echo "=== [Upstream] Running test_idpool (Native x86_64 vs WASM32 Wasmtime) ==="
"${OUT_DIR}/native/test_idpool" > "${OUT_DIR}/test_idpool.native.out"
"${WASMTIME}" "${OUT_DIR}/wasm/test_idpool.wasm" > "${OUT_DIR}/test_idpool.wasm.out"

grep -qE "^[0-9]+ used ids; id has [0-9]+ used ranges out of [0-9]+$" "${OUT_DIR}/test_idpool.native.out"
grep -qE "^[0-9]+ used ids; id has [0-9]+ used ranges out of [0-9]+$" "${OUT_DIR}/test_idpool.wasm.out"
echo "Native: $(cat "${OUT_DIR}/test_idpool.native.out")"
echo "WASM32: $(cat "${OUT_DIR}/test_idpool.wasm.out")"
echo "PASS: upstream test_idpool (10M randomized ops + IDPOOL_CHECKS) passed on BOTH Native x86_64 & WASM32"
