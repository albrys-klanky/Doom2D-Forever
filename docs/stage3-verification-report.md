# Отчёт о верификации Этапа 3: Гибридный мост (Rust Bridge Server ↔ Native ENet UDP) и кроссплей

**Дата:** 2026-12-15  
**Цель этапа:** Реализовать полноценный кроссплей между браузерными WASM-игроками и нативными десктопными серверами/клиентами Doom 2D Forever через выделенный Rust-мост `d2df-bridge` (WebSocket binary + HTTP/3 WebTransport ↔ UDP ENet 1.3.x) в двух режимах: **Client Proxy** (браузер → нативный сервер) и **Hybrid Reverse Tunnel** (нативные клиенты → браузерный хост одновременно с WebRTC P2P-игроками).

---

## 1. Архитектурные изменения

### 1.1. Сервер-мост `d2df-bridge` (`/bridge/`)
Написан на Rust (`tokio 1.43`, `tokio-tungstenite 0.26`, `wtransport 0.6`, `clap 4.5`, `tracing 0.1`) с нулевыми изменениями в Pascal/C-исходниках движка (используется зарезервированная на Этапе 2 подсеть `10.201.0.0/16` в `NetRouter` и настоящий `libenet 1.3.18` внутри `Doom2DF.wasm`):

- **`bridge/src/main.rs` и `bridge/src/config.rs`**:
  - Единый бинарник с поддержкой CLI-флагов и переменных окружения (`--ws-listen`, `--wt-listen`, `--wt-cert`, `--wt-key`, `--auth-token`, `--allow-private`, `--allow-server`, `--min/max-target-port`, `--tunnel-port-start/end`, `--tunnel-bind-ip`, `--max-sessions`, `--max-tunnel-clients`, `--max-pps`, `--max-bps`, `--idle-timeout-secs`).
  - Глобальный семафор числа одновременных сессий (`--max-sessions`), корректное завершение по `Ctrl+C` и сравнение токена авторизации за постоянное время.
- **`bridge/src/protocol.rs`**:
  - Текстовый JSON-протокол управления (`open_proxy`, `open_tunnel`, `ping`, `close` ↔ `proxy_opened`, `tunnel_opened`, `tunnel_peer`, `pong`, `error`).
  - Компактный 10-байтный бинарный UDP-фрейм `[ver=1][type=0x01][peer_ip: 4B][src_port: be16][dst_port: be16][payload <= 4096 B]`.
- **`bridge/src/session.rs`**:
  - **Режим Client Proxy**: привязывает эфемерный UDP-сокет и подключает его к проверенному целевому серверу; сопоставляет его с виртуальным IP `10.201.0.1` на стороне браузера.
  - **Режим Hybrid Reverse Tunnel**: выделяет свободный публичный UDP-порт из пула (`25700–25799` по умолчанию), поддерживает таблицу NAT для входящих нативных клиентов (`10.201.0.2..254`), отправляет браузеру уведомления `tunnel_peer`, вытесняет неактивных пиров через 60 с и автоматически освобождает UDP-порт при закрытии сессии.
- **`bridge/src/webtransport.rs`**:
  - Поддержка HTTP/3 WebTransport (`wtransport 0.6`, включена по умолчанию через feature `webtransport`): загрузка PEM-сертификата/ключа или автоматическая генерация самоподписанного сертификата для разработки с выводом 64-символьного SHA-256 отпечатка (`cert_sha256_hex`).
  - Управляющие JSON-сообщения передаются по одному двунаправленному QUIC-потоку, а 10-байтные игровые UDP-фреймы — через ненадёжные HTTP/3-датаграммы без head-of-line blocking.
- **`bridge/src/ssrf.rs` и `bridge/src/enet_filter.rs`**:
  - Строгая проверка целевых хостов и IP (блокировка loopback, RFC1918, CGNAT `100.64.0.0/10`, link-local / облачных метаданных `169.254.0.0/16`, multicast/broadcast, IPv6 ULA/link-local и IPv4-mapped приватных адресов по умолчанию; обход возможен только явным флагом `--allow-private` для LAN-тестов).
  - Однократный DNS-резолв с подключением непосредственно к проверенному `SocketAddr`, ограничение портов (`1024–65535`) и опциональный белый список серверов (`--allow-server host:port`).
  - Строгий фильтр пакетов ENet 1.3.x: проверяет заголовок ENet, отклоняет неиспользуемый Doom 2D Forever флаг сжатия (`0x4000`), проверяет биты флагов команд, диапазон команд (`1..=12`), минимальный размер каждой команды и валидность `channelID`/`peerID`; пакеты пинга Doom 2D Forever (`'D','F'`) разрешены только на `NET_PING_PORT = 57133`.
  - Токен-бакет ограничитель скорости на каждую сессию (`max_pps` + `max_bps`).
- **`bridge/Dockerfile`, `bridge/.gitignore`, `Makefile.wasm`**:
  - Multi-stage Docker-образ (`rust:1.85-slim` → `debian:bookworm-slim`) с открытыми портами `8788/tcp`, `8789/udp`, `25700-25799/udp` и новый таргет `make -f Makefile.wasm bridge`.

### 1.2. Браузерная интеграция (`/web/src/`)
- **`web/src/net/bridge.ts` (`BridgeClient`)**:
  - Поддерживает как WebSocket binary (`ws://`/`wss://`), так и HTTP/3 WebTransport (`https://`, включая опциональный SHA-256 отпечаток сертификата для самоподписанных стендов).
  - Полностью совместимый 10-байтный кодек датаграмм, строгая проверка URL моста и формата `host:port`, одновременная работа с `P2PNetworkManager` на общем `NetRouter` (`10.200.0.0/16` для WebRTC, `10.201.0.0/16` для Bridge).
- **`web/src/engine/runtime.ts`**:
  - Подключён `BridgeClient` (`getBridge()`, `connectToBridgeServer()`, `onBridgeStateChange`, `onBridgeError`).
  - Фоновый Web Worker keep-alive хоста активен, пока запущен либо P2P-хост, либо обратный туннель Bridge; при выходе из сетевой игры корректно закрываются оба транспорта.
- **`web/src/net/lobbyUi.ts` и `web/src/main.ts`**:
  - Вкладка переименована в **«Сеть»** с тремя режимами: `P2P (SDP)`, `P2P (WS)` и **`Нативный мост`**.
  - В режиме «Нативный мост» доступны: подключение к нативному серверу (Client Proxy с карточкой активного соединения и счётчиками TX/RX) и запуск **гибридного хоста** с обратным туннелем (готовая команда `connect <host> <port>` для десктопных игроков и список подключённых нативных клиентов `10.201.0.2+`).
  - Токен авторизации и SHA-256 отпечаток сертификата хранятся только в оперативной памяти вкладки и не записываются в `localStorage`.

---

## 2. Результаты верификации

| Проверка | Команда / Сценарий | Результат |
| :--- | :--- | :--- |
| Модульные тесты Rust-моста | `cargo test --manifest-path bridge/Cargo.toml` | **PASS** — **11/11** тестов пройдено, **0 предупреждений** (протокол, ENet-фильтр, SSRF IPv4/IPv6, rate limiter, constant-time auth) |
| Release-сборка Rust-моста (WS + HTTP/3 WebTransport) | `cargo build --release --manifest-path bridge/Cargo.toml` | **PASS** — оптимизированный бинарник `d2df-bridge` размером **5.4 МБ** |
| Сборка фронтенда и проверка типов TypeScript | `npm --prefix web run build` (`tsc --noEmit && vite build`) | **PASS** — 0 ошибок, production bundle собран за **2.65 с** (`index.js` 42.53 КБ gzip, `index.css` 4.58 КБ gzip) |
| Аудит зависимостей фронтенда | `npm --prefix web audit` | **PASS** — **0 уязвимостей** |
| **Live E2E Тест 1: Безопасность + HTTP/3 WebTransport** | Реальный `d2df-bridge` в prod-режиме (`--auth-token`, `--wt-listen`) + тестовый клиент | **PASS** — поднят QUIC-слушатель WebTransport с SHA-256 отпечатком; отклонены запросы без/с неверным токеном (`unauthorized`), заблокированы `127.0.0.1`, `169.254.169.254`, `10.0.0.1`, `192.168.1.1`, порт `53` и неразрешённый сервер (`target_blocked`); ENet-фильтр отбросил **3/3** неигровых пакета (DNS, SSDP `M-SEARCH`, произвольный текст) и пропустил **1/1** валидный ENet CONNECT |
| **Live E2E Тест 2: Client Proxy кроссплей** | Реальный клиент `Doom2DF` → 10-байтный WS-протокол → реальный `d2df-bridge` (ENet-фильтр ВКЛ) → реальный нативный `Doom2DF` Dedicated Server (`127.0.0.1:25666`, `MAP01`, `libenet 1.3.17`) | **PASS** — туннель `10.201.0.1 -> 127.0.0.1:25666`, сервер зафиксировал `Player366 joined the game.`, клиент — `NET: Connected!`, передано **TX=67 пакетов (1428 Б)** и **RX=98 пакетов (16074 Б)** реального ENet-трафика |
| **Live E2E Тест 3: Hybrid Reverse Tunnel кроссплей** | Реальный нативный клиент `Doom2DF` → публичный UDP-порт `:25700` `d2df-bridge` → 10-байтный WS-протокол хоста → реальный хост `Doom2DF` (`MAP01`) | **PASS** — выделен туннель `T000001` на UDP `:25700`, входящему нативному клиенту назначен виртуальный IP `10.201.0.2` (`tunnel_peer`), хост зафиксировал `Player1292 joined the game.`, клиент — `NET: Connected!`, передано **Native→Host=67 пакетов (1525 Б)** и **Host→Native=98 пакетов (26165 Б)**; при закрытии туннеля порт `:25700` освобождён и повторно выделен без ошибок |

### Выдержка из логов сквозной E2E-верификации
```text
[TEST 1] Security & HTTP/3 WebTransport:
  WT listener bound on 127.0.0.1:18789 (cert_sha256_hex=36e5f564925aaff1...1a0efa)
  Auth rejection (missing/wrong token): PASS (unauthorized)
  Private/Loopback/Metadata/Port53/Allowlist checks: PASS (target_blocked)
  ENet 1.3.x filter: 3/3 non-ENet payloads dropped, 1/1 ENet CONNECT forwarded

[TEST 2] Client Proxy (Browser Protocol -> Rust Bridge -> Native Doom2DF Server):
  Client Proxy opened: 10.201.0.1 -> 127.0.0.1:25666
  [SERVER] CON: Player366 joined the game.
  [CLIENT] CON: NET: Connected!
  Traffic tunneled: TX=67 pkts (1428 B), RX=98 pkts (16074 B)

[TEST 3] Hybrid Reverse Tunnel (Native Desktop Client -> Rust Bridge UDP :25700 -> Browser Host):
  Reverse Tunnel opened: T000001 listening on UDP :25700
  Assigned virtual IP 10.201.0.2 to incoming native client (remote UDP :20257)
  [HOST]   CON: Player1292 joined the game.
  [NATIVE] CON: NET: Connected!
  Traffic tunneled: Native->Host=67 pkts (1525 B), Host->Native=98 pkts (26165 B)
  Port release & immediate reuse (:25700): PASS
```

---

## 3. Защита сетевого моста и браузерного клиента
- **Защита от перенаправления во внутренние сети:** мост по умолчанию разрешает подключение только к публичным IP-адресам на непривилегированных портах (`1024–65535`), блокирует локальные, частные и облачные служебные адреса, а также поддерживает белый список конкретных серверов (`--allow-server`).
- **Проверка игрового протокола и лимиты трафика:** все исходящие UDP-пакеты проходят проверку формата заголовков ENet 1.3.x (и пинга Doom 2D Forever на порту `57133`), поэтому мост нельзя использовать для отправки посторонних UDP-протоколов; действуют лимиты на число сессий, пакетов и байт в секунду.
- **Безопасность браузерного интерфейса:** секретный токен и отпечаток сертификата не сохраняются в `localStorage`, все адреса и порты проверяются перед подключением, а отображаемые данные игроков и ошибок безопасно экранируются.

---

## 4. Запуск и эксплуатация `d2df-bridge`

### Локальная сборка и запуск
```bash
# Сборка release-бинарника (WS + HTTP/3 WebTransport)
make -f Makefile.wasm bridge

# Запуск в продакшене (с токеном и публичным хостом для обратных туннелей)
./bridge/target/release/d2df-bridge \
  --ws-listen 0.0.0.0:8788 \
  --wt-listen 0.0.0.0:8789 \
  --wt-cert /etc/ssl/bridge/fullchain.pem \
  --wt-key /etc/ssl/bridge/privkey.pem \
  --public-host bridge.example.com \
  --auth-token "your-secret-token" \
  --tunnel-port-start 25700 \
  --tunnel-port-end 25799

# Запуск для локального LAN-теста (разрешает 127.0.0.1 и частные сети)
./bridge/target/release/d2df-bridge --allow-private --public-host 127.0.0.1
```

### Запуск через Docker
```bash
docker build -t d2df-bridge ./bridge
docker run --rm -p 8788:8788/tcp -p 8789:8789/udp -p 25700-25799:25700-25799/udp \
  -e D2DF_BRIDGE_PUBLIC_HOST=bridge.example.com \
  -e D2DF_BRIDGE_AUTH_TOKEN="your-secret-token" \
  d2df-bridge
```

---

## 5. Изменённые и добавленные файлы Этапа 3
- **Rust-мост (`/bridge/`):**
  - `bridge/Cargo.toml` (новый)
  - `bridge/.gitignore` (новый)
  - `bridge/Dockerfile` (новый)
  - `bridge/src/main.rs` (новый)
  - `bridge/src/config.rs` (новый)
  - `bridge/src/protocol.rs` (новый)
  - `bridge/src/ssrf.rs` (новый)
  - `bridge/src/enet_filter.rs` (новый)
  - `bridge/src/session.rs` (новый)
  - `bridge/src/webtransport.rs` (новый)
- **Браузерная оболочка и сборка:**
  - `web/src/net/bridge.ts` (новый)
  - `web/src/engine/runtime.ts` (интеграция `BridgeClient` и keep-alive обратного туннеля)
  - `web/src/net/lobbyUi.ts` (режим «Нативный мост», Client Proxy и гибридный хост)
  - `web/src/main.ts` (обновление сетевой панели и подписок на состояние моста)
  - `Makefile.wasm` (добавлен таргет `bridge`)
- **Документация:**
  - `docs/stage3-verification-report.md` (новый)
