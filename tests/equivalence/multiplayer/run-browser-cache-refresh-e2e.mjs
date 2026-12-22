#!/usr/bin/env node
// Real headless Chromium E2E test verifying automatic full-site cache refresh on new deploy:
//   1. Serves built web/dist with version.json matching the bundle's buildId.
//   2. Registers the Service Worker, populates stale Cache API entries, an official cached asset
//      in IndexedDB (d2df_web_v1.assets), and a user save in IndexedDB (d2df_web_v1.userdata).
//   3. Updates version.json on the server to simulate a new GitHub Pages deployment.
//   4. Re-opens the site (normal navigation, NO hard reset) and asserts:
//        - Browser automatically reloads once onto ?_v=<newBuildId>
//        - All stale Cache API entries are deleted
//        - Official cached assets store is cleared (so game assets re-download fresh)
//        - User saves store (userdata) is preserved intact
//        - Stale Service Worker registration is unregistered
//        - No infinite reload loop occurs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const WEB_DIST_DIR = path.resolve(process.env.WEB_DIST_DIR || path.join(REPO_ROOT, 'web/dist'));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(cacheDir)) {
    const entries = fs
      .readdirSync(cacheDir)
      .filter((d) => /^chromium(-\w+)?-\d+$/.test(d))
      .sort((a, b) => Number(b.match(/(\d+)$/)[1]) - Number(a.match(/(\d+)$/)[1]));
    for (const d of entries) {
      for (const rel of [
        'chrome-linux/chrome',
        'chrome-linux64/chrome',
        'chrome-headless-shell-linux64/chrome-headless-shell',
      ]) {
        const full = path.join(cacheDir, d, rel);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  throw new Error('No Chrome/Chromium binary found (set CHROME_BIN).');
}

function getFreeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function startDistServer(distDir, getVersionPayload) {
  const port = await getFreeTcpPort();
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/version.json') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(getVersionPayload()));
      return;
    }
    const safePath = path.normalize(reqUrl.pathname).replace(/^(\.\.(\/|\|$))+/, '');
    let filePath = path.join(distDir, safePath === '/' ? 'index.html' : safePath);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, 'index.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

class CdpPage {
  constructor(chromeBin, userDataDir) {
    this.chromeBin = chromeBin;
    this.userDataDir = userDataDir;
    this.proc = null;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async launch() {
    const cdpPort = await getFreeTcpPort();
    this.proc = spawn(
      this.chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        `--user-data-dir=${this.userDataDir}`,
        `--remote-debugging-port=${cdpPort}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let pageTarget = null;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        if (res.ok) {
          const list = await res.json();
          pageTarget = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (pageTarget) break;
        }
      } catch {
        // retry
      }
      await sleep(100);
    }
    if (!pageTarget) throw new Error('Timed out waiting for Chrome CDP');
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
      }
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        if (typeof ServiceWorkerRegistration !== 'undefined' && ServiceWorkerRegistration.prototype.unregister) {
          const orig = ServiceWorkerRegistration.prototype.unregister;
          ServiceWorkerRegistration.prototype.unregister = function (...args) {
            try {
              const prev = Number(sessionStorage.getItem('d2df_e2e_sw_unregistered') || '0');
              sessionStorage.setItem('d2df_e2e_sw_unregistered', String(prev + 1));
            } catch { /* ignore */ }
            return orig.apply(this, args);
          };
        }
      })();`,
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, awaitPromise = true) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval failed: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  async navigate(url) {
    await this.send('Page.navigate', { url });
    await sleep(600);
  }

  async waitFor(expression, timeoutMs = 15000, label = expression) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.eval(expression, true);
        if (val) return val;
      } catch {
        // Page may be mid-navigation during automatic reload
      }
      await sleep(150);
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  async close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    const proc = this.proc;
    if (proc && proc.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 3000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try { proc.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
      });
    }
  }
}

async function main() {
  const versionPath = path.join(WEB_DIST_DIR, 'version.json');
  assert.ok(fs.existsSync(versionPath), `Missing ${versionPath} — build web/dist first`);
  const initialVersion = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
  assert.ok(initialVersion.buildId, 'version.json must contain buildId');

  const swPath = path.join(WEB_DIST_DIR, 'sw.js');
  if (fs.existsSync(swPath)) {
    const swSrc = fs.readFileSync(swPath, 'utf8');
    assert.ok(!swSrc.includes('version.json"'), 'sw.js must not precache version.json');
  }

  let currentVersion = { ...initialVersion };
  const server = await startDistServer(WEB_DIST_DIR, () => currentVersion);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-cache-refresh-'));
  const chromeBin = findChromeBinary();
  const page = new CdpPage(chromeBin, tmpDir);

  try {
    await page.launch();
    console.log(`=== [C1] Initial load on buildId=${initialVersion.buildId} ===`);
    await page.navigate(server.baseUrl);
    await page.waitFor('document.readyState === "complete"', 10000, 'initial load complete');

    // Wait for initial Service Worker registration so C2 verifies real SW unregistration
    const initialSwRegs = await page.waitFor(
      '(async () => (await navigator.serviceWorker.getRegistrations()).length)()',
      10000,
      'initial Service Worker registration'
    );
    assert.ok(initialSwRegs >= 1, `expected at least 1 SW registration before update, got ${initialSwRegs}`);
    await page.eval(`(async () => {
      const c1 = await caches.open('stale-shell-v0');
      await c1.put('/stale.js', new Response('old code'));
      const c2 = await caches.open('d2df-wasm-engine');
      await c2.put('/doom2df.wasm', new Response('old wasm'));
      await new Promise((resolve, reject) => {
        const req = indexedDB.open('d2df_web_v1', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets', { keyPath: 'path' });
          if (!db.objectStoreNames.contains('userdata')) db.createObjectStore('userdata', { keyPath: 'path' });
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['assets', 'userdata'], 'readwrite');
          tx.objectStore('assets').put({
            path: '/data/doom2d.pk3',
            sha256: 'stale-sha',
            bytes: new Uint8Array([1, 2, 3]),
            updatedAt: Date.now(),
          });
          tx.objectStore('userdata').put({
            path: '/config/dfconfig.cfg',
            bytes: new Uint8Array([65, 66, 67]),
            isCustomWad: false,
            updatedAt: Date.now(),
          });
          tx.oncomplete = () => { db.close(); resolve(true); };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
      return true;
    })()`);

    const beforeCaches = await page.eval('caches.keys()');
    assert.ok(beforeCaches.includes('stale-shell-v0'), 'expected stale cache before update');
    assert.ok(beforeCaches.includes('d2df-wasm-engine'), 'expected wasm cache before update');

    console.log('=== [C2] Flip server version.json to deployed-next-build-42 & revisit ===');
    const nextBuildId = 'deployed-next-build-42';
    currentVersion = { buildId: nextBuildId, builtAt: new Date().toISOString() };
    await page.navigate(server.baseUrl);

    await page.waitFor(
      `location.search.includes('_v=${nextBuildId}')`,
      15000,
      'automatic reload onto ?_v=deployed-next-build-42'
    );
    await page.waitFor('document.readyState === "complete"', 10000, 'reloaded page complete');

    // Allow any async post-reload work to settle and verify no infinite reload loop
    await sleep(1200);
    const state = await page.eval(`(async () => {
      const cacheKeys = await caches.keys();
      const swRegs = 'serviceWorker' in navigator ? (await navigator.serviceWorker.getRegistrations()).length : 0;
      const guard = sessionStorage.getItem('d2df_reloaded_for_build');
      const idbState = await new Promise((resolve, reject) => {
        const req = indexedDB.open('d2df_web_v1', 1);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['assets', 'userdata'], 'readonly');
          const aReq = tx.objectStore('assets').getAllKeys();
          const uReq = tx.objectStore('userdata').getAllKeys();
          tx.oncomplete = () => {
            db.close();
            resolve({ assets: aReq.result, userdata: uReq.result });
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
      const swUnregisteredCount = Number(sessionStorage.getItem('d2df_e2e_sw_unregistered') || '0');
      return { href: location.href, cacheKeys, swRegs, swUnregisteredCount, guard, idbState };
    })()`);

    console.log('Post-refresh state:', JSON.stringify(state));
    assert.ok(!state.cacheKeys.includes('stale-shell-v0'), 'stale-shell-v0 must be purged');
    assert.ok(!state.cacheKeys.includes('d2df-wasm-engine'), 'd2df-wasm-engine must be purged');
    assert.ok(
      !state.idbState.assets.includes('/data/doom2d.pk3'),
      'planted stale official asset (/data/doom2d.pk3) must be cleared on deploy'
    );
    assert.deepEqual(
      state.idbState.userdata,
      ['/config/dfconfig.cfg'],
      'user saves in userdata must be preserved across site updates'
    );
    assert.ok(
      state.swUnregisteredCount >= 1,
      `stale Service Worker registration must be unregistered before reload (got ${state.swUnregisteredCount})`
    );
    // Note: after reload, the fresh page re-registers sw.js, so state.swRegs may be 1 again.
    assert.ok(state.swRegs <= 1, `expected at most 1 freshly registered SW after reload, got ${state.swRegs}`);
    assert.equal(state.guard, nextBuildId, 'sessionStorage reload guard must be set');
    assert.ok(state.href.includes(`_v=${nextBuildId}`), 'reload URL must carry cache-bust param');

    console.log('=== [C3] Restore matching version.json & verify _v param is stripped ===');
    currentVersion = { ...initialVersion };
    await page.navigate(state.href);
    await page.waitFor(
      `!location.search.includes('_v=')`,
      10000,
      '_v param stripped once running matching buildId'
    );
    console.log('PASS: Automatic full-site cache refresh E2E passed!');
  } finally {
    await page.close();
    await server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ignore temp cleanup */ }
  }
}

main().catch((err) => {
  console.error('CACHE REFRESH E2E FAILED:', err);
  process.exit(1);
});
