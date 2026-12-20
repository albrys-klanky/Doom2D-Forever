#!/usr/bin/env bash
set -euo pipefail

# Reproducible Stage 0+ WebAssembly toolchain installer for Doom 2D Forever
# Installs/builds:
#   - Bootstrap native FPC (Debian apt, non-interactive, minimal; skippable with SKIP_APT=1)
#   - wasi-sdk (clang, wasm-ld, llvm-ar, wasi-libc sysroot for wasm32-wasip1)
#   - Binaryen (wasm-opt, wasm-metadce)
#   - Wasmtime (CLI runtime for smoke testing)
#   - FPC 3.3.1 (pinned commit) cross-compiler & RTL/packages for wasm32-wasip1

TOOLCHAIN_DIR="${TOOLCHAIN_DIR:-/opt/wasm-toolchain}"
WASI_SDK_VER="${WASI_SDK_VER:-35.0}"
WASI_SDK_TAG="${WASI_SDK_TAG:-wasi-sdk-35}"
BINARYEN_VER="${BINARYEN_VER:-version_134.a}"
WASMTIME_VER="${WASMTIME_VER:-v48.0.11}"
FPC_COMMIT="${FPC_COMMIT:-3490b47d3b030bc9cb9d18c4573a77f6d0a6e637}"
FPC_CROSSOPT="${FPC_CROSSOPT:--CTbfexceptions -CTsaturatingfloattoint}"
SKIP_APT="${SKIP_APT:-0}"
JOBS="${JOBS:-$(nproc 2>/dev/null || echo 4)}"

HOST_ARCH="$(uname -m)"
case "$HOST_ARCH" in
  x86_64)
    WASI_ARCH="x86_64-linux"
    BINARYEN_ARCH="x86_64-linux"
    WASMTIME_ARCH="x86_64-linux"
    BOOTSTRAP_PPC="ppcx64"
    ;;
  aarch64|arm64)
    WASI_ARCH="arm64-linux"
    BINARYEN_ARCH="aarch64-linux"
    WASMTIME_ARCH="aarch64-linux"
    BOOTSTRAP_PPC="ppca64"
    ;;
  *)
    echo "ERROR: Unsupported host architecture: $HOST_ARCH (expected x86_64 or aarch64)" >&2
    exit 1
    ;;
esac

download_and_verify() {
  local url="$1"
  local out="$2"
  local expected_sha256="${3:-}"
  curl -fsSL "$url" -o "$out"
  if [ -n "$expected_sha256" ]; then
    echo "${expected_sha256}  ${out}" | sha256sum -c -
  fi
}

echo "=== [1/5] Installing minimal host dependencies (Debian/Ubuntu) ==="
if [ "$SKIP_APT" != "1" ] && command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    fp-compiler fp-units-rtl fp-units-base fp-units-fcl fp-utils \
    gcc libc6-dev libenet-dev wabt xz-utils bzip2 ca-certificates curl git make python3
  rm -rf /var/lib/apt/lists/*
fi

mkdir -p "$TOOLCHAIN_DIR"
TMP_DL="$(mktemp -d)"
trap 'rm -rf "$TMP_DL"' EXIT

echo "=== [2/5] Installing wasi-sdk ${WASI_SDK_VER} (${WASI_ARCH}) ==="
if [ ! -x "$TOOLCHAIN_DIR/wasi-sdk/bin/wasm-ld" ]; then
  rm -rf "$TOOLCHAIN_DIR/wasi-sdk" "$TOOLCHAIN_DIR/wasi-sdk-${WASI_SDK_VER}-${WASI_ARCH}"
  download_and_verify \
    "https://github.com/WebAssembly/wasi-sdk/releases/download/${WASI_SDK_TAG}/wasi-sdk-${WASI_SDK_VER}-${WASI_ARCH}.tar.gz" \
    "$TMP_DL/wasi-sdk.tar.gz" \
    "${WASI_SDK_SHA256:-}"
  tar -xzf "$TMP_DL/wasi-sdk.tar.gz" -C "$TOOLCHAIN_DIR"
  mv "$TOOLCHAIN_DIR/wasi-sdk-${WASI_SDK_VER}-${WASI_ARCH}" "$TOOLCHAIN_DIR/wasi-sdk"
fi

echo "=== [3/5] Installing Binaryen ${BINARYEN_VER} and Wasmtime ${WASMTIME_VER} ==="
if [ ! -x "$TOOLCHAIN_DIR/binaryen/bin/wasm-opt" ]; then
  rm -rf "$TOOLCHAIN_DIR/binaryen" "$TOOLCHAIN_DIR/binaryen-${BINARYEN_VER}"
  download_and_verify \
    "https://github.com/WebAssembly/binaryen/releases/download/${BINARYEN_VER}/binaryen-${BINARYEN_VER}-${BINARYEN_ARCH}.tar.gz" \
    "$TMP_DL/binaryen.tar.gz" \
    "${BINARYEN_SHA256:-}"
  tar -xzf "$TMP_DL/binaryen.tar.gz" -C "$TOOLCHAIN_DIR"
  mv "$TOOLCHAIN_DIR/binaryen-${BINARYEN_VER}" "$TOOLCHAIN_DIR/binaryen"
fi

if [ ! -x "$TOOLCHAIN_DIR/wasmtime/wasmtime" ]; then
  rm -rf "$TOOLCHAIN_DIR/wasmtime" "$TOOLCHAIN_DIR/wasmtime-${WASMTIME_VER}-${WASMTIME_ARCH}"
  download_and_verify \
    "https://github.com/bytecodealliance/wasmtime/releases/download/${WASMTIME_VER}/wasmtime-${WASMTIME_VER}-${WASMTIME_ARCH}.tar.xz" \
    "$TMP_DL/wasmtime.tar.xz" \
    "${WASMTIME_SHA256:-}"
  tar -xJf "$TMP_DL/wasmtime.tar.xz" -C "$TOOLCHAIN_DIR"
  mv "$TOOLCHAIN_DIR/wasmtime-${WASMTIME_VER}-${WASMTIME_ARCH}" "$TOOLCHAIN_DIR/wasmtime"
fi

echo "=== [4/5] Building FPC 3.3.1 (${FPC_COMMIT}) wasm32-wasip1 cross-compiler & RTL ==="
export PATH="$TOOLCHAIN_DIR/wasi-sdk/bin:$TOOLCHAIN_DIR/binaryen/bin:$TOOLCHAIN_DIR/wasmtime:$PATH"
BOOTSTRAP_PP="$(command -v "$BOOTSTRAP_PPC" || command -v fpc)"

if [ ! -d "$TOOLCHAIN_DIR/fpc-src/.git" ]; then
  rm -rf "$TOOLCHAIN_DIR/fpc-src"
  mkdir -p "$TOOLCHAIN_DIR/fpc-src"
  git -C "$TOOLCHAIN_DIR/fpc-src" init -q
  git -C "$TOOLCHAIN_DIR/fpc-src" remote add origin https://gitlab.com/freepascal.org/fpc/source.git
  git -C "$TOOLCHAIN_DIR/fpc-src" fetch --depth 1 origin "$FPC_COMMIT"
  git -C "$TOOLCHAIN_DIR/fpc-src" checkout -q FETCH_HEAD
fi

if [ ! -x "$TOOLCHAIN_DIR/fpc-wasm/lib/fpc/3.3.1/ppcrosswasm32" ]; then
  make -C "$TOOLCHAIN_DIR/fpc-src" -j"$JOBS" crossall \
    CPU_TARGET=wasm32 OS_TARGET=wasip1 BINUTILSPREFIX= \
    PP="$BOOTSTRAP_PP" CROSSOPT="$FPC_CROSSOPT"
  make -C "$TOOLCHAIN_DIR/fpc-src" crossinstall \
    CPU_TARGET=wasm32 OS_TARGET=wasip1 BINUTILSPREFIX= \
    PP="$BOOTSTRAP_PP" CROSSOPT="$FPC_CROSSOPT" \
    INSTALL_PREFIX="$TOOLCHAIN_DIR/fpc-wasm"
fi

echo "=== [5/5] Verifying installed toolchain ==="
echo "Bootstrap FPC : $(fpc -iV)"
echo "Cross FPC     : $($TOOLCHAIN_DIR/fpc-wasm/lib/fpc/3.3.1/ppcrosswasm32 -iV) (wasm32-wasip1)"
echo "clang         : $($TOOLCHAIN_DIR/wasi-sdk/bin/clang --version | head -n 1)"
echo "wasm-ld       : $($TOOLCHAIN_DIR/wasi-sdk/bin/wasm-ld --version | head -n 1)"
echo "wasm-opt      : $($TOOLCHAIN_DIR/binaryen/bin/wasm-opt --version)"
echo "wasm-validate : $(wasm-validate --version)"
echo "wasmtime      : $($TOOLCHAIN_DIR/wasmtime/wasmtime --version)"
echo "Toolchain ready in $TOOLCHAIN_DIR"
