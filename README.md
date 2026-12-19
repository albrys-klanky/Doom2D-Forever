# Doom 2D Forever Web

Веб-порт игры **Doom 2D Forever** (форк с веткой по умолчанию `web-master`, основанной на стабильном апстрим-коммите), работающий прямо в браузере через **WebAssembly + WebGL2 + Web Audio API** с поддержкой PWA/офлайн-режима, P2P-мультиплеера (WebRTC) и кроссплея с классическими нативными серверами через прокси-мост `d2df-bridge`.

Исходный проект Doom 2D Forever распространяется под лицензией **GPLv3** (см. `COPYING`, оригинальное описание сохранено в `README`). Ветки `master`, `d2df-editor.git` и `renders_updated` сохранены из upstream без изменений.

## Основные возможности

- **Полная совместимость движка (proto 188)**: компиляция ядра Pascal в `Doom2DF.wasm` (WASI + Asyncify) с загрузкой оригинальных ресурсов `DF-Assets`.
- **Графика и звук в браузере**: драйвер `WebGL2`, `Web Audio API` (включая трекерную музыку MOD/XM/S3M/IT через `@audio/decode-mod`) и ввод с поддержкой клавиатуры, мыши, сенсорного управления и геймпадов.
- **Русский язык и CP1251**: корректная работа кириллических консольных команд, ников, названий карт, чата и файлов конфигурации.
- **Три режима игры**:
  - **Одиночная игра и боты** — полностью локально, с сохранением настроек и сейвов в IndexedDB.
  - **Браузерный P2P-мультиплеер** — WebRTC DataChannel (ручной обмен SDP или комнаты по коду через `scripts/signaling-server.mjs`).
  - **Кроссплей с нативными серверами** — через Rust-мост `bridge/` (`d2df-bridge`, WebSocket / HTTP/3 WebTransport ↔ ENet UDP), включая обратные туннели.
- **PWA и офлайн-режим**: установка на рабочий стол и кэширование ресурсов через Service Worker.

## Структура репозитория

- `src/` — исходный код Doom 2D Forever (Pascal/C) и веб-адаптеры (`src/web/`).
- `web/` — веб-интерфейс и рантайм на TypeScript + Vite + Tailwind CSS + Vitest.
- `bridge/` — серверный прокси-мост `d2df-bridge` на Rust (Tokio, WebSocket, WebTransport).
- `scripts/signaling-server.mjs` — опциональный сервер сигналинга для P2P-комнат.
- `scripts/package-release.sh` — сборка детерминированного релизного архива (`web/` + `d2df-bridge`).
- `deploy/` — `Caddyfile`, hardened systemd-юнит `d2df-bridge.service` и инструкция `README-DEPLOY.md`.
- `tests/equivalence/` — комплексные тесты эквивалентности нативной и веб-версии.
- `docs/` — отчёты верификации, руководство по тестам и разворачиванию.

## Релизный пакет и разворачивание

При публикации тега `v*` workflow [`.github/workflows/wasm-release.yml`](.github/workflows/wasm-release.yml) выполняет полный цикл сборки, проверки эквивалентности и формирует релизный архив:

`doom2d-forever-web-<version>-linux-x86_64.tar.gz`

Внутри архива:
- `web/` — готовая продакшн-сборка статических ресурсов (без тестовых хуков `__d2dfTest`);
- `bridge/d2df-bridge` — бинарник прокси-моста для Linux x86_64;
- `deploy/` — `Caddyfile`, `d2df-bridge.service`, `docker-compose.yml`;
- `scripts/signaling-server.mjs` — сигналинг-сервер;
- `README-DEPLOY.md` — подробная инструкция по запуску;
- `COPYING` — лицензия GPLv3.

К каждому релизу прикладываются `SHA256SUMS` и SLSA build provenance attestation (`actions/attest-build-provenance`).

Локальная упаковка архива:

```bash
bash scripts/package-release.sh v0.1.0 linux-x86_64 dist-release
```

## Локальная разработка и тестирование

### Веб-интерфейс и модульные тесты
```bash
npm --prefix web ci
npm --prefix web test
npm --prefix web run typecheck:tests
NODE_ENV=production npm --prefix web run build
```

### Прокси-мост (Rust)
```bash
cargo test --features webtransport --locked --manifest-path bridge/Cargo.toml
cargo build --release --features webtransport --locked --manifest-path bridge/Cargo.toml
```

### Наборы тестов эквивалентности (Native vs WASM)
Подробнее см. [`docs/EQUIVALENCE_TEST_SUITE.md`](docs/EQUIVALENCE_TEST_SUITE.md):
- **Core / ABI & upstream**: `make -f Makefile.wasm test-upstream test-core`
- **Одиночная игра (SP1–SP5)**: `make -f Makefile.wasm test-singleplayer`
- **Мультиплеер и кроссплей (M1–M5)**: `make -f Makefile.wasm test-multiplayer`
- **Сравнение скриншотов (V1–V8, Native OpenGL vs WebGL2)**: `make -f Makefile.wasm test-visual`

## Безопасность

См. [`SECURITY.md`](SECURITY.md). В репозитории включены:
- CodeQL (`javascript-typescript`, `actions`),
- Dependabot (`github-actions`, `npm`, `cargo`),
- Secret Scanning и Push Protection,
- закрепление всех GitHub Actions по полному SHA коммита (`sha_pinning_required: true`),
- защита основной ветки `web-master` (правила PR, обязательные проверки CI и разрешение тредов ревью).

## Лицензия

GNU General Public License v3.0 — см. файл [`COPYING`](COPYING).
