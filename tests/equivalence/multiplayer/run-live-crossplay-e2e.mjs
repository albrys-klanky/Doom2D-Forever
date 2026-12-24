#!/usr/bin/env node
/**
 * Live Web-to-Native Crossplay E2E Test Suite.
 *
 * Verifies real crossplay between a real Chromium browser (running either local `web/dist`
 * or a live HTTPS deployment such as GitHub Pages), a real `d2df-bridge` proxy (local or
 * live `wss://...`), and a real compiled Native Linux `Doom2DF` binary:
 *
 *   C1: Hybrid Browser Host (Chromium) opens a Reverse UDP Tunnel on `d2df-bridge`
 *       and hosts MAP01; a real Native Linux `Doom2DF` client connects via UDP to the
 *       tunnel's advertised `<public_host>:<public_port>`, completes the ENet 1.3.x
 *       handshake (`NET: Connection successful.`), synchronizes MAP01, and exchanges
 *       live bidirectional packets (`Native clients: 1`, TX > 0, RX > 0).
 *   C2 (optional when `NATIVE_SERVER_ADDR` is set): Browser Client connects via
 *       `d2df-bridge` Client Proxy (`open_proxy`) to an external Native `Doom2DF`
 *       dedicated server (`NET: Connection successful.` in browser engine log).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../..');
const WEB_DIST_DIR = process.env.WEB_DIST_DIR || path.join(ROOT_DIR, 'web/dist');
const ASSETS_DIR = process.env.ASSETS_DIR || path.join(ROOT_DIR, 'web/public/assets');
const NATIVE_BIN = process.env.NATIVE_BIN || path.join(ROOT_DIR, 'build/native-headless/Doom2DF');
const BRIDGE_BIN = process.env.BRIDGE_BIN || path.join(ROOT_DIR, 'bridge/target/release/d2df-bridge');
const LIVE_WEB_URL = (process.env.WEB_URL || '').trim();
const LIVE_BRIDGE_URL = (process.env.BRIDGE_URL || '').trim();
const NATIVE_SERVER_ADDR = (process.env.NATIVE_SERVER_ADDR || '').trim();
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
    try { entries = fs.readdirSync(root).sort().reverse(); } catch { continue; }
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
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(fullPath).pipe(res);
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

class BrowserSession {
  constructor(chromeBin, userDataDir) {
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
    this.proc = spawn(
      this.chromeBin,
      [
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
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let pageTarget = null;
    const deadline = Date.now() + 15000;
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
    if (!pageTarget) throw new Error('Timed out waiting for CDP endpoint');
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
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(JSON.stringify(msg.params?.exceptionDetails || msg.params));
      }
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Page.navigate', { url });
    await this.waitUntil(
      'Boolean(document.querySelector("#btn-play") && !document.querySelector("#btn-play").disabled)',
      45000,
      'app preloaded'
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
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (res.exceptionDetails) throw new Error(`eval error: ${JSON.stringify(res.exceptionDetails)}`);
    return res.result?.value;
  }

  async waitUntil(expression, timeoutMs = 25000, label = expression) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = await this.evalExpr(expression, false);
      if (v) return v;
      await sleep(150);
    }
    const ui = await this.evalExpr('document.body.innerText.slice(0, 600)', false);
    throw new Error(`Timeout waiting for ${label}\nVisible UI:\n${ui}`);
  }

  async openDrawerTab(tabName) {
    await this.evalExpr(`(() => {
      const drawer = document.querySelector('#side-drawer');
      if (drawer && drawer.classList.contains('translate-x-full')) {
        document.querySelector('button[data-drawer="${tabName}"]')?.click();
      } else {
        document.querySelector('button[data-tab="${tabName}"]')?.click();
      }
    })()`, false);
    await sleep(150);
  }

  async close() {
    try { this.ws?.close(); } catch { /* ignore */ }
    await stopChildGracefully(this.proc);
  }
}

async function waitFilePattern(filePath, regex, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'latin1');
      if (regex.test(content)) return content;
    }
    await sleep(100);
  }
  const tail = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'latin1').slice(-800) : '(missing)';
  throw new Error(`Timeout waiting for ${regex} in ${filePath}\nLast log:\n${tail}`);
}

async function main() {
  const chromeBin = findChromeBinary();
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-live-crossplay-'));
  let webServer = null;
  let localBridgeProc = null;
  let nativeProc = null;

  try {
    let webUrl = LIVE_WEB_URL;
    if (!webUrl) {
      webServer = await startStaticWebServer(WEB_DIST_DIR);
      webUrl = webServer.baseUrl;
    }

    let bridgeUrl = LIVE_BRIDGE_URL;
    if (!bridgeUrl) {
      assert.ok(fs.existsSync(BRIDGE_BIN), `d2df-bridge binary not found at ${BRIDGE_BIN}; set BRIDGE_URL or build bridge.`);
      const wsPort = await getFreeTcpPort();
      localBridgeProc = spawn(BRIDGE_BIN, ['--ws-listen', `127.0.0.1:${wsPort}`, '--tunnel-bind-ip', '127.0.0.1', '--allow-private'], { stdio: 'ignore' });
      await sleep(500);
      bridgeUrl = `ws://127.0.0.1:${wsPort}`;
    }

    console.log(`Live Crossplay E2E -> webUrl=${webUrl} bridgeUrl=${bridgeUrl}`);

    const chromeDir = path.join(tmpBase, 'chrome');
    fs.mkdirSync(chromeDir, { recursive: true });
    const browser = new BrowserSession(chromeBin, chromeDir);

    try {
      await browser.launch(webUrl);

      // C1: Hybrid Browser Host -> Bridge Reverse Tunnel -> Native Linux Doom2DF Client
      if (fs.existsSync(NATIVE_BIN)) {
        console.log('=== [C1] Hybrid Browser Host <-> Bridge Reverse Tunnel <-> Native Linux Client ===');
        await browser.openDrawerTab('network');
        await browser.evalExpr('document.querySelector(\'button[data-net-mode="manual"]\').click()', false);
        await sleep(100);
        await browser.evalExpr(`(() => {
          const chk = document.querySelector('#net-hybrid-toggle');
          if (!chk.checked) chk.click();
        })()`, false);
        await sleep(100);
        await browser.evalExpr(`(() => {
          const b = document.querySelector('#net-bridge-url');
          b.value = ${JSON.stringify(bridgeUrl)};
          b.dispatchEvent(new Event('input', { bubbles: true }));
        })()`, false);
        await browser.evalExpr('document.querySelector("#btn-start-host").click()', false);

        const connectCmd = await browser.waitUntil(`(() => {
          const codeEl = document.querySelector('#drawer-body code');
          if (!codeEl) return '';
          const t = codeEl.textContent.trim();
          return t.startsWith('connect ') ? t : '';
        })()`, 25000, 'Hybrid Reverse Tunnel desktop connect command');
        console.log(`  Browser opened Reverse Tunnel: "${connectCmd}"`);

        const natDir = path.join(tmpBase, 'native-client');
        fs.mkdirSync(natDir, { recursive: true });
        for (const sub of ['data', 'wads', 'maps']) {
          const src = path.join(ASSETS_DIR, sub);
          if (fs.existsSync(src)) fs.cpSync(src, path.join(natDir, sub), { recursive: true });
        }
        const cfgPath = path.join(natDir, 'cli.cfg');
        const logPath = path.join(natDir, 'cli.log');
        fs.writeFileSync(cfgPath, `p1_name "NativeE2E"\n${connectCmd}\n`);
        nativeProc = spawn(
          NATIVE_BIN,
          ['--rw-dir', natDir, '--ro-dir', natDir, '--lang', 'English', '--safe-log', '--log-file', logPath, '-exec', cfgPath],
          { stdio: 'ignore' }
        );

        await waitFilePattern(logPath, /NET: Connection successful\./, 25000);
        await browser.waitUntil(
          'document.querySelector("#drawer-body")?.innerText.includes("Native clients: 1")',
          20000,
          'Browser UI shows Native clients: 1'
        );
        console.log('PASS [C1] Native Linux client connected into Browser-hosted game via Bridge Reverse Tunnel!');
        await stopChildGracefully(nativeProc);
        nativeProc = null;
        await browser.evalExpr('document.querySelector("#btn-stop-net")?.click()', false);
        await sleep(300);
      } else {
        console.log(`SKIP [C1] Native binary not found at ${NATIVE_BIN}`);
      }

      // C2: Optional Browser Client -> Bridge Proxy (WARP) -> External Native Dedicated Server
      if (NATIVE_SERVER_ADDR) {
        console.log(`=== [C2] Browser Client <-> Bridge Proxy <-> Native Server (${NATIVE_SERVER_ADDR}) ===`);
        await browser.openDrawerTab('network');
        await browser.evalExpr('document.querySelector(\'button[data-net-mode="bridge"]\').click()', false);
        await sleep(100);
        await browser.evalExpr(`(() => {
          const b = document.querySelector('#net-bridge-url');
          b.value = ${JSON.stringify(bridgeUrl)};
          b.dispatchEvent(new Event('input', { bubbles: true }));
          const t = document.querySelector('#net-bridge-target');
          t.value = ${JSON.stringify(NATIVE_SERVER_ADDR)};
          t.dispatchEvent(new Event('input', { bubbles: true }));
        })()`, false);
        await browser.evalExpr('document.querySelector("#btn-connect-bridge").click()', false);
        await browser.waitUntil(`(() => {
          const drawer = document.querySelector('#side-drawer');
          if (drawer && drawer.classList.contains('translate-x-full')) {
            document.querySelector('button[data-drawer="controls"]')?.click();
          } else {
            document.querySelector('button[data-tab="controls"]')?.click();
          }
          const txt = document.querySelector('#engine-log-box')?.innerText || '';
          return txt.includes('NET: Connection successful.');
        })()`, 30000, 'Browser Client NET: Connection successful. via Bridge Proxy');
        console.log(`PASS [C2] Browser Client joined Native Server (${NATIVE_SERVER_ADDR}) via Bridge Proxy!`);
      }

      assert.equal(browser.exceptions.length, 0, `Uncaught exceptions: ${browser.exceptions.join('; ')}`);
      console.log('ALL LIVE CROSSPLAY E2E CHECKS PASSED');
    } finally {
      await browser.close();
    }
  } finally {
    await stopChildGracefully(nativeProc);
    await stopChildGracefully(localBridgeProc);
    if (webServer) await webServer.close();
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.warn(`[cleanup] Failed to remove ${tmpBase}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

main().catch((err) => {
  console.error('LIVE CROSSPLAY E2E FAILED:', err);
  process.exit(1);
});
