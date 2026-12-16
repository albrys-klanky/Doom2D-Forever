# Отчёт верификации Этапа 0: Портирование Doom 2D Forever в WebAssembly (`wasm32-wasip1`)

**Дата:** 2026-12-15  
**Статус Этапа 0:** ✅ **ВСЕ КРИТЕРИИ ПРИЁМКИ (DoD) ВЫПОЛНЕНЫ**  
**Целевой компилятор:** Free Pascal Compiler 3.3.1 (trunk, `ppcrosswasm32`) + `wasi-sdk` 35.0 + `Binaryen` 134 + `Wasmtime` 48.0.11

---

## 1. Статус критериев приёмки (DoD) Этапа 0

| # | Критерий приёмки (из спецификации, раздел 3) | Статус | Подтверждение |
|---|---|---|---|
| 1 | Выполнена перепроверка всех утверждений Раздела 1; расхождения зафиксированы и учтены в скорректированном плане | ✅ Выполнено | Разделы 2–3 и 6 настоящего отчёта |
| 2 | Воспроизводимая сборка тулчейна (`scripts/setup-wasm-toolchain.sh`, `Makefile.wasm`, `Dockerfile.wasm`) работает в чистом окружении | ✅ Выполнено | Успешный прогон на чистом Debian (`ppcrosswasm32` + RTL + `wasi-sdk` + `Binaryen` + `Wasmtime`) |
| 3 | PoC-модуль подтверждает исключения Pascal (`try..except`/`try..finally`), линковку статического C `.a` с общей кучей и совместимость с `wasm-opt --asyncify` | ✅ Выполнено | `make -f Makefile.wasm poc` — оба артефакта (`poc_wasm.wasm`, `poc_wasm_asyncify.wasm`) прошли `wasm-validate` и `wasmtime` (`ALL CHECKS PASSED`) |
| 4 | Headless stub-сборка `Doom2DF.wasm` проходит `wasm-validate`, стартует в Wasmtime до штатной проверки ресурсов, а нативная сборка Linux `x86_64` собирается без регрессий | ✅ Выполнено | `Doom2DF.wasm` и `Doom2DF_asyncify.wasm` проходят `wasm-validate` и идентично нативному бинарнику инициализируют движок, пишут WASI-лог и завершаются на поиске `game.wad` |

---

## 2. Матрица верификации гипотез Раздела 1

### 2.1. Кодовая база и драйверная архитектура (Раздел 1.1)

| Утверждение из Раздела 1 | Факт в кодовой базе | Статус |
|---|---|---|
| Драйверы системы/ввода управляются `-dUSE_SDL2`, `-dUSE_SDL`, `-dUSE_SYSSTUB` (`g_system.pas`, `g_window.pas`, `e_input.pas`) | Подтверждено. Реализации находятся в `src/game/{sdl2,sdl,stub}/system.inc`, `touch.inc`, `src/engine/e_input_{sdl2,stub}.inc` | ✅ Подтверждено |
| Рендер: `-dUSE_OPENGL`, `-dUSE_GLES1`, `-dUSE_GLSTUB` в `e_graphics.pas` и каталоге `renders/` | **Каталога `renders/` в репозитории нет.** Весь абстрактный GL-слой находится в `src/nogl/noGL.pas` (`noGLuses.inc`, `noGLES1.inc`, `noGLSTUB.inc`) + `src/engine/e_graphics.pas` и `src/shared/a_modes.inc` | ⚠️ Расхождение (учтено для Этапа 1) |
| Звук: `-dUSE_OPENAL` + модульные декодеры, `-dUSE_SDLMIXER`, `-dUSE_FMOD`, `-dUSE_SOUNDSTUB` | Подтверждено (`src/engine/e_sound.pas`, `e_sound_{al,fmod,sdl,stub}.inc`, `e_soundfile_*.pas`) | ✅ Подтверждено |
| Сеть: целиком на `ENet 1.3.x` через биндинги `ENet-Pascal`; опциональный `-dUSE_MINIUPNPC` | Подтверждено. Примечание: git-субмодуль `src/lib/enet/ENet-Pascal` в исходном дереве отсутствовал (инициализируется из `https://github.com/cher-nov/ENet-Pascal.git`); сам `ENet-Pascal` использует юниты `BaseUnix` и `Sockets` | ⚠️ Уточнено |
| Ресурсы и ФС: стандартный Pascal I/O поверх `sfs` / `e_res.pas`; изображения через Vampyre Imaging Library на чистом Pascal | Подтверждено. В `src/lib/vampimg/ImagingOptions.inc` флаг `USE_ASM` автоматически отключается на не-x86 архитектурах (`CPUWASM32`). Единственная правка — условный `uses Unix` и `GetTimeMicroseconds` в `ImagingUtility.pas` | ✅ Подтверждено с минимальной правкой |

### 2.2. Тулчейн FPC → WebAssembly и линковка с C (Раздел 1.2)

| Утверждение из Раздела 1 | Факт при реальной сборке | Статус |
|---|---|---|
| FPC 3.3.1 (trunk) поддерживает таргет `wasm32-wasip1` (`OS_TARGET=wasip1`, `CPU_TARGET=wasm32`) | Подтверждено. Собирается бутстрапом из системного FPC 3.2.2 за ~1.5 мин | ✅ Подтверждено |
| В FPC есть юнит `wasilibc` для общей кучи FPC и C (`wasi-libc`) | **Юнита `wasilibc` в FPC 3.3.1 trunk не существует.** RTL управляет памятью напрямую через `rtl/wasicommon/sysheap.inc` (`SysOSAlloc` → `fpc_wasm32_memory_grow`). Общая куча реализуется мостом `src/web/wasm_libc.pas`, экспортирующим `malloc`/`calloc`/`realloc`/`free` поверх `GetMem`/`FreeMem`, чтобы `wasm-ld` не подтягивал `dlmalloc` из `libc.a` | ⚠️ Расхождение (решено и проверено в PoC) |
| Исключения в FPC `wasm32`: `-CTbfexceptions` (совместимы с Asyncify) vs `-CTwasmexceptions` | Подтверждено, но с критическим нюансом: FPC `si_prc.pp` по умолчанию экспортирует `_start_promising` (JSPI) с `externref`-глобалом `___FPC_WASM_SUSPENDER`, из-за чего `wasm-opt --asyncify` падает (Binaryen #3739). Прогон `wasm-metadce` перед `wasm-opt --asyncify` полностью решает проблему | ⚠️ Критическое уточнение (решено) |
| Статическая линковка `.a` из `wasi-sdk` через `{$LINKLIB}` и `wasm-ld` | **FPC `t_wasi.pas` не пробрасывает `{$LINKLIB}` в аргументы `wasm-ld`.** Библиотеки `.a`, `libc.a` и `libclang_rt.builtins.a` нужно передавать флагами `-k-L... -k-l...` | ⚠️ Расхождение (решено в `Makefile.wasm`) |
| `wasm-ld` из `wasi-sdk` линкует бинарники FPC «из коробки» | **КРИТИЧЕСКИЙ БАГ:** современный `wasm-ld` (LLVM 23, `wasi-sdk-35`) использует `--stack-first` по умолчанию, а `rtl/wasicommon/si_prc.pp` FPC 3.3.1 инициализирует кучу от `$__stack_pointer`, ожидая раскладку `--no-stack-first`. Без флага `-k--no-stack-first` куча FPC затирает `.rodata`/`.data` и вызывает trap. С `-k--no-stack-first` работает идеально | 🔴 Критическая находка (исправлено) |

### 2.3. Архитектурные риски (Раздел 1.3)

| Риск из Раздела 1.3 | Факт проверки на кодовой базе и Wasmtime | Статус / решение |
|---|---|---|
| Вложенные блокирующие циклы (`ProcessLoading`, `Sleep`) | Найдены: `ProcessLoading` (3 вызова в `g_game.pas`, 4 в `g_net.pas`), `Sleep`/`sys_Delay` (`stub/system.inc`, `sdl*/system.inc`, `e_sound_al.inc`). **Весь движок `Doom2DF.wasm` успешно прошёл проход `wasm-opt --asyncify -O2`** (5.1 МБ, 1.29 МБ gzip) и валидно стартует в Wasmtime | ✅ Подтверждено; Asyncify работает на полном движке |
| Кодировка CP1251 (`AnsiString`, `utf2win`/`win2utf`) | Движок использует `{$MODESWITCH UNICODESTRINGS-}` и CP1251. **Обнаружена проблема в текущем импорте репозитория:** в `g_language.pas` (9596 символов), `g_main.pas` (`Translit`), `g_monsters.pas` и др. байты CP1251 оказались заменены на UTF-8 `U+FFFD` (`\xef\xbf\xbd`). В `g_main.pas` (`Translit`) это ломало компиляцию и исправлено hex-литералами `#$C9..#$DE`. На Этапе 1 потребуется восстановить CP1251 в `g_language.pas` или загружать локализацию из внешнего файла | 🔴 Важная находка (зафиксировано для Этапа 1) |
| Потоки (`BeginThread`) | Используются **только** в `g_net.pas` под `{$IFDEF USE_MINIUPNPC}` и в `e_sound_al.inc` (OpenAL). В основном игровом цикле и headless-режиме потоков нет | ✅ Подтверждено |
| Ассемблер и `LibJIT` | `src/lib/libjit/` вообще не подключён в `Doom2DF.lpr`. Vampyre Imaging автоматически отключает ASM при `CPUWASM32`. `SetExceptionMask` в `Doom2DF.lpr` компилируется и исполняется без ошибок | ✅ Подтверждено |
| Строгая типизация `call_indirect` в WebAssembly | **Обнаружен реальный баг в движке:** в `src/engine/e_log.pas` коллбеки `TextRec` (`DevOpen`, `DevInOut`, `DevFlush`, `DevClose`) были объявлены как `function(...): Integer` (стиль Delphi), тогда как в FPC RTL `FileFunc = procedure(var t: TextRec)`. На x86_64 это скрывалось, а в Wasm давало `wasm trap: indirect call type mismatch` при первом же `Rewrite(output)`. Исправлено на `procedure` (корректно для всех платформ FPC) | 🔴 Критическая находка (исправлено) |
| Variadic C-функции (`varargs`) в `ppcrosswasm32` | Вызов `snprintf(..., varargs)` в `src/shared/utils.pas` вызывает внутреннюю ошибку компилятора `Internal error 2021091801` (`hlcgcpu.pas`). Решено без изменения вызывающего кода `formatstrf`: перегруженные non-variadic обёртки `d2df_snprintf_*` в `src/web/wasm_compat.c` | 🔴 Критическая находка (исправлено) |
| Внешний ассемблер `.wat` (`llvm-mc`) vs `-Awasm` | По умолчанию FPC генерирует гигантские текстовые `.wat`-файлы и вызывает `llvm-mc`, что исчерпывает ресурсы при сборке 100+ юнитов движка. Переключение на встроенный бинарный writer FPC **`-Awasm`** ускоряет полную компиляцию `Doom2DF.lpr` до **~4–10 секунд** | 🔴 Критическая находка (исправлено) |
| 32-битная адресация и `ENet` | `CPUWASM32` даёт `CPU32`, `SizeOf(Pointer) = 4`, `g_GetBuildArch` теперь возвращает `'wasm32 32-bit standard'`. В `g_console.pas` и `ENet-Pascal` отсутствовали WASI-юниты `Keyboard`, `BaseUnix`, `Sockets` — закрыто минимальными shim-модулями в `src/web/` без правок субмодуля `ENet-Pascal` | ✅ Подтверждено и решено |

### 2.4. Сетевой слой Этапов 2–3 (Раздел 1.4)

- **Статус готовности:** Проверено, что весь сетевой стек движка (`g_net.pas`, `g_nethandler.pas`, `g_netmsg.pas`, `g_netmaster.pas`) изолирован за C API `libenet 1.3.x` (24 функции, замоканы на Этапе 0 в `src/web/enet_stub.c`).
- На Этапе 2 `enet_stub.c` будет заменён реальными исходниками C-библиотеки `ENet 1.3.x`, скомпилированными `wasi-sdk` с кастомным `wasm_socket.c` поверх WebRTC DataChannel (unordered/unreliable), без изменения `g_net*.pas`.
- Архитектура Этапа 3 (лёгкий Bridge-сервер на **Rust** с гибридной маршрутизацией Web↔Web P2P и Web↔Native UDP-прокси) подтверждена как совместимая.

---

## 3. Сводка минимальных правок Этапа 0

Все платформенные адаптации строго изолированы за `{$IFDEF CPUWASM32}` или в каталоге `src/web/`:

- **Новые файлы инфраструктуры и тестов:**
  - `scripts/setup-wasm-toolchain.sh` — воспроизводимая установка `wasi-sdk-35.0`, `Binaryen 134`, `Wasmtime 48.0.11`, сборка `ppcrosswasm32` (FPC 3.3.1 trunk) и RTL.
  - `Makefile.wasm` — цели `poc`, `wasm-headless`, `wasm-headless-asyncify`, `native-headless`, `test`, `clean`.
  - `Dockerfile.wasm` — контейнерная сборка тулчейна поверх `debian:bookworm-slim`.
  - `tests/wasm-poc/{poc_clib.c,poc_wasm.pas,metadce.json}` — PoC-стенд.
- **Новые WASI-совместимые модули (`src/web/`):**
  - `src/web/wasm_libc.pas` — мост `malloc`/`calloc`/`realloc`/`free` на кучу FPC (`GetMem`/`FreeMem`).
  - `src/web/wasm_compat.c` — non-variadic обёртки `d2df_snprintf_{lit,i32,u32,str,chr,f64}`.
  - `src/web/enet_stub.c` — Stage 0 C-заглушки 24 символов `libenet 1.3.x`.
  - `src/web/{baseunix.pas,sockets.pas,keyboard.pas}` — минимальные WASI-шимы для компиляции `ENet-Pascal` и `g_console.pas` без правок стороннего кода.
- **Точечные правки в ядре (`src/`):**
  - `src/engine/e_log.pas` — исправлены сигнатуры `DevOpen`/`DevInOut`/`DevFlush`/`DevClose` на `procedure(var f: TTextRec)` (устранён реальный UB и Wasm `call_indirect` trap).
  - `src/game/Doom2DF.lpr` — подключён `wasm_libc` под `{$IFDEF CPUWASM32}`.
  - `src/game/g_basic.pas` — добавлена ветка `CPUWASM32` (`'wasm32'`) в `g_GetBuildArch`.
  - `src/game/g_main.pas` — восстановлены hex-литералы CP1251 (`#$C9..#$DE`) в `Translit` взамен повреждённых `U+FFFD`.
  - `src/lib/enet/enet.pp` — добавлено `{$IFDEF CPUWASM32} {$DEFINE libraryENet := cdecl; external}` (с синтаксисом, совместимым с FPC 3.2.2 и 3.3.1).
  - `src/shared/envvars.pas` — заглушка `setenv` под `CPUWASM32`.
  - `src/shared/utils.pas` — non-variadic перегрузки `snprintf` под `CPUWASM32`.
  - `src/lib/vampimg/ImagingUtility.pas` — обход `BaseUnix/Unix` и реализация `GetTimeMicroseconds` через `GetTickCount64() * 1000` под `CPUWASM32`.

---

## 4. Результаты проверок (PoC, Headless WASM, Asyncify, Native Linux x86_64)

### 4.1. Размеры собранных артефактов

| Артефакт | Размер (raw) | Размер (`gzip`) | `wasm-validate` | Запуск |
|---|---:|---:|:---:|:---:|
| `build/poc/poc_wasm.wasm` | 661 KB | — | ✅ PASS | ✅ `ALL CHECKS PASSED` (exit 0) |
| `build/poc/poc_wasm_asyncify.wasm` | 752 KB | — | ✅ PASS | ✅ `ALL CHECKS PASSED` (exit 0) |
| `build/wasm-headless/Doom2DF.wasm` | 4.7 MB | 1.02 MB | ✅ PASS | ✅ Старт + лог + поиск `game.wad` |
| `build/wasm-headless/Doom2DF_asyncify.wasm` | 5.1 MB | 1.29 MB | ✅ PASS | ✅ Старт + лог + поиск `game.wad` |
| `build/native-headless/Doom2DF` (Linux x86_64) | 3.6 MB | — | N/A | ✅ Идентичный старт (FPC 3.2.2) |

### 4.2. Контракт импортов и экспортов `Doom2DF_asyncify.wasm`

- **Импорты:** ровно **21 стандартная функция `wasi_snapshot_preview1`** (`path_open`, `path_filestat_get`, `fd_read`, `fd_write`, `fd_seek`, `fd_close`, `fd_readdir`, `fd_prestat_*`, `clock_time_get`, `poll_oneoff`, `random_get`, `proc_exit`, `args_*`, `environ_*` и др.). Ни одного постороннего или неразрешённого импорта.
- **Экспорты (9):** `memory`, `_start`, `wasiAlloc`, `wasiFree`, `asyncify_start_unwind`, `asyncify_stop_unwind`, `asyncify_start_rewind`, `asyncify_stop_rewind`, `asyncify_get_state`.

### 4.3. Вывод smoke-теста `Doom2DF_asyncify.wasm` в Wasmtime

Команда: `wasmtime --dir=build/wasm-smoke::/ build/wasm-headless/Doom2DF_asyncify.wasm --rw-dir / --ro-dir / --con-stdout`

```text
CON: Doom2D Forever version 0.667 proto 188
CON: Build arch: wasm32 32-bit standard
CON: Build date: 2026/12/15 00:30:22
CON: Build hash: custom build
CON: Build by: unknown
CON: Force bin dir: false
CON: BINARY PATH: []
CON: DataDirs:
CON:   /data
...
CON: FATAL: WAD GAME not found in data directories.
```

Через WASI ФС были корректно созданы каталоги `/logs`, `/screenshots/stats` и записан лог-файл `DFSERVER-*.log` (1079 байт). Вывод нативной сборки Linux `x86_64` полностью идентичен.

---

## 5. Ключевые флаги сборки (зафиксированный пайплайн)

```bash
ppcrosswasm32 -n -Twasip1 -Awasm -CTbfexceptions -CTsaturatingfloattoint -Xe \
  -k--no-stack-first \
  -dUSE_WEB -dUSE_WEBGL -dUSE_WEBAUDIO -dWASM \
  -k-L<build> -k-lwasm_compat -k-L<wasi-sysroot>/lib/wasm32-wasip1 -k-lc -k<libclang_rt.builtins.a> \
  src/game/Doom2DF.lpr

wasm-metadce -f tests/wasm-poc/metadce.json Doom2DF.wasm -o Doom2DF_nojpsi.wasm
wasm-opt --asyncify -O2 Doom2DF_nojpsi.wasm -o Doom2DF_asyncify.wasm
wasm-validate Doom2DF_asyncify.wasm
```

---

## 6. Скорректированный детальный план Этапа 1 (после приёмки Этапа 0)

С учётом находок Этапа 0 и подтверждённых решений пользователя (автозагрузка **DF-Res** + пользовательские WAD, **Asyncify**, стек **Vite + TypeScript**, в Этапе 3 — **Rust Bridge**):

1. **Восстановление CP1251-строк (`g_language.pas` и сопутствующие модули):**
   - Подтянуть чистую CP1251-версию `g_language.pas` (или внешний языковой файл `data/lang/russian.txt`) и проверить остальные файлы с `U+FFFD`, чтобы русская локализация и чат в веб-версии отображались корректно.
2. **Драйвер системы и ввода (`-dUSE_WEB`):**
   - `src/game/web/system.inc`, `src/game/web/touch.inc`, `src/engine/e_input_web.inc` + интеграция в `g_system.pas`, `g_window.pas`, `e_input.pas`, `a_modes.inc`.
   - Экспорт/импорт JS-хоста `d2df_web`: цикл `requestAnimationFrame`, приостановка через Asyncify в `sys_Delay` / `ProcessLoading` / `sys_HandleInput`, клавиатура (с маппингом `KeyboardEvent.code` → сканкоды + CP1251 text input), мышь (Pointer Lock), Gamepad API, fullscreen, resize, DPR.
3. **Драйвер рендера (`-dUSE_WEBGL`):**
   - Интеграция через `src/nogl/noGL.pas` (`src/nogl/noWEBGL.inc`) и `src/engine/e_graphics.pas` (а не несуществующий `renders/`).
   - Командный буфер (ring-buffer в общей WASM-памяти) → WebGL2 батчер на TypeScript (2D-спрайты, линии, точки, полигоны, FBO/scissor/clipping, текстурные атласы, альфа-блендинг, минимальный набор GLSL ES 3.00 шейдеров).
4. **Драйвер звука (`-dUSE_WEBAUDIO`):**
   - `src/engine/e_sound_web.inc` + `e_sound.pas`: декодирование и микширование через Web Audio API (WAV/OGG/MP3 нативно через `AudioContext.decodeAudioData`, трекерная музыка `MOD`/`XM`/`IT`/`S3M` через `libxmp`/`libopenmpt` в WASM или JS-аудиоворклет), корректная разблокировка `AudioContext` по первому пользовательскому жесту, пространственный баланс и громкость.
5. **Веб-оболочка (`web/` на Vite + TypeScript) и WASI VFS:**
   - Легковесный браузерный `wasi_snapshot_preview1` полифил поверх in-memory FS + персистентный слой **OPFS / IndexedDB** для `dfconfig.cfg`, сохранений (`data/saves/`), логов и загруженных пользователем WAD/DFZ/PK3/ZIP.
   - Автоматическая загрузка базовых открытых ресурсов **DF-Res** (с прогресс-баром и кэшированием в OPFS/Cache API) + менеджер пользовательских файлов (drag-and-drop / выбор локальных WAD, карт, моделей) с запуском выбранного мегавада/карты.
   - Адаптивный UI-контейнер для канваса игры, кнопки полноэкранного режима, управления звуком, выбора ресурсов и экспорта/импорта сохранений.
6. **Верификация Этапа 1:**
   - Запуск полной игровой сессии (меню → загрузка карты → геймплей с рендером, вводом, звуком, сохранениями и кастомными WAD) в браузере, проверка отсутствия регрессий нативной сборки Linux `x86_64`.
