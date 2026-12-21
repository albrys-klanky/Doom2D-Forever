# Web-Doom2D-Forever

WebAssembly port of **Doom 2D Forever** (default branch `web-master`, based on the stable upstream release commit), running directly in the browser via **WebAssembly (WASI + Asyncify) + WebGL2 + Web Audio API**, with offline PWA support, WebRTC P2P multiplayer, and crossplay with native servers via the `d2df-bridge` proxy.

The upstream Doom 2D Forever project is licensed under **GPLv3** (see [`COPYING`](COPYING); the original upstream README is preserved in [`README`](README)). Upstream branches (`master`, `d2df-editor.git`, `renders_updated`) are kept untouched.

## Key Features

- **Full engine & protocol parity (proto 188)**: Pascal game engine compiled to `Doom2DF.wasm` with official `DF-Assets` loading and Windows-1251 text support.
- **Browser rendering, audio & input**: `WebGL2` renderer, `Web Audio API` (including MOD/XM/S3M/IT tracker playback via `@audio/decode-mod`), keyboard, mouse, touch controls, and Gamepad API support.
- **Three gameplay modes**:
  - **Singleplayer & bots** — runs completely locally with IndexedDB persistence for configs and saves.
  - **Browser P2P multiplayer** — WebRTC DataChannel (manual SDP exchange or room codes via `scripts/signaling-server.mjs`).
  - **Native server crossplay** — via the Rust `d2df-bridge` proxy (`bridge/`, WebSocket / HTTP/3 WebTransport <-> ENet UDP), including reverse tunnels for native clients joining a browser host.
- **Offline PWA**: installable web app with Service Worker caching.

## Repository Layout

- `src/` — Doom 2D Forever engine sources (Pascal/C) and web platform adapters (`src/web/`).
- `web/` — TypeScript + Vite + Tailwind CSS + Vitest web frontend and WASI/WebGL2/WebAudio/Network runtime.
- `bridge/` — Rust proxy server `d2df-bridge` (Tokio, WebSocket, HTTP/3 WebTransport).
- `scripts/signaling-server.mjs` — optional zero-dependency WebRTC room-code signaling server.
- `scripts/package-release.sh` — deterministic release archive packager (`web/` + `d2df-bridge`).
- `deploy/` — `Caddyfile`, hardened systemd unit `d2df-bridge.service`, and deployment guide `README-DEPLOY.md`.
- `tests/equivalence/` — Native vs WASM equivalence test suites (core/ABI, singleplayer, multiplayer/crossplay, visual screenshots).
- `docs/` — verification reports, equivalence test matrix, and deployment documentation.

## Release Packaging & Deployment

Pushing a `v*` tag triggers [`.github/workflows/wasm-release.yml`](.github/workflows/wasm-release.yml), which runs the full build and equivalence test suites and publishes a deterministic release archive:

`web-doom2d-forever-<version>-linux-x86_64.tar.gz`

Archive contents:
- `web/` — production static PWA assets (`index.html`, JS/CSS, Service Worker, `Doom2DF.wasm`, `DF-Assets`, built without `__d2dfTest`);
- `bridge/d2df-bridge` — compiled Linux x86_64 proxy binary;
- `deploy/` — `Caddyfile`, `d2df-bridge.service`, `docker-compose.yml`;
- `scripts/signaling-server.mjs` — optional signaling server;
- `README-DEPLOY.md` — deployment instructions;
- `COPYING` — GPLv3 license.

Each release includes `SHA256SUMS` and a SLSA build provenance attestation (`actions/attest-build-provenance`), verifiable with:

```bash
gh attestation verify web-doom2d-forever-<version>-linux-x86_64.tar.gz -R albrys-klanky/Web-Doom2D-Forever
```

Local packaging:

```bash
bash scripts/package-release.sh v0.1.0 linux-x86_64 dist-release
```

## Local Development & Testing

### Web Frontend & Unit Tests
```bash
npm --prefix web ci
npm --prefix web test
npm --prefix web run typecheck:tests
NODE_ENV=production npm --prefix web run build
```

### Rust Bridge
```bash
cargo test --features webtransport --locked --manifest-path bridge/Cargo.toml
cargo build --release --features webtransport --locked --manifest-path bridge/Cargo.toml
```

### Equivalence Test Suites (Native vs WASM)
See [`docs/EQUIVALENCE_TEST_SUITE.md`](docs/EQUIVALENCE_TEST_SUITE.md) for details:
- **Upstream & Core Pascal / ENet ABI**: `make -f Makefile.wasm test-upstream test-core`
- **Singleplayer (SP1–SP5)**: `make -f Makefile.wasm test-singleplayer`
- **Multiplayer & Crossplay (M1–M5)**: `make -f Makefile.wasm test-multiplayer`
- **Screenshot Visual Comparison (V1–V8, Native OpenGL vs WebGL2)**: `make -f Makefile.wasm test-visual`

## Security

See [`SECURITY.md`](SECURITY.md). Repository hardening includes:
- CodeQL analysis (`javascript-typescript`, `actions`),
- Dependabot updates (`github-actions`, `npm`, `cargo`) targeting `web-master`,
- Secret Scanning and Push Protection,
- Full 40-character SHA pinning for all GitHub Actions (`sha_pinning_required: true`),
- Branch ruleset protection on `web-master` requiring pull requests, review thread resolution, and passing CI/CodeQL status checks.

## License

GNU General Public License v3.0 — see [`COPYING`](COPYING).
