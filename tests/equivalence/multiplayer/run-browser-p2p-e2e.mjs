#!/usr/bin/env node
/**
 * Real Browser-to-Browser WebRTC P2P + Singleplayer E2E Test Suite.
 *
 * Drives the real production Web UI (no __d2dfTest hook required) across TWO
 * independent headless Chromium instances over real WebRTC RTCDataChannel and
 * real WebSocket signaling (`scripts/signaling-server.mjs` or a remote wss:// URL):
 *
 *   B1: Singleplayer boot + WebGL2 canvas rendering check (Browser A).
 *   B2: Browser A opens Network -> P2P (WS), creates a signaling room, starts a
 *       live MAP01 DM host server (10.200.0.1:25666).
 *   B3: Browser B joins Browser A's room code via WebSocket signaling, establishes
 *       an end-to-end WebRTC DataChannel (`open / connected`), auto-connects to
 *       10.200.0.1:25666 (`NET: Connection successful.`), and verifies bidirectional
 *       ENet packet flow (TX > 0, RX > 0) and live non-blank WebGL2 frames on both browsers.
 *
 * Modes:
 *   - Local/CI mode (default): serves `web/dist` locally and spawns `scripts/signaling-server.mjs`.
 *   - Live deployment mode: set `WEB_URL=https://...` and `SIGNALING_URL=wss://...` to test
 *     a live GitHub Pages deployment + remote signaling server.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from '../visual/image-compare.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../..');
const WEB_DIST_DIR = process.env.WEB_DIST_DIR || path.join(ROOT_DIR, 'web/dist');
const SIGNALING_SCRIPT = path.join(ROOT_DIR, 'scripts/signaling-server.mjs');
const LIVE_WEB_URL = (process.env.WEB_URL || '').trim();
const LIVE_SIGNALING_URL = (process.env.SIGNALING_URL || '').trim();
const WIDTH = 1280;
const HEIGHT = 720;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.pk3': 'application/octet-stream',
  '.wad': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getFreeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function findPlaywrightCachedChrome() {
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    '/ms-playwright',
  ].filter(Boolean);
  const found = [];
  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root).sort().reverse();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith('chromium-')) {
        found.push(path.join(root, entry, 'chrome-linux', 'chrome'));
        found.push(path.join(root, entry, 'chrome-linux64', 'chrome'));
      } else if (entry.startsWith('chromium_headless_shell-') || entry.startsWith('chrome-headless-shell')) {
        found.push(path.join(root, entry, 'chrome-linux', 'headless_shell'));
        found.push(path.join(root, entry, 'chrome-linux64', 'chrome-headless-shell'));
        found.push(path.join(root, entry, 'chrome-headless-shell'));
      }
    }
  }
  return found;
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    ...findPlaywrightCachedChrome(),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`No Chrome/Chromium binary found (tried: ${candidates.join(', ')}). Set CHROME_BIN.`);
}

async function stopChildGracefully(proc, timeoutMs = 2000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { proc.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

async function startStaticWebServer(distDir) {
  const port = await getFreeTcpPort();
  const rootResolved = path.resolve(distDir);
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let relPath = decodeURIComponent(reqUrl.pathname);
    if (relPath === '/') relPath = '/index.html';
    const fullPath = path.resolve(rootResolved, `.${relPath}`);
    if (!fullPath.startsWith(rootResolved + path.sep) && fullPath !== rootResolved) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(fullPath).pipe(res);
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startLocalSignalingServer() {
  const port = await getFreeTcpPort();
  const proc = spawn(process.execPath, [SIGNALING_SCRIPT], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 5000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Signaling server exited early with code ${proc.exitCode}`);
    }
    const ok = await new Promise((res) => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); res(true); });
      sock.once('error', () => { sock.destroy(); res(false); });
    });
    if (ok) { ready = true; break; }
    await sleep(40);
  }
  if (!ready) {
    await stopChildGracefully(proc);
    throw new Error(`Signaling server failed to bind 127.0.0.1:${port}`);
  }
  return {
    wsUrl: `ws://127.0.0.1:${port}`,
    close: () => stopChildGracefully(proc),
  };
}

class BrowserPeer {
  constructor(name, chromeBin, userDataDir) {
    this.name = name;
    this.chromeBin = chromeBin;
    this.userDataDir = userDataDir;
    this.proc = null;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
  }

  async launch(url) {
    const cdpPort = await getFreeTcpPort();
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--autoplay-policy=no-user-gesture-required',
      `--window-size=${WIDTH},${HEIGHT}`,
      `--user-data-dir=${this.userDataDir}`,
      `--remote-debugging-port=${cdpPort}`,
      'about:blank',
    ];
    this.proc = spawn(this.chromeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let chromeStderr = '';
    this.proc.stderr?.on('data', (chunk) => {
      if (chromeStderr.length < 4000) chromeStderr += String(chunk);
    });

    let pageTarget = null;
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        if (res.ok) {
          const list = await res.json();
          pageTarget = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (pageTarget) break;
        }
      } catch { /* retry */ }
      await sleep(100);
    }
    if (!pageTarget) {
      const detail = chromeStderr.trim() ? `: ${chromeStderr.trim().slice(-600)}` : '';
      throw new Error(`[${this.name}] Timed out waiting for CDP${detail}`);
    }

    this.ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP error: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(JSON.stringify(msg.params?.exceptionDetails || msg.params));
      }
    });

    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await this.send('Page.navigate', { url });

    await this.waitUntil(
      'Boolean(document.querySelector("#btn-play") && !document.querySelector("#btn-play").disabled)',
      45000,
      'app assets preloaded and Play button enabled'
    );
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalExpr(expression, awaitPromise = true) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`[${this.name}] eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  async waitUntil(expression, timeoutMs = 20000, label = expression) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = await this.evalExpr(expression, false);
      if (v) return v;
      await sleep(150);
    }
    const bodyText = await this.evalExpr('document.body.innerText.slice(0, 600)', false);
    throw new Error(`[${this.name}] Timeout (${timeoutMs}ms) waiting for ${label}\nVisible UI:\n${bodyText}`);
  }

  async openDrawerTab(tabName) {
    await this.evalExpr(`(() => {
      const btn = document.querySelector('button[data-drawer="${tabName}"]') || document.querySelector('button[data-tab="${tabName}"]');
      if (!btn) throw new Error('Drawer button not found: ${tabName}');
      const drawer = document.querySelector('#side-drawer');
      if (drawer && drawer.classList.contains('translate-x-full')) {
        btn.click();
      } else {
        const tabBtn = document.querySelector('button[data-tab="${tabName}"]');
        if (tabBtn) tabBtn.click();
      }
    })()`, false);
    await sleep(150);
  }

  async getEngineLogs() {
    await this.openDrawerTab('controls');
    return await this.evalExpr('document.querySelector("#engine-log-box")?.innerText || ""', false);
  }

  async measureCanvasNonBlackPct() {
    const shot = await this.send('Page.captureScreenshot', { format: 'png' });
    const img = decodePng(Buffer.from(shot.data, 'base64'));
    let nonBlack = 0;
    const total = img.width * img.height;
    for (let i = 0; i < img.rgb.length; i += 3) {
      if (img.rgb[i] > 18 || img.rgb[i + 1] > 18 || img.rgb[i + 2] > 18) nonBlack++;
    }
    return Number(((nonBlack * 100) / total).toFixed(2));
  }

  async close() {
    try { this.ws?.close(); } catch { /* ignore */ }
    await stopChildGracefully(this.proc);
  }
}

async function main() {
  const chromeBin = findChromeBinary();
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-browser-p2p-'));
  let webServer = null;
  let sigServer = null;

  try {
    let webUrl = LIVE_WEB_URL;
    if (!webUrl) {
      assert.ok(
        fs.existsSync(path.join(WEB_DIST_DIR, 'index.html')) &&
        fs.existsSync(path.join(WEB_DIST_DIR, 'doom2df.wasm')),
        `Built web/dist with doom2df.wasm not found at ${WEB_DIST_DIR}. Run 'make -f Makefile.wasm web-build' or set WEB_URL.`
      );
      webServer = await startStaticWebServer(WEB_DIST_DIR);
      webUrl = webServer.baseUrl;
    }

    let sigUrl = LIVE_SIGNALING_URL;
    if (!sigUrl) {
      sigServer = await startLocalSignalingServer();
      sigUrl = sigServer.wsUrl;
    }

    console.log(`Browser P2P E2E -> webUrl=${webUrl} signalingUrl=${sigUrl}`);

    const hostDir = path.join(tmpBase, 'chrome-host');
    const clientDir = path.join(tmpBase, 'chrome-client');
    fs.mkdirSync(hostDir, { recursive: true });
    fs.mkdirSync(clientDir, { recursive: true });

    const host = new BrowserPeer('Host', chromeBin, hostDir);
    const client = new BrowserPeer('Client', chromeBin, clientDir);

    try {
      // B1: Launch Host browser, verify preloaded assets & singleplayer Play boot
      console.log('=== [B1] Singleplayer Boot & WebGL2 Canvas Verification ===');
      await host.launch(webUrl);
      await host.evalExpr('document.querySelector("#btn-play").click()', false);
      await host.waitUntil(
        'document.querySelector("#launch-overlay")?.classList.contains("hidden")',
        25000,
        'overlay hidden after Play'
      );
      await host.waitUntil(
        '(() => { const c = document.querySelector("#d2df-canvas"); return c && c.width > 0 && c.height > 0; })()',
        15000,
        'WebGL2 canvas sized'
      );
      await host.openDrawerTab('controls');
      const spLogs = await (async () => {
        const deadline = Date.now() + 25000;
        let last = '';
        while (Date.now() < deadline) {
          last = await host.evalExpr('document.querySelector("#engine-log-box")?.innerText || ""', false);
          if (last.includes('Entering the main loop')) return last;
          await sleep(250);
        }
        return last;
      })();
      assert.ok(spLogs.includes('Entering the main loop'), `Singleplayer engine did not enter main loop:\n${spLogs.slice(-500)}`);
      await host.evalExpr('document.querySelector("#btn-close-drawer")?.click()', false);
      await sleep(600);
      const spNonBlack = await host.measureCanvasNonBlackPct();
      assert.ok(spNonBlack >= 10, `Singleplayer viewport appears blank (${spNonBlack}% non-black)`);
      console.log(`PASS [B1] Singleplayer running (nonBlack=${spNonBlack}%, logLines=${spLogs.split('\n').length})`);

      // B2: Host creates P2P (WS) room & starts live MAP01 DM server
      console.log('=== [B2] Browser A Creates Signaling Room & Hosts MAP01 ===');
      await host.openDrawerTab('network');
      await host.evalExpr('document.querySelector(\'button[data-net-mode="ws"]\').click()', false);
      await sleep(100);
      await host.evalExpr(`(() => {
        const input = document.querySelector('#net-sig-url');
        input.value = ${JSON.stringify(sigUrl)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`, false);
      await host.evalExpr('document.querySelector("#btn-start-host").click()', false);

      const roomCode = await host.waitUntil(`(() => {
        const btn = document.querySelector('#btn-copy-room');
        if (!btn) return '';
        const m = btn.textContent.match(/Code:\\s*([A-Z0-9]{4,12})/);
        return m ? m[1] : '';
      })()`, 20000, 'Host room code in UI');
      console.log(`  Host room created: ${roomCode}`);

      // B3: Client browser joins the same room over WebRTC P2P & connects into MAP01
      console.log('=== [B3] Browser B Joins Room via WebRTC DataChannel & Connects to Host ===');
      await client.launch(webUrl);
      await client.openDrawerTab('network');
      await client.evalExpr('document.querySelector(\'button[data-net-mode="ws"]\').click()', false);
      await sleep(100);
      await client.evalExpr(`(() => {
        const sigInput = document.querySelector('#net-sig-url');
        sigInput.value = ${JSON.stringify(sigUrl)};
        sigInput.dispatchEvent(new Event('input', { bubbles: true }));
        const roomInput = document.querySelector('#net-join-room');
        roomInput.value = ${JSON.stringify(roomCode)};
        roomInput.dispatchEvent(new Event('input', { bubbles: true }));
      })()`, false);
      await client.evalExpr('document.querySelector("#btn-join-ws").click()', false);

      // Verify Host sees 1 connected WebRTC peer with open DataChannel + packet traffic
      await host.waitUntil(
        'document.querySelector("#drawer-body")?.innerText.includes("open / connected")',
        30000,
        'Host WebRTC peer DataChannel open / connected'
      );
      await host.waitUntil(`(() => {
        const txt = document.querySelector("#drawer-body")?.innerText || "";
        const tx = txt.match(/TX:\\s*(\\d+)\\s*pkt/);
        const rx = txt.match(/RX:\\s*(\\d+)\\s*pkt/);
        return tx && rx && Number(tx[1]) > 0 && Number(rx[1]) > 0;
      })()`, 25000, 'Host bidirectional WebRTC ENet packets (TX > 0 and RX > 0)');

      // Verify Client engine log shows live ENet connection to 10.200.0.1:25666
      await client.waitUntil(`(() => {
        const tab = document.querySelector('button[data-tab="controls"]');
        if (tab) {
          const drawer = document.querySelector('#side-drawer');
          if (drawer && drawer.classList.contains('translate-x-full')) {
            document.querySelector('button[data-drawer="controls"]')?.click();
          } else {
            tab.click();
          }
        }
        const txt = document.querySelector('#engine-log-box')?.innerText || '';
        return txt.includes('NET: Connection successful.');
      })()`, 30000, 'Client NET: Connection successful.');

      const hostLogs = await host.getEngineLogs();
      assert.ok(
        /NET: Client .+ \[\d+\]/.test(hostLogs) || hostLogs.includes('10.200.0.2'),
        `Host did not record joined browser client:\n${hostLogs.slice(-600)}`
      );

      // Close drawers on both browsers and verify non-blank WebGL2 gameplay canvas
      await host.evalExpr('document.querySelector("#btn-close-drawer")?.click()', false);
      await client.evalExpr('document.querySelector("#btn-close-drawer")?.click()', false);
      await sleep(500);
      const hostPct = await host.measureCanvasNonBlackPct();
      const clientPct = await client.measureCanvasNonBlackPct();
      assert.ok(hostPct >= 10, `Host MP frame blank (${hostPct}%)`);
      assert.ok(clientPct >= 10, `Client MP frame blank (${clientPct}%)`);
      assert.equal(host.exceptions.length, 0, `Host uncaught exceptions: ${host.exceptions.join('; ')}`);
      assert.equal(client.exceptions.length, 0, `Client uncaught exceptions: ${client.exceptions.join('; ')}`);

      console.log(`PASS [B2/B3] Web-to-Web WebRTC P2P match live (room=${roomCode}, hostNonBlack=${hostPct}%, clientNonBlack=${clientPct}%)`);
      console.log('ALL BROWSER SINGLEPLAYER & WEBRTC P2P E2E TESTS PASSED (B1-B3)');
    } finally {
      await host.close();
      await client.close();
    }
  } finally {
    if (sigServer) await sigServer.close();
    if (webServer) await webServer.close();
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.warn(`[cleanup] Failed to remove ${tmpBase}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

main().catch((err) => {
  console.error('BROWSER P2P E2E FAILED:', err);
  process.exit(1);
});
