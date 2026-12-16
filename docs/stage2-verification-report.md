# Отчёт о верификации Этапа 2: Браузерный P2P-мультиплеер (WebRTC DataChannel + реальный libenet 1.3.18)

**Дата:** 2026-12-15  
**Цель этапа:** Заменить сетевую заглушку в `wasm-web` на настоящий компилируемый `libenet 1.3.18` с виртуальным UDP-бэкендом `enet_web.c`, реализовать браузерный транспорт `NetRouter` + WebRTC DataChannel (unordered/unreliable) + zero-backend сигналинг и добавить вкладку «Сеть P2P» в веб-оболочку.

---

## 1. Архитектурные изменения

### 1.1. Реальный `libenet 1.3.18` внутри `Doom2DF.wasm`
- **`Makefile.wasm`**: добавлен таргет `enet-src`, клонирующий официальный `lsalzman/enet` (`v1.3.18`) в `build/enet-src` (не коммитится в репозиторий). В `wasm-web` компилируются все 7 платформенно-независимых модулей ENet (`callbacks.c`, `compress.c`, `host.c`, `list.c`, `packet.c`, `peer.c`, `protocol.c`) вместе с новым `src/web/enet_web.c` через `wasi-sdk` (`clang --target=wasm32-wasip1 -O2`). Заглушка `src/web/enet_stub.c` оставлена только для headless-дымового теста Этапа 0 (`wasm-headless`).
- **`src/web/enet_web.c`**: полный платформенный бэкенд ENet 1.3.18 (замена `unix.c`), реализующий виртуальные UDP-сокеты поверх импортов `d2df_web.net_*` (`net_socket_create/bind/get_address/destroy/send/receive/poll`, `net_resolve_host`), scatter-gather сборку `ENetBuffer`, строгий парсер/форматтер IPv4 в сетевом порядке байт и **Asyncify-совместимый `enet_socket_wait`** через существующий единственный asyncify-импорт `d2df_web.sys_yield`. Благодаря этому блокирующие ожидания движка (`g_Net_Connect`, `g_Game_StartClient`, `g_Net_Wait_MapInfo`, загрузка WAD с сервера) работают асинхронно без изменения игровой логики `g_net.pas`.
- **`src/game/web/system.inc`**: добавлен импорт `d2df_web.sys_poll_cmd` (выполняет не более 1 консольной команды за тик через `g_Console_Process`, защищён от рекурсии и от раннего запуска до инициализации ENet `g_Net_IsNetworkAvailable()`).

### 1.2. Браузерный стек сети и сигналинга (`/web/src/net/`, `/scripts/`)
- **`web/src/net/router.ts` (`NetRouter`)**:
  - Виртуальная IPv4-маршрутизация: `10.200.0.1` (хост), `10.200.0.2..254` (WebRTC-пиры), `127.0.0.1` (loopback), а также зарезервированный хук для подсетей `10.201.0.0/16` и `10.202.0.0/16` (Этап 3 — Bridge к нативным серверам).
  - Таблица виртуальных UDP-сокетов с автовыделением эфемерных портов (`49152–65534`), ограниченными очередями RX (макс. 512 датаграмм/сокет) и 4-байтным заголовком портов `[srcPort, dstPort]` поверх DataChannel для одновременной работы игрового сокета (`25666`) и ping-сокета (`57133`).
- **`web/src/net/webrtc.ts` (`P2PNetworkManager`)**:
  - Топология «звезда» (Browser Host ↔ до 253 клиентов) поверх реального `RTCPeerConnection` и **неупорядоченного ненадёжного `RTCDataChannel`** (`{ ordered: false, maxRetransmits: 0 }`, `binaryType = 'arraybuffer'`), исключающего двойную надёжность и head-of-line blocking поверх ENet.
  - Настраиваемые STUN/ICE-серверы с проверкой схем (`stun:`/`stuns:`/`turn:`/`turns:`).
- **`web/src/net/signaling.ts`**:
  - **Режим без сервера (по умолчанию):** компактный SDP-кодек `D2DF1:` (gzip через `CompressionStream`/`DecompressionStream` + base64url) для ручного обмена Offer/Answer через любой мессенджер.
  - **Режим по коду комнаты (WebSocket):** реальный `SignalingClient` с поддержкой пригласительных ссылок (`?room=XXXX&sig=...`), строгой проверкой URL (`ws://`/`wss://`) и кодов комнат (`^[A-Z0-9]{4,12}$`).
- **`scripts/signaling-server.mjs`**: опциональный zero-dependency RFC 6455 WebSocket-сервер сигналинга на встроенных модулях Node.js (`node:http`, `node:crypto`), с проверкой маскировки клиентских фреймов, лимитами размера (64 КБ), комнат (1000), пиров (32/комнату) и rate-limit (120 сообщений / 10 с).
- **`web/src/engine/asyncify.ts` и `runtime.ts`**:
  - Фоновый Web Worker тикер (~36 Гц / 28 мс) для режима хоста, чтобы симуляция сервера не замораживалась при сворачивании вкладки браузера (`requestAnimationFrame` throttling).
  - Мгновенное пробуждение `wakeIfSleeping()` при приходе входящего UDP-пакета в `NetRouter` для минимальной задержки в `enet_socket_wait`.
- **`web/src/net/lobbyUi.ts` и `web/src/main.ts`**: вкладка **«Сеть P2P»** в боковой панели с выбором режима сигналинга, запуском сервера (выбор WAD/карты/режима DM/TDM/CTF/COOP), ручным обменом SDP или кодом комнаты/ссылкой, списком подключённых пиров (виртуальный IP, ICE/DataChannel, счётчики TX/RX) и настройками STUN/ICE.

---

## 2. Результаты верификации

| Проверка | Команда / Сценарий | Результат |
| :--- | :--- | :--- |
| Сборка `Doom2DF.wasm` с реальным `libenet 1.3.18` + Asyncify | `make -f Makefile.wasm wasm-web` | **PASS** — `5.1M` raw → `5.7M` Asyncify (`wasm-validate` PASS на обоих этапах) |
| Проверка импортов WASM | `wasm-dis` (секция Import) | **PASS** — только `wasi_snapshot_preview1.*` и `d2df_web.*` (включая 8 `net_*` и `sys_poll_cmd`) |
| **Сквозной P2P-тест двух реальных инстансов `Doom2DF.wasm`** | Node.js: Host (`10.200.0.1:25666`, `MAP01`, DM) ↔ Client (`10.200.0.2`, `WasmP2PPlayer`) | **PASS** — `ENet Version: 1.3.18` на обеих сторонах, ENet handshake, авторизация протокола 188, `g_Net_Wait_MapInfo` (Asyncify), спавн обоих игроков, обмен **286 реальными UDP-датаграммами** (170 Host→Client / 33.3 КБ, 116 Client→Host / 2.5 КБ), чистое отключение `disconnect` |
| **Сквозной тест WebSocket-сигналинга** | Node.js: `scripts/signaling-server.mjs` + 2 реальных `WebSocket`-клиента | **PASS** — создание комнаты, вход клиента, ретрансляция SDP Offer/Answer, `peer-left`, отклонение невалидного кода комнаты |
| Сборка веб-приложения и TypeScript | `npm --prefix web run build` (`tsc --noEmit && vite build`) | **PASS** — 0 ошибок, production bundle собран за 2.59 с |
| Аудит зависимостей | `npm --prefix web audit` | **PASS** — 0 уязвимостей |
| Регрессионная проверка нативной сборки Linux x86_64 | `make -f Makefile.wasm native-headless` (FPC 3.2.2) | **PASS** — 185 105 строк скомпилированы без ошибок |
| Регрессионная проверка Stage 0 headless WASM + Asyncify | `make -f Makefile.wasm wasm-headless-asyncify` | **PASS** — `wasm-validate` PASS |

### Выдержка из лога двух реальных инстансов `Doom2DF.wasm`
```text
[HOST]   CON: ENet Version: 1.3.18
[CLIENT] CON: ENet Version: 1.3.18
[HOST]   CON: Starting net game (server)...
[HOST]   CON: NET: Starting server on the port 25666...
[CLIENT] CON: > p1_name WasmP2PPlayer
[CLIENT] CON: > connect 10.200.0.1 25666
[CLIENT] CON: NET: Connected!
[HOST]   CON: NET: Somebody is trying to connect from 10.200.0.2:49152.
[HOST]   CON: WasmP2PPlayer joined the game.
[HOST]   CON: NET: Client WasmP2PPlayer [0] connected. Assigned player #9495.
[HOST]   CON: *** client #0 (cid #9495) authenticated...
[CLIENT] CON: g_Net_Wait_MapInfo: got message 14 from server (dataLength=71)
[CLIENT] CON: NET: Connection successful.
[HOST]   CON: *** client #0 (cid #9495) first spawn
[CLIENT] CON: NET: Player WasmP2PPlayer [9495] added.
Datagrams exchanged: Host->Client=170 (33342 B), Client->Host=116 (2514 B)
[CLIENT] CON: > disconnect
[HOST]   CON: WasmP2PPlayer left the game.
[HOST]   CON: NET: Client WasmP2PPlayer [0] disconnected.
```

---

## 3. Проверенные меры безопасности
- Строгая валидация всех внешних данных сигналинга: коды комнат (`^[A-Z0-9]{4,12}$`), URL сигналинга (`ws://`/`wss://`), ICE-серверы (`stun:`/`stuns:`/`turn:`/`turns:`), префикс/структура SDP (`D2DF1:`, `v=0`).
- Все динамические строки в UI лобби экранируются через `escapeHtml()`; параметры адресной строки `?room=` и `?sig=` проходят валидацию перед использованием.
- Ограничения против DoS: ограничение очередей RX в `NetRouter` (512 пакетов), проверка границ WASM-памяти в `net_socket_send/receive`, лимиты размера фреймов (64 КБ), комнат и rate-limit в `scripts/signaling-server.mjs`.
- В `src/game/web/system.inc` консольные команды из JS выполняются не более 1 за тик, с защитой от рекурсии и только после готовности сети (`g_Net_IsNetworkAvailable()`).

---

## 4. Изменённые и добавленные файлы Этапа 2
- **Движок и сборка:**
  - `src/web/enet_web.c` (новый)
  - `src/game/web/system.inc` (добавлен `sys_poll_cmd`)
  - `Makefile.wasm` (таргет `enet-src` и компиляция `libenet 1.3.18` в `wasm-web`)
- **Веб-сеть и интерфейс:**
  - `web/src/net/router.ts` (новый)
  - `web/src/net/signaling.ts` (новый)
  - `web/src/net/webrtc.ts` (новый)
  - `web/src/net/lobbyUi.ts` (новый)
  - `web/src/engine/asyncify.ts` (Web Worker keep-alive хоста + `wakeIfSleeping`)
  - `web/src/engine/runtime.ts` (интеграция `NetRouter`, `P2PNetworkManager`, `sys_poll_cmd`)
  - `web/src/main.ts` (вкладка «Сеть P2P» и авто-открытие по `?room=`)
- **Опциональный сервер сигналинга и документация:**
  - `scripts/signaling-server.mjs` (новый)
  - `docs/stage2-verification-report.md` (новый)
