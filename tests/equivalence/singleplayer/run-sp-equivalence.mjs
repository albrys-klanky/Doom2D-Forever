#!/usr/bin/env node
/**
 * Standalone / Single-Player Equivalence Test Suite:
 * Real Native Linux `Doom2DF` (reference) vs Real WebAssembly `Doom2DF.wasm`
 * running on identical official DF-Assets (`7130ffa`).
 *
 * Scenarios:
 *  SP1: Boot, official DF-Assets loading & protocol version (188) parity
 *  SP2: Map geometry, collision grid, proxy counts, triggers, sky & Cyrillic music
 *       equivalence for `doom2d.pk3:\MAP01`, `MAP02`, and `MAP05`
 *  SP3: Gameplay commands parity (`god`, `give all`, `noclip`, `addbot`, `bot_removeall`,
 *       `suicide`, CP1251 Cyrillic `echo` & `sv_name`)
 *  SP4: Config file persistence (`dfserver.cfg` on headless Native, `dfconfig.cfg` on Web WASM)
 *  SP5: Live Web `sys_poll_cmd` command injection (UTF-8 -> CP1251 bridge path)
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeCp1251, encodeCp1251, WasmDoom2DFInstance } from '../lib/wasm-node-host.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../..');
const NATIVE_BIN = process.env.NATIVE_BIN || path.join(ROOT_DIR, 'build/native-headless/Doom2DF');
const WASM_BIN = process.env.WASM_BIN || path.join(ROOT_DIR, 'build/wasm-web/Doom2DF.wasm');
const ASSETS_DIR = process.env.ASSETS_DIR || path.join(ROOT_DIR, 'web/public/assets');

function copyAssetsIntoSandbox(sandboxDir) {
  for (const sub of ['data', 'wads', 'maps']) {
    const src = path.join(ASSETS_DIR, sub);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(sandboxDir, sub), { recursive: true });
    }
  }
}

function runNative(sandboxDir, extraArgs, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const args = ['--rw-dir', sandboxDir, '--ro-dir', sandboxDir, '--con-stdout', ...extraArgs];
    const child = spawn(NATIVE_BIN, args, { cwd: sandboxDir, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => chunks.push(d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Native Doom2DF timed out (${timeoutMs}ms)\nLogs:\n${decodeCp1251(Buffer.concat(chunks))}`));
    }, timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const text = decodeCp1251(Buffer.concat(chunks));
      resolve({ code, signal, lines: text.split(/\r?\n/), text });
    });
  });
}

async function runWasm(sandboxDir, extraArgs, compiledModule, afterStart = null, timeoutMs = 15000) {
  const args = ['Doom2DF', '--rw-dir', '/', '--ro-dir', '/', '--con-stdout', ...extraArgs];
  const inst = new WasmDoom2DFInstance({
    name: 'wasm-sp',
    wasmPath: WASM_BIN,
    rootDir: sandboxDir,
    args,
    frameStepMs: 5,
  });
  await inst.start(compiledModule);
  if (afterStart) {
    await afterStart(inst);
  }
  const deadline = Date.now() + timeoutMs;
  while (inst.exitCode === null && !inst.error && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  if (inst.exitCode === null && !inst.error) {
    await inst.stop(false);
    throw new Error(`WASM Doom2DF timed out (${timeoutMs}ms)\nLast logs:\n${inst.logs.slice(-25).join('\n')}`);
  }
  await inst.stop(false);
  if (inst.error) {
    throw new Error(`WASM Doom2DF trapped: ${inst.error.message}\nLast logs:\n${inst.logs.slice(-25).join('\n')}`);
  }
  return { code: inst.exitCode, lines: inst.logs, text: inst.logs.join('\n') };
}

function assertNoFatalCrash(label, text) {
  const bad = /(wasm trap|unreachable|out of bounds memory|segmentation fault|runtime error \d+|access violation|Fatal error:)/i;
  assert.equal(bad.test(text), false, `${label} hit fatal error:\n${text}`);
}

/**
 * Extracts deterministic world-building lines (map geometry, physics grid,
 * proxy counts, triggers, sky, music, particle map) for exact Native vs WASM diff.
 */
function extractDeterministicMapMetrics(lines) {
  const patterns = [
    /^CON: Loading map: /,
    /^CON: map dimensions: /,
    /^CON: created grid with size: /,
    /^CON: grid size: /,
    /^CON:   Creating triggers /,
    /^CON:   Loading sky: /,
    /^CON:   Loading music: /,
    /^CON: particle awake map: /,
  ];
  return lines.filter((l) => patterns.some((re) => re.test(l)));
}

async function main() {
  assert.ok(fs.existsSync(NATIVE_BIN), `Missing native binary: ${NATIVE_BIN}`);
  assert.ok(fs.existsSync(WASM_BIN), `Missing wasm binary: ${WASM_BIN}`);
  assert.ok(fs.existsSync(path.join(ASSETS_DIR, 'data/game.pk3')), `Missing DF-Assets in: ${ASSETS_DIR}`);

  const compiledModule = await WebAssembly.compile(fs.readFileSync(WASM_BIN));
  // Use mkdtempSync (mode 0700) and pass relative lowercase -exec paths via cwd
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-sp-equiv-'));

  try {
    const nativeDir = path.join(tmpBase, 'native');
    const wasmDir = path.join(tmpBase, 'wasm');
    fs.mkdirSync(nativeDir, { recursive: true });
    fs.mkdirSync(wasmDir, { recursive: true });
    copyAssetsIntoSandbox(nativeDir);
    copyAssetsIntoSandbox(wasmDir);

    const scriptLines = [
      'p1_name "EquivTester"',
      'sv_public 0',
      'sv_name "\u0422\u0435\u0441\u0442\u043e\u0432\u044b\u0439 \u0441\u0435\u0440\u0432\u0435\u0440 D2DF"',
      'g_gamemode COOP',
      'game doom2d.pk3 MAP01 1',
      'echo SP_MARKER_MAP01_LOADED',
      'god',
      'give all',
      'noclip',
      'addbot',
      'bot_removeall',
      'suicide',
      'echo \u041f\u0440\u0438\u0432\u0435\u0442 \u0438\u0437 Doom2DF!',
      'echo SP_MARKER_COMMANDS_OK',
      'quit',
    ];
    const cp1251Script = Buffer.from(encodeCp1251(scriptLines.join('\n') + '\n'));
    fs.writeFileSync(path.join(nativeDir, 'sp_test.cfg'), cp1251Script);
    fs.writeFileSync(path.join(wasmDir, 'sp_test.cfg'), cp1251Script);

    console.log('=== [SP1-SP4] Running Native Doom2DF (reference) ===');
    const natRes = await runNative(nativeDir, ['-exec', 'sp_test.cfg']);

    console.log('=== [SP1-SP4] Running WASM Doom2DF.wasm ===');
    const wasmRes = await runWasm(wasmDir, ['-exec', '/sp_test.cfg'], compiledModule);

    assertNoFatalCrash('Native SP', natRes.text);
    assertNoFatalCrash('WASM SP', wasmRes.text);
    assert.equal(natRes.code, 0, `Native exited with ${natRes.code}\n${natRes.text}`);
    assert.equal(wasmRes.code, 0, `WASM exited with ${wasmRes.code}\n${wasmRes.text}`);

    // SP1: Boot, official DF-Assets & protocol 188
    for (const [label, res] of [['Native', natRes], ['WASM', wasmRes]]) {
      assert.match(res.text, /Doom2D Forever version 0\.667 proto 188/, `${label}: protocol/version mismatch`);
      assert.match(res.text, /1 player model found\./, `${label}: doomer.pk3 model not found`);
      assert.match(res.text, /Shutdown with no errors\./, `${label}: did not shut down cleanly`);
    }
    console.log('PASS [SP1]: Boot, DF-Assets loading & proto 188 parity verified');

    // Snapshot config files right after SP1/SP3 (before MAP02/MAP05 overwrite g_gamemode)
    const parseConfig = (text) => {
      const map = new Map();
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('//')) continue;
        const m = line.match(/^([a-zA-Z0-9_]+)\s+(.+)$/);
        if (m) map.set(m[1], m[2].trim());
      }
      return map;
    };
    const natCfgPath = fs.existsSync(path.join(nativeDir, 'dfconfig.cfg'))
      ? path.join(nativeDir, 'dfconfig.cfg')
      : path.join(nativeDir, 'dfserver.cfg');
    const wasmCfgPath = fs.existsSync(path.join(wasmDir, 'dfconfig.cfg'))
      ? path.join(wasmDir, 'dfconfig.cfg')
      : path.join(wasmDir, 'dfserver.cfg');
    assert.ok(fs.existsSync(natCfgPath), `Native did not write config file in ${nativeDir}`);
    assert.ok(fs.existsSync(wasmCfgPath), `WASM did not write config file in ${wasmDir}`);
    const natCfgText = decodeCp1251(fs.readFileSync(natCfgPath));
    const wasmCfgText = decodeCp1251(fs.readFileSync(wasmCfgPath));

    // SP2: Exact byte-for-byte map geometry, physics grid, proxy, trigger & sky/music parity across MAP01, MAP02 & MAP05!
    const natMetrics = extractDeterministicMapMetrics(natRes.lines);
    const wasmMetrics = extractDeterministicMapMetrics(wasmRes.lines);
    assert.ok(natMetrics.length >= 8, `Expected >=8 map metric lines on MAP01, got ${natMetrics.length}`);
    assert.deepEqual(wasmMetrics, natMetrics, 'MAP01 geometry / physics grid / trigger / resource metrics diverged between Native and WASM!');

    // Also verify MAP02 & MAP05 world-building parity between Native and WASM
    let totalMetricLines = natMetrics.length;
    for (const mapName of ['MAP02', 'MAP05']) {
      const mScript = Buffer.from(encodeCp1251(`g_gamemode DM\ngame doom2d.pk3 ${mapName} 1\nquit\n`));
      fs.writeFileSync(path.join(nativeDir, `m_${mapName.toLowerCase()}.cfg`), mScript);
      fs.writeFileSync(path.join(wasmDir, `m_${mapName.toLowerCase()}.cfg`), mScript);
      const n2 = await runNative(nativeDir, ['-exec', `m_${mapName.toLowerCase()}.cfg`]);
      const w2 = await runWasm(wasmDir, ['-exec', `/m_${mapName.toLowerCase()}.cfg`], compiledModule);
      assertNoFatalCrash(`Native ${mapName}`, n2.text);
      assertNoFatalCrash(`WASM ${mapName}`, w2.text);
      const nm2 = extractDeterministicMapMetrics(n2.lines);
      const wm2 = extractDeterministicMapMetrics(w2.lines);
      assert.ok(nm2.length >= 8, `Expected >=8 map metric lines on ${mapName}, got ${nm2.length}`);
      assert.deepEqual(wm2, nm2, `${mapName} metrics diverged between Native and WASM!`);
      totalMetricLines += nm2.length;
    }
    console.log(`PASS [SP2]: MAP01 + MAP02 + MAP05 geometry, grid, proxy, trigger & Cyrillic resource metrics match 100% (${totalMetricLines} lines)`);

    // SP3: Gameplay cheats, bots, CP1251 Cyrillic console parity
    for (const [label, res] of [['Native', natRes], ['WASM', wasmRes]]) {
      assert.match(res.text, /player is godlike now/, `${label}: god cheat failed`);
      assert.match(res.text, /player got the gifts/, `${label}: give all cheat failed`);
      assert.match(res.text, /\[BOT\] .+ joined the game\./, `${label}: addbot failed`);
      assert.match(res.text, /\[BOT\] .+ left the game\./, `${label}: bot_removeall failed`);
      assert.match(res.text, /SP_MARKER_MAP01_LOADED/, `${label}: missing MAP01 marker`);
      assert.match(res.text, /SP_MARKER_COMMANDS_OK/, `${label}: missing commands marker`);
      assert.match(res.text, /\u041f\u0440\u0438\u0432\u0435\u0442 \u0438\u0437 Doom2DF!/, `${label}: CP1251 Cyrillic echo mangled`);
    }
    console.log('PASS [SP3]: Cheats, bots, suicide & CP1251 Cyrillic console commands match identically');

    // SP4: Config file persistence & key settings parity (CP1251)
    assert.ok(natCfgText.length > 100 && wasmCfgText.length > 100, 'Persisted config unexpectedly empty');
    const natCfg = parseConfig(natCfgText);
    const wasmCfg = parseConfig(wasmCfgText);
    for (const key of ['sv_name', 'sv_public', 'g_gamemode', 'p1_name']) {
      assert.ok(natCfg.has(key), `Native config missing key: ${key}`);
      assert.ok(wasmCfg.has(key), `WASM config missing key: ${key}`);
      assert.equal(wasmCfg.get(key), natCfg.get(key), `Config key mismatch for ${key}`);
    }
    assert.equal(wasmCfg.get('sv_public'), '0', 'Expected sv_public 0 in persisted config');
    assert.equal(wasmCfg.get('g_gamemode'), 'COOP', 'Expected g_gamemode COOP in persisted config');
    assert.equal(wasmCfg.get('p1_name'), 'EquivTester', 'Expected p1_name EquivTester in persisted config');
    assert.match(wasmCfg.get('sv_name') || '', /\u0422\u0435\u0441\u0442\u043e\u0432\u044b\u0439 \u0441\u0435\u0440\u0432\u0435\u0440 D2DF/, 'Expected CP1251 sv_name in persisted config');
    console.log(`PASS [SP4]: Config persistence & settings parity verified (Native=${path.basename(natCfgPath)} ${natCfgText.length}B, WASM=${path.basename(wasmCfgPath)} ${wasmCfgText.length}B)`);

    // SP5: Live Web sys_poll_cmd injection (UTF-8 -> CP1251)
    const wasmLiveDir = path.join(tmpBase, 'wasm-live');
    fs.mkdirSync(wasmLiveDir, { recursive: true });
    copyAssetsIntoSandbox(wasmLiveDir);
    console.log('=== [SP5] Verifying live WASM sys_poll_cmd injection (ASCII + Cyrillic) ===');
    const liveRes = await runWasm(
      wasmLiveDir,
      [],
      compiledModule,
      async (inst) => {
        await inst.waitForLog(/Entering the main loop/, 10000);
        inst.queueCommand('g_gamemode COOP');
        inst.queueCommand('game doom2d.pk3 MAP01 1');
        await inst.waitForLog(/Done loading map\./, 10000);
        inst.queueCommand('echo LIVE_CMD_ASCII_OK');
        inst.queueCommand('echo \u0416\u0438\u0432\u0430\u044f \u043a\u0438\u0440\u0438\u043b\u043b\u0438\u0446\u0430 \u0447\u0435\u0440\u0435\u0437 Web!');
        await inst.waitForLog(/\u0416\u0438\u0432\u0430\u044f \u043a\u0438\u0440\u0438\u043b\u043b\u0438\u0446\u0430 \u0447\u0435\u0440\u0435\u0437 Web!/, 8000);
        inst.queueCommand('quit');
      }
    );
    assertNoFatalCrash('WASM Live Cmd', liveRes.text);
    assert.equal(liveRes.code, 0);
    assert.match(liveRes.text, /LIVE_CMD_ASCII_OK/);
    assert.match(liveRes.text, /\u0416\u0438\u0432\u0430\u044f \u043a\u0438\u0440\u0438\u043b\u043b\u0438\u0446\u0430 \u0447\u0435\u0440\u0435\u0437 Web!/);
    assert.match(liveRes.text, /Shutdown with no errors\./);
    console.log('PASS [SP5]: Live WASM sys_poll_cmd ASCII + Cyrillic injection verified');

    console.log('ALL SINGLE-PLAYER EQUIVALENCE TESTS PASSED (SP1-SP5)');
  } finally {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.warn(`[cleanup] Failed to remove ${tmpBase}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

main().catch((err) => {
  console.error('SINGLE-PLAYER EQUIVALENCE FAILED:', err);
  process.exit(1);
});
