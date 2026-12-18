#!/usr/bin/env bash
set -euo pipefail

# Compiles and runs:
#  1) tests/equivalence/pascal/test_core_equivalence.dpr on Native x86_64 vs WASM32
#     including official DF-Assets inspection and cross-architecture binary save exchange.
#  2) tests/equivalence/c/test_enet_abi.c on Native Linux (-lenet) vs WASM32 (enet_web.c + enet v1.3.18)
#     asserting byte-for-byte identical ABI, socket semantics, and ENet 1.3.18 handshake flow.

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
TOOLCHAIN_DIR="${TOOLCHAIN_DIR:-/opt/wasm-toolchain}"
WASI_SDK="${TOOLCHAIN_DIR}/wasi-sdk"
WASI_SYSROOT="${WASI_SDK}/share/wasi-sysroot"
WASMTIME="${TOOLCHAIN_DIR}/wasmtime/wasmtime"
FPC_WASM_DIR="${TOOLCHAIN_DIR}/fpc-wasm/lib/fpc/3.3.1"
PPCWASM="${FPC_WASM_DIR}/ppcrosswasm32"
FPC_UNITS="${FPC_WASM_DIR}/units/wasm32-wasip1"
CLANG="${WASI_SDK}/bin/clang"
LLVM_AR="${WASI_SDK}/bin/llvm-ar"
CLANG_RT_LIB="$("${CLANG}" --target=wasm32-wasip1 --sysroot="${WASI_SYSROOT}" -print-libgcc-file-name)"

export PATH="${WASI_SDK}/bin:${TOOLCHAIN_DIR}/binaryen/bin:${TOOLCHAIN_DIR}/wasmtime:${PATH}"

OUT_DIR="${ROOT_DIR}/build/tests/core"
ASSETS_DIR="${ASSETS_DIR:-${ROOT_DIR}/web/public/assets}"
ENET_SRC_DIR="${ROOT_DIR}/build/enet-src"
mkdir -p "${OUT_DIR}/native" "${OUT_DIR}/wasm" "${OUT_DIR}/enet-wasm" "${OUT_DIR}/bins"

echo "=== [Core 1/2] Pascal Core + TMsg + Geom + SFS/WAD + Cross-Arch Binary Save (Native vs WASM32) ==="

# Compile wasm_compat.c for WASM32 formatstrf/snprintf
"${CLANG}" --target=wasm32-wasip1 --sysroot="${WASI_SYSROOT}" -O2 \
  -c "${ROOT_DIR}/src/web/wasm_compat.c" -o "${OUT_DIR}/wasm/wasm_compat.o"
"${LLVM_AR}" rcs "${OUT_DIR}/wasm/libwasm_compat.a" "${OUT_DIR}/wasm/wasm_compat.o"

COMMON_UNITS=(
  "-Fu${ROOT_DIR}/src/engine"
  "-Fu${ROOT_DIR}/src/shared"
  "-Fu${ROOT_DIR}/src/sfs"
  "-Fu${ROOT_DIR}/src/lib/vampimg/ZLib"
  "-Fi${ROOT_DIR}/src/shared"
  "-Fi${ROOT_DIR}/src/engine"
  "-Fi${ROOT_DIR}/src/lib/vampimg/ZLib"
)

fpc -O2 -dHEADLESS -dUSE_SYSSTUB -dUSE_GLSTUB -dUSE_SOUNDSTUB "${COMMON_UNITS[@]}" \
  -FU"${OUT_DIR}/native" -o"${OUT_DIR}/native/test_core_equivalence" \
  "${ROOT_DIR}/tests/equivalence/pascal/test_core_equivalence.dpr"

"${PPCWASM}" -n -Twasip1 -Awasm -CTbfexceptions -CTsaturatingfloattoint -Xe \
  "-Fu${FPC_UNITS}/*" "-Fu${FPC_UNITS}/rtl" \
  -O2 -dHEADLESS -dUSE_SYSSTUB -dUSE_GLSTUB -dUSE_SOUNDSTUB -dWASM \
  "-Fu${ROOT_DIR}/src/web" "${COMMON_UNITS[@]}" \
  -k--no-stack-first \
  "-k-L${OUT_DIR}/wasm" -k-lwasm_compat \
  "-k-L${WASI_SYSROOT}/lib/wasm32-wasip1" -k-lc "-k${CLANG_RT_LIB}" \
  '-k--wrap=SYSUTILS_$$_MAYBEUPDATELASTOSERROR$LONGINT$$LONGINT' \
  -FU"${OUT_DIR}/wasm" -o"${OUT_DIR}/wasm/test_core_equivalence.wasm" \
  "${ROOT_DIR}/tests/equivalence/pascal/test_core_equivalence.dpr"
wasm-validate "${OUT_DIR}/wasm/test_core_equivalence.wasm"

ASSETS_ARGS=()
WASM_ASSETS_ARGS=()
if [ -d "${ASSETS_DIR}/wads" ]; then
  ASSETS_ARGS=("--assets-dir" "${ASSETS_DIR}")
  REL_ASSETS="${ASSETS_DIR#${ROOT_DIR}/}"
  WASM_ASSETS_ARGS=("--assets-dir" "/${REL_ASSETS}")
fi

# Pass 1: Native writes native_save.bin; WASM writes wasm_save.bin and verifies native_save.bin
"${OUT_DIR}/native/test_core_equivalence" \
  "${ASSETS_ARGS[@]}" --write-bin "${OUT_DIR}/bins/native_save.bin" \
  > "${OUT_DIR}/core.native.pass1.out"

"${WASMTIME}" "--dir=${ROOT_DIR}::/" "${OUT_DIR}/wasm/test_core_equivalence.wasm" \
  "${WASM_ASSETS_ARGS[@]}" \
  --write-bin /build/tests/core/bins/wasm_save.bin \
  --verify-bin /build/tests/core/bins/native_save.bin \
  > "${OUT_DIR}/core.wasm.out"

# Pass 2: Native verifies wasm_save.bin so outputs include SAVESAMPLE_CROSS identically!
"${OUT_DIR}/native/test_core_equivalence" \
  "${ASSETS_ARGS[@]}" --verify-bin "${OUT_DIR}/bins/wasm_save.bin" \
  > "${OUT_DIR}/core.native.out"

diff -u "${OUT_DIR}/core.native.out" "${OUT_DIR}/core.wasm.out"
cmp "${OUT_DIR}/bins/native_save.bin" "${OUT_DIR}/bins/wasm_save.bin"
echo "PASS: Pascal core equivalence stdout & cross-arch binary savefiles are byte-for-byte identical ($(wc -l < "${OUT_DIR}/core.native.out") lines)"

echo "=== [Core 2/2] ENet 1.3.18 ABI + Socket + Handshake Equivalence (Native libenet vs WASM enet_web.c) ==="

if [ ! -f "${ENET_SRC_DIR}/protocol.c" ]; then
  make -C "${ROOT_DIR}" -f Makefile.wasm enet-src
fi

gcc -O2 -Wall -Wextra "${ROOT_DIR}/tests/equivalence/c/test_enet_abi.c" -lenet \
  -o "${OUT_DIR}/native/test_enet_abi"

for f in callbacks.c compress.c host.c list.c packet.c peer.c protocol.c; do
  "${CLANG}" --target=wasm32-wasip1 --sysroot="${WASI_SYSROOT}" -O2 \
    -I"${ENET_SRC_DIR}/include" -c "${ENET_SRC_DIR}/${f}" \
    -o "${OUT_DIR}/enet-wasm/${f%.c}.o"
done

# Strip wasm import attributes on mock functions by redefining __attribute__ only when building standalone test
"${CLANG}" --target=wasm32-wasip1 --sysroot="${WASI_SYSROOT}" -O2 \
  -I"${ENET_SRC_DIR}/include" \
  -c "${ROOT_DIR}/src/web/enet_web.c" \
  -o "${OUT_DIR}/enet-wasm/enet_web_raw.o"

# Compile enet_web.c with local C linkage for standalone Wasmtime execution (same source file!)
sed -E 's/__attribute__\(\(import_module\("d2df_web"\), import_name\("[^"]+"\)\)\)//g' \
  "${ROOT_DIR}/src/web/enet_web.c" > "${OUT_DIR}/enet-wasm/enet_web_standalone.c"

"${CLANG}" --target=wasm32-wasip1 --sysroot="${WASI_SYSROOT}" -O2 \
  -I"${ENET_SRC_DIR}/include" \
  "${ROOT_DIR}/tests/equivalence/c/test_enet_abi.c" \
  "${OUT_DIR}/enet-wasm/enet_web_standalone.c" \
  "${OUT_DIR}/enet-wasm/callbacks.o" \
  "${OUT_DIR}/enet-wasm/compress.o" \
  "${OUT_DIR}/enet-wasm/host.o" \
  "${OUT_DIR}/enet-wasm/list.o" \
  "${OUT_DIR}/enet-wasm/packet.o" \
  "${OUT_DIR}/enet-wasm/peer.o" \
  "${OUT_DIR}/enet-wasm/protocol.o" \
  -o "${OUT_DIR}/wasm/test_enet_abi.wasm"
wasm-validate "${OUT_DIR}/wasm/test_enet_abi.wasm"

"${OUT_DIR}/native/test_enet_abi" > "${OUT_DIR}/enet.native.out"
"${WASMTIME}" "${OUT_DIR}/wasm/test_enet_abi.wasm" > "${OUT_DIR}/enet.wasm.out"
diff -u "${OUT_DIR}/enet.native.out" "${OUT_DIR}/enet.wasm.out"
echo "PASS: ENet 1.3.18 ABI, IPv4, scatter-gather & full 12-channel handshake match byte-for-byte ($(wc -l < "${OUT_DIR}/enet.native.out") lines)"
