# Отчёт о проверке Этапа 1 — Одиночный браузерный порт Doom 2D Forever (WASM)

**Дата:** 2026-12-15  
**Таргет:** `wasm32-wasip1` (`-dUSE_WEB -dUSE_WEBGL -dUSE_WEBAUDIO -dWASM`) + Vite/TypeScript веб-оболочка  
**Статус:** ✅ **Пройден (все сборки, валидация WASM, ассеты, сквозной геймплейный прогон и регрессионные проверки успешны)**

---

## 1. Реализованная архитектура

### 1.1 Драйверы движка Free Pascal (без переписывания игровой логики)
- **Флаги сборки (`src/shared/a_modes.inc`):** добавлены взаимоисключающие опции `-dUSE_WEB`, `-dUSE_WEBGL`, `-dUSE_WEBAUDIO` с защитой для `HEADLESS` и `DISABLE_SOUND`.
- **Система, ввод и Asyncify (`-dUSE_WEB`):**
  - `src/engine/e_input_web.inc` + `src/engine/e_input.pas` — таблица USB HID / SDL2 скан-кодов (`e_MaxKbdKeys = 512`), полностью совместимая с существующими `dfconfig.cfg`.
  - `src/game/web/system.inc`, `src/game/web/touch.inc` + `src/game/g_system.pas`, `src/game/g_touch.pas` — обработка клавиатуры (включая repeat и Unicode → CP1251 для русского ввода), геймпадов, resize, focus/blur (с `ResetTimer()` при возврате фокуса), `sys_Repaint` / `sys_YieldTimeSlice` / `sys_Delay` через единый импорт `d2df_web.sys_yield`.
- **Рендеринг WebGL2 (`-dUSE_WEBGL`):**
  - `src/nogl/noWEBGL.inc` + `src/nogl/noGLuses.inc`, `src/nogl/noGL.pas` — стек матриц `PROJECTION`/`MODELVIEW`, бинарный буфер команд 256 КБ (20 опкодов `CMD_VIEWPORT..CMD_TEX_PARAM`), пакетный сборщик immediate-mode `glBegin`/`glEnd` (конвертация `GL_QUADS` → треугольники, `GL_LINES`, `GL_POINTS`), текстуры/FBO/RBO/`glReadPixels`, локальный кэш state-запросов без roundtrip в JS.
- **Звук и музыка (`-dUSE_WEBAUDIO`):**
  - `src/engine/e_sound_web.inc` + `src/engine/e_sound.pas` — полный драйвер `TBasicSound` + управление каналами, `nRefs` (для `gMaxSimSounds`), громкость/панорама/пауза/позиция через `d2df_web.snd_*`.
- **Инфраструктура WASM (`src/web/wasm_compat.c`, `src/web/metadce-web.json`, `Makefile.wasm`):**
  - Выделен статический 16-байт-выровненный буфер Asyncify 64 КБ (`d2df_asyncify_buf_ptr`, `d2df_asyncify_buf_size`), доступный сразу после инстанцирования WASM.
  - Точечная инструментация Asyncify: `--pass-arg=asyncify-imports@d2df_web.sys_yield` — Binaryen инструментирует только пути вызовов к `sys_yield` (раздутие модуля всего +0.5 МБ вместо 3–4×).

### 1.2 Обнаруженный и исправленный баг upstream FPC 3.3.1 WASI RTL
При первом сквозном прогоне `Doom2DF.wasm` выяснилось, что в upstream FPC 3.3.1 (`rtl/wasi/sysutils.pp`) функция `SYSUTILS_$$_MAYBEUPDATELASTOSERROR$LONGINT$$LONGINT` сохраняет код ошибки в `LastOSError`, но **всегда возвращает `0` вместо `err`**. Из-за этого `FileGetAttr`, `FileExists`, `FileOpen`, `DeleteFile` и др. воспринимали `WASI_ERRNO_NOENT` (44) как успех.
- **Исправление:** в `src/web/wasm_compat.c` добавлена 6-строчная обёртка `__wrap_SYSUTILS_$$_MAYBEUPDATELASTOSERROR$LONGINT$$LONGINT`, подключаемая через флаг линковщика `wasm-ld` (`-k--wrap=...`) в `Makefile.wasm`. Она вызывает оригинальную функцию (обновляя `LastOSError`) и возвращает исходный `err` — баг исправлен глобально для всех 12 RTL-функций без модификации компилятора и игрового кода.

### 1.3 Пайплайн официальных открытых ассетов (`scripts/fetch-df-assets.py`)
- Клонирует официальный репозиторий `https://github.com/Doom2D/DF-Assets` (`--depth 1`).
- Рекурсивно (снизу вверх, аналогично `make.cmd` из DF-Assets) собирает **60 вложенных суб-WAD** (анимированные текстуры и спрайты).
- Упаковывает 5 официальных архивов `.pk3` (с точными именами записей без расширений, совместимыми с `sfsZipFS.pas` и `wadreader.pas`) + текстовые файлы ботов и генерирует `manifest.json` с SHA-256:
  - `data/game.pk3` — 589 записей (8 889.0 КБ)
  - `data/models/doomer.pk3` — 38 записей (238.0 КБ)
  - `wads/standart.pk3` — 619 записей (4 958.5 КБ)
  - `wads/shrshade.pk3` — 141 запись (32.1 КБ)
  - `maps/megawads/doom2d.pk3` — 31 запись (470.9 КБ)
  - `data/botlist.txt` (2 125 Б), `data/botnames.txt` (1 608 Б)
  - **Итого:** 7 файлов, **14.25 МБ**.

### 1.4 Веб-оболочка Vite + TypeScript (`web/`)
- `web/src/wasi/vfs.ts` + `web/src/wasi/idb.ts` — полноценная реализация `wasi_snapshot_preview1` (все 20 требуемых сисколлов), in-memory POSIX VFS с регистронезависимым поиском и автоматическим сохранением `/dfconfig.cfg`, `/data/saves/*`, `/logs/*` и пользовательских WAD в IndexedDB.
- `web/src/engine/asyncify.ts` — конечный автомат Binaryen Asyncify (`requestAnimationFrame` при `ms < 0`, `setTimeout` при `ms >= 0`, корректная остановка и перезапуск).
- `web/src/engine/webgl2.ts` — WebGL2-рендерер (GLSL ES 3.00, альфа-тест через `discard`, нормализация текстур в `RGBA8` для совместимости FBO, 20-байтовый zero-copy vertex stride, `glReadPixels`, stencil/scissor).
- `web/src/engine/webaudio.ts` — Web Audio API (декодирование WAV/OGG/MP3 через `decodeAudioData` + ленивая подгрузка `@audio/decode-mod` / `libopenmpt` WASM для трекерной музыки `.xm`/`.mod`/`.s3m`/`.it`, `StereoPannerNode`, `GainNode`, авто-разблокировка `AudioContext` по действию пользователя).
- `web/src/engine/input.ts` — трансляция `KeyboardEvent.code` → SDL2 scancode, ввод текста Unicode (включая кириллицу), опрос Gamepad API, ResizeObserver, Fullscreen.
- `web/src/assets/dfAssets.ts` + `web/src/main.ts` — автозагрузка и кэширование DF-Assets в IndexedDB, загрузчик пользовательских `.wad`/`.dfz`/`.pk3`/`.zip` (в `/maps`, `/maps/megawads`, `/data/models`, `/wads`, `/data`), экспорт/импорт сохранений JSON, выбор языка (`RU`/`EN`), пиксельного масштаба (`Auto`/`1x`/`2x`), громкости и просмотр лога движка.

---

## 2. Результаты проверок

| Проверка | Команда / Метод | Результат | Ключевые метрики |
| --- | --- | --- | --- |
| Сборка Web WASM + Asyncify | `make -f Makefile.wasm wasm-web` | ✅ PASS | `Doom2DF_raw.wasm`: **5.1 МБ**, `Doom2DF.wasm` (Asyncify `-O2`): **5.6 МБ**, `wasm-validate`: OK |
| Аудит импортов/экспортов WASM | `wasm-objdump -j Import / Export` | ✅ PASS | 62 импорта строго из `wasi_snapshot_preview1` (20) и `d2df_web` (42), 0 лишних; 9 экспортов |
| Сборка ассетов DF-Assets | `python3 scripts/fetch-df-assets.py` | ✅ PASS | 60 суб-WAD + 7 файлов в `manifest.json` (14.25 МБ) |
| Сквозной запуск меню (Node + WASI + Asyncify) | 16 кадров + `WEB_EV_QUIT` | ✅ PASS | `yields=16`, `glExecs=2414`, `drawTris=14168`, `textures=1199`, `sounds=285`, `/dfconfig.cfg` создан, `exit code=0` |
| Сквозной геймплей на `MAP01` (`doom2d.pk3`) | `-map /maps/megawads/doom2d.pk3:\MAP01`, 46 кадров + ввод клавиш | ✅ PASS | `yields=46`, `drawTris=27870`, `textures=1224` (вкл. анимированные и небо `RSKY1`), `sounds=286`, `music=6` (вкл. CP1251 `Standart.wad:D2DMUS\ПРОСТОТА`), `Shutdown with no errors.` |
| Сборка фронтенда Vite + TS | `npm --prefix web run build` (`tsc --noEmit && vite build`) | ✅ PASS | 0 ошибок TS/Vite, трекерный декодер вынесен в отдельный ленивый чанк |
| Нативная регрессия Linux `x86_64` | `make -f Makefile.wasm native-headless` (FPC 3.2.2) | ✅ PASS | 185 105 строк скомпилировано за 8.6 с, 0 ошибок |
| Регрессия Stage 0 Headless WASM | `make -f Makefile.wasm wasm-headless-asyncify` | ✅ PASS | `wasm-validate`: OK |

---

## 3. Команды локальной сборки и запуска

```bash
# Полная сборка (WASM + открытые DF-Assets + продакшен-сборка web/dist)
make -f Makefile.wasm web-build

# Запуск dev-сервера после сборки wasm-web и assets
make -f Makefile.wasm wasm-web assets
npm --prefix web install
npm --prefix web run dev
```

---

## 4. Состав изменений Этапа 1 (чистое дерево для Git)

- **Сборка и инфраструктура:** `Makefile.wasm`, `scripts/fetch-df-assets.py`, `src/web/metadce-web.json`, `src/web/wasm_compat.c`, `docs/stage1-verification-report.md`
- **Драйверы движка:** `src/shared/a_modes.inc`, `src/engine/e_input.pas`, `src/engine/e_input_web.inc`, `src/engine/e_sound.pas`, `src/engine/e_sound_web.inc`, `src/game/g_system.pas`, `src/game/g_touch.pas`, `src/game/web/system.inc`, `src/game/web/touch.inc`, `src/nogl/noGL.pas`, `src/nogl/noGLuses.inc`, `src/nogl/noWEBGL.inc`
- **Веб-оболочка:** `web/.gitignore`, `web/index.html`, `web/package.json`, `web/package-lock.json`, `web/tsconfig.json`, `web/vite.config.ts`, `web/src/**`

Сгенерированные артефакты (`build/`, `src/lib/enet/ENet-Pascal/`, `web/node_modules/`, `web/dist/`, `web/public/doom2df.wasm`, `web/public/assets/`) очищены и исключены через `web/.gitignore`.
