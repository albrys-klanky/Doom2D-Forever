# Doom 2D Forever — Набор тестов эквивалентности (Native Linux vs WebAssembly)

Набор проверяет побайтовую и поведенческую эквивалентность веб-порта (`Doom2DF.wasm` + `web/` + `bridge/` + `scripts/signaling-server.mjs`) относительно эталонной нативной Linux-сборки (`Doom2DF`) — в одиночной игре, сетевых протоколах, драйверах и мультиплеерном кроссплее.

---

## 1. Аудит штатного набора тестов Doom 2D Forever (`src/shared/tests/`)

Эмпирическая проверка исходных upstream-тестов (скрипт `tests/equivalence/run-upstream-tests.sh`):

| Файл | Нативная сборка (FPC 3.2.2) | WASM32 сборка (`ppcrosswasm32` 3.3.1) | Причина / статус |
|---|---|---|---|
| `src/shared/tests/test_idpool.dpr` | **PASS** (10M случайных операций + `IDPOOL_CHECKS`) | **PASS** (10M случайных операций в Wasmtime) | Единственный компилируемый upstream-тест; проходит идентично на обеих архитектурах. |
| `src/shared/tests/test_heap.dpr` | **FAIL (upstream bit-rot)** | **FAIL (upstream bit-rot)** | Ссылается на удалённые типы `TBinaryHeapInt` / `binHeapNewIntLess` вместо актуального дженерика `TBinaryHeapIntLess.Create()`. |
| `src/shared/tests/test_hash.dpr` | **FAIL (upstream bit-rot)** | **FAIL (upstream bit-rot)** | Импортирует несуществующий модуль `hashtbl` (актуальный — `hashtable`) и удалённый конструктор `hashNewIntInt`. |

Оба устаревших upstream-теста полностью перекрыты детерминированными тестами эквивалентности `TBinaryHeapIntLess`, `THashIntInt` и `TIdPool` в `tests/equivalence/pascal/test_core_equivalence.dpr`.

---

## 2. Матрица покрытия эквивалентности

### Уровень 1 — Ядро Pascal, бинарные форматы и C/ENet ABI (PR #6)
* `tests/equivalence/run-upstream-tests.sh` — аудит `src/shared/tests/*` и прогон `test_idpool` на Native x86_64 и WASM32.
* `tests/equivalence/pascal/test_core_equivalence.dpr` + `tests/equivalence/run-core-equivalence.sh` (сравнение `diff -u` вывода 24/24 строк и `cmp` бинарных сохранений):
  * Детерминированные коллекции: `TBinaryHeapIntLess`, `THashIntInt`, `TIdPool`.
  * Проводной мультиплеерный протокол `TMsg` (все примитивы, CP1251-строки, MD5, вложенные `TMsg`, защита от выхода за границы).
  * Коллизии и геометрия (`geom.pas`: `clipLine`, `lineAABBIntersects`), `utils.pas` (`utf2win`/`win2utf`, `formatstrf` через `wasm_compat.c` vs libc `snprintf`, `nlerp`, `nclamp`, `g_ExtractWadName`).
  * Кросс-архитектурный формат сохранений (`DFSV`/`PLVW`/`_OBJ`): Native пишет → WASM читает, WASM пишет → Native читает, побайтовое совпадение `.bin` (`cmp`).
  * Парсинг официальных DF-Assets (`standart.pk3`, `doom2d.pk3`, `game.pk3`): идентичные списки карт и MD5-хэши ресурсов.
  * Стресс-тест C-кучи `wasm_libc.pas` и проверка границ переполнения.
* `tests/equivalence/c/test_enet_abi.c` (сравнение 15/15 строк):
  * Native Linux `-lenet` vs WASM32 `src/web/enet_web.c` + `enet v1.3.18`: идентичные `sizeof`/`offsetof` структур ENet, IPv4 парсинг/форматирование, scatter-gather UDP, `enet_socket_wait`, `enet_socketset_select` и полный 12-канальный ENet handshake + reliable/unreliable обмен между сервером и клиентом.

### Уровень 2 — Одиночная игра (реальный `Doom2DF` vs `Doom2DF.wasm`, PR #6)
* `tests/equivalence/singleplayer/run-sp-equivalence.mjs` (хост `tests/equivalence/lib/wasm-node-host.mjs` с WASI, Asyncify, виртуальным UDP и CP1251 консолью):
  * **SP1**: запуск на официальных DF-Assets, совпадение сетевого протокола `proto 188`.
  * **SP2**: побайтовое совпадение геометрии, физической сетки (`58x58`), прокси, триггеров, неба и кириллической музыки (`ПРОСТОТА`, `ТИШЬ`) на картах **MAP01 + MAP02 + MAP05** (27/27 строк).
  * **SP3**: читы (`god`, `give all`, `noclip`), боты (`addbot`, `bot_removeall`), `suicide`, консольные команды в CP1251.
  * **SP4**: сохранение конфигурации (`dfserver.cfg` 5876 байт на Native vs `dfconfig.cfg` 5876 байт на WASM).
  * **SP5**: инъекция живых ASCII и кириллических команд через `sys_poll_cmd`.

### Уровень 3 — Веб-рантайм, драйверы и сетевой слой (PR #7)
* `npm --prefix web test` (Vitest, 18 тестов):
  * `web/src/wasi/vfs.test.ts` — виртуальная ФС WASI, пути, права, потоки.
  * `web/src/engine/webgl2.test.ts` — восстановление FBO, конвертация RGB→RGBA8, сброс контекста `quit()`.
  * `web/src/engine/drivers.test.ts` — CP1251, экранирование `quoteConsoleArg`, маршалинг `InputHost`, защита от гонок асинхронного декодирования `WebAudioHost`.
  * `web/src/net/network.test.ts` — `NetRouter` (IPv4, переиспользование FD `1..1023`), 10-байтный бинарный заголовок моста (совпадение с Rust), SDP gzip + защита от 64 KiB zip-bomb, интеграция с реальным `scripts/signaling-server.mjs` (star-топология и закрытие хоста).

### Уровень 4 — Rust Bridge и живой мультиплеер / кроссплей (PR #8)
* `bridge/tests/multiplayer_equivalence.rs` (интеграционные тесты `d2df-bridge`, 16/16 тестов `cargo test`):
  * **B1**: аутентификация `--auth-token` и SSRF-блокировка (`target_blocked`).
  * **B2**: клиентский прокси WS↔UDP, ENet-релей и фильтрация пакетов.
  * **B3**: Reverse Tunnel — защита от подмены виртуальных адресов, многоклиентская NAT-таблица и ping/pong.
* `tests/equivalence/multiplayer/run-mp-equivalence.mjs` (реальные бинарники `Doom2DF`, `Doom2DF.wasm`, `d2df-bridge` и `scripts/signaling-server.mjs`):
  * **M1 (Эталон)**: Native Server ↔ Native Client (proto 188 handshake + загрузка MAP01).
  * **M2 (Смешанный кроссплей 3 игрока)**: Native Server + Native Client #1 (UDP) + WASM Client #2 (через `d2df-bridge` с `--auth-token`):
    * одновременный вход и репликация игроков (`NET: Player WasmP2 [...] added.`);
    * двунаправленный кириллический CP1251-чат (`Привет от WASM к Native!`);
    * RCON-авторизация, `clientlist`, `rcon say`, `rcon addbot` (бот реплицируется на Native и WASM клиенты);
    * синхронная смена карты `MAP01 -> MAP02` на всех 3 узлах и проверка 100% совпадения геометрии/сетки/триггеров/музыки между Native Client #1 и WASM Client #2;
    * потоковая передача игрового ввода (`+p1_moveright`, `+p1_jump`, `suicide`) и репликация кика `rcon kick NativeP1` (`NET: Player NativeP1 [...] removed.`).
  * **M3 (Гибридный браузерный хост)**: WASM Host ↔ `d2df-bridge` Reverse Tunnel (динамический UDP-порт + NAT `10.201.0.2`) ↔ Native Linux Client (вход, MAP01, кириллический чат, `clientlist`, чистое отключение клиента).
  * **M4 (Браузерный P2P на 3 игрока)**: реальный `scripts/signaling-server.mjs` + WASM Host (`10.200.0.1`) + WASM Client A (`10.200.0.2`) + WASM Client B (`10.200.0.3`): сигналинг, 3-сторонний кириллический чат, отключение и повторное подключение Client B.
  * **M5 (Инъекция сетевых сбоев)**: 10% потерь, 5% дублирования, 10% переупорядочивания пакетов между Native Server и WASM Client через `d2df-bridge` — подтверждена строгая монотонная доставка всех 5/5 reliable-сообщений ENet без расхождений и сбоев.

### Уровень 5 — Скриншотная визуальная эквивалентность (Native OpenGL vs Web WebGL2, PR #9)
* `tests/equivalence/visual/run-visual-equivalence.mjs` + `tests/equivalence/visual/image-compare.mjs` (zero-dependency PNG/XWD кодеки, метрики **SSIM**, **PSNR**, **MAE**, **% совпадения пикселей**, генерация diff-изображений `*-{native,web,diff}.png`):
  * Эталон: реальная графическая сборка Native Linux OpenGL/SDL2 (`make -f Makefile.wasm native-opengl`), запущенная в изолированном `Xvfb 800x600x24` с Mesa `llvmpipe`.
  * Веб-версия: реальный собранный бандл `web/dist` + `Doom2DF.wasm`, запущенный в headless Chromium (SwiftShader WebGL2) по CDP при точном разрешении `800x600` (`pixelScale=1x`).
  * Проверенные сценарии и измеренные показатели:
    * **V1 (`title_en`)** — титульный экран и английские шрифты меню: **SSIM 0.9998**, **PSNR 62.34 dB**, **Match 100.00%**.
    * **V2 (`title_ru`)** — титульный экран и русские шрифты CP1251: **SSIM 0.9998**, **PSNR 62.34 dB**, **Match 100.00%**.
    * **V3 (`map01_paused`)** — геймплей MAP01 (небо, тайлы, монстры, спрайт игрока, HUD, оверлей паузы): **SSIM 0.9996**, **PSNR 52.99 dB**, **Match 99.97%**.
    * **V4 (`map02_giveall`)** — геймплей MAP02 + `give all` (второй тайлсет, полная панель оружия/боеприпасов): **SSIM 0.9998**, **PSNR 53.18 dB**, **Match 99.97%**.
    * **V5 (`map05_blend`)** — геймплей MAP05 (сложная геометрия и альфа-блендинг полупрозрачных жидкостей): **SSIM 0.9997**, **PSNR 53.01 dB**, **Match 99.97%**.
    * **V6 (`map01_automap`)** — автокарта/миникарта (векторный рендер примитивов и наложение): **SSIM 0.9996**, **PSNR 53.00 dB**, **Match 99.97%**.
    * **V7 (`console_cyrillic`)** — открытая консоль (альфа-подложка + ASCII и кириллица CP1251): **SSIM 0.9996**, **PSNR 59.08 dB**, **Match 100.00%**.
    * **V8 (`mp_crossplay_map01`)** — живой мультиплеерный кроссплей (Native Dedicated Server + Native OpenGL Client vs Web WebGL2 Client через мост): **SSIM 0.9923**, **PSNR 34.75 dB**, **Match 99.48%**.

---

## 3. Команды запуска

```bash
# Полный прогон всех уровней эквивалентности
make -f Makefile.wasm test-equivalence

# Отдельные наборы
make -f Makefile.wasm test-upstream
make -f Makefile.wasm test-core
make -f Makefile.wasm test-web
make -f Makefile.wasm test-bridge
make -f Makefile.wasm test-singleplayer
make -f Makefile.wasm test-multiplayer
make -f Makefile.wasm test-visual
```
