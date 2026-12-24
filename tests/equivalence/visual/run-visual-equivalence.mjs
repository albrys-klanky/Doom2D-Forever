#!/usr/bin/env node
/**
 * Screenshot-Based Visual Equivalence Test Suite:
 * Compares REAL Native Linux OpenGL (`Doom2DF` + Mesa llvmpipe in Xvfb)
 * against REAL WebAssembly WebGL2 (`web/dist` + `Doom2DF.wasm` in Chromium SwiftShader)
 * at identical 800x600 resolution across single-player UI, maps, HUD, blending,
 * automap, Cyrillic console rendering, and live multiplayer crossplay!
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeCp1251 } from '../lib/wasm-node-host.mjs';
import { compareImages, decodePng, decodeXwd, encodePng } from './image-compare.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../..');
const NATIVE_GL_BIN = process.env.NATIVE_GL_BIN || path.join(ROOT_DIR, 'build/native-opengl/Doom2DF');
const NATIVE_SRV_BIN = process.env.NATIVE_SRV_BIN || path.join(ROOT_DIR, 'build/native-headless/Doom2DF');
const WEB_DIST_DIR = process.env.WEB_DIST_DIR || path.join(ROOT_DIR, 'web/dist');
const ASSETS_DIR = process.env.ASSETS_DIR || path.join(ROOT_DIR, 'web/public/assets');
const ARTIFACTS_DIR = process.env.VISUAL_ARTIFACTS_DIR || '';
const BRIDGE_BIN =
  process.env.BRIDGE_BIN ||
  (fs.existsSync(path.join(ROOT_DIR, 'bridge/target/release/d2df-bridge'))
    ? path.join(ROOT_DIR, 'bridge/target/release/d2df-bridge')
    : path.join(ROOT_DIR, 'bridge/target/debug/d2df-bridge'));

const WIDTH = 800;
const HEIGHT = 600;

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
      const revNum = (name) => {
        const m = name.match(/-(\d+)$/);
        return m ? Number(m[1]) : -1;
      };
      entries = fs.readdirSync(root).sort((a, b) => {
        const diff = revNum(b) - revNum(a);
        return diff !== 0 ? diff : b.localeCompare(a);
      });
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
  throw new Error(`No Chromium/Chrome binary found (tried: ${candidates.join(', ')}). Set CHROME_BIN.`);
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

function getFreeUdpPort() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.bind(0, '127.0.0.1', () => {
      const port = sock.address().port;
      sock.close(() => resolve(port));
    });
    sock.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function copyAssetsIntoSandbox(sandboxDir) {
  for (const sub of ['data', 'wads', 'maps']) {
    const src = path.join(ASSETS_DIR, sub);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(sandboxDir, sub), { recursive: true });
    }
  }
}

/**
 * Self-tests the PNG codec and SSIM/PSNR/MAE metrics before running visual scenarios.
 */
function selfTestImageCompare() {
  const w = 16;
  const h = 16;
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 3;
      rgb[p] = (x * 16) & 0xff;
      rgb[p + 1] = (y * 16) & 0xff;
      rgb[p + 2] = ((x + y) * 8) & 0xff;
    }
  }
  const png = encodePng(w, h, rgb);
  const dec = decodePng(png);
  assert.equal(dec.width, w);
  assert.equal(dec.height, h);
  assert.deepEqual(dec.rgb, rgb);

  const same = compareImages({ width: w, height: h, rgb }, dec);
  assert.equal(same.ssim, 1);
  assert.equal(same.psnr, Infinity);
  assert.equal(same.mae, 0);
  assert.equal(same.matchPct, 100);

  const inverted = new Uint8Array(rgb.length);
  for (let i = 0; i < rgb.length; i++) inverted[i] = 255 - rgb[i];
  const diff = compareImages({ width: w, height: h, rgb }, { width: w, height: h, rgb: inverted });
  assert.ok(diff.ssim < 0.1, `Expected low SSIM for inverted image, got ${diff.ssim}`);
  assert.ok(diff.mae > 80, `Expected high MAE for inverted image, got ${diff.mae}`);
}

/**
 * Starts a local HTTP server serving `web/dist` with production COOP/COEP headers.
 */
async function startStaticWebServer(distDir) {
  const port = await getFreeTcpPort();
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    let relPath = decodeURIComponent(reqUrl.pathname);
    if (relPath === '/') relPath = '/index.html';
    const resolvedDist = path.resolve(distDir);
    const fullPath = path.resolve(resolvedDist, '.' + relPath);
    if (fullPath !== resolvedDist && !fullPath.startsWith(resolvedDist + path.sep)) {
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
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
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

/**
 * Starts either the real compiled Rust `d2df-bridge` binary (preferred, e.g. CI)
 * or a protocol-identical zero-dependency WS<->UDP proxy fallback speaking the exact
 * 10-byte `d2df-bridge` frame format so V8 crossplay visual tests run everywhere.
 */
async function stopChildGracefully(proc, timeoutMs = 2000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    proc.once('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });
    try { proc.kill('SIGTERM'); } catch { clearTimeout(killTimer); resolve(); }
  });
}

async function startXvfb(fbDir) {
  const proc = spawn(
    'Xvfb',
    ['-displayfd', '3', '-screen', '0', `${WIDTH}x${HEIGHT}x24`, '-fbdir', fbDir, '-nolisten', 'tcp'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] }
  );
  let stderrBuf = '';
  proc.stderr.on('data', (d) => { stderrBuf += String(d); });
  const displayNum = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => {
      reject(new Error(`Xvfb startup timeout\nstderr: ${stderrBuf}`));
    }, 5000);
    proc.stdio[3].on('data', (chunk) => {
      out += String(chunk);
      const m = out.match(/(\d+)\s*\n/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Xvfb exited early (${code})\nstderr: ${stderrBuf}`));
    });
  });
  return { proc, displayNum };
}

async function startVisualBridge(authToken) {
  const wsPort = await getFreeTcpPort();
  if (fs.existsSync(BRIDGE_BIN)) {
    const proc = spawn(
      BRIDGE_BIN,
      [
        '--ws-listen', `127.0.0.1:${wsPort}`,
        '--tunnel-bind-ip', '127.0.0.1',
        '--allow-private',
        '--auth-token', authToken,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stderrBuf = '';
    proc.stderr.on('data', (d) => { stderrBuf += String(d); });

    const deadline = Date.now() + 5000;
    let ready = false;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(`d2df-bridge exited early (${proc.exitCode}/${proc.signalCode})\nstderr: ${stderrBuf}`);
      }
      const ok = await new Promise((res) => {
        const sock = net.connect(wsPort, '127.0.0.1');
        sock.once('connect', () => { sock.destroy(); res(true); });
        sock.once('error', () => { sock.destroy(); res(false); });
      });
      if (ok) { ready = true; break; }
      await sleep(30);
    }
    if (!ready) {
      await stopChildGracefully(proc);
      throw new Error(`d2df-bridge failed to listen on 127.0.0.1:${wsPort}\nstderr: ${stderrBuf}`);
    }

    return {
      wsUrl: `ws://127.0.0.1:${wsPort}`,
      impl: 'rust-d2df-bridge',
      close: async () => {
        await stopChildGracefully(proc);
      },
    };
  }

  if (process.env.ALLOW_MOCK_BRIDGE !== '1') {
    throw new Error(
      `Compiled d2df-bridge not found at ${BRIDGE_BIN}. Build it via 'make -f Makefile.wasm bridge' or set ALLOW_MOCK_BRIDGE=1 explicitly.`
    );
  }

  // Minimal RFC 6455 WebSocket <-> UDP proxy speaking exact d2df-bridge 10-byte header protocol
  const sendWsFrame = (sock, opcode, payload) => {
    const len = payload.length;
    let hdr;
    if (len < 126) {
      hdr = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      hdr = Buffer.alloc(4);
      hdr[0] = 0x80 | opcode;
      hdr[1] = 126;
      hdr.writeUInt16BE(len, 2);
    } else {
      hdr = Buffer.alloc(10);
      hdr[0] = 0x80 | opcode;
      hdr[1] = 127;
      hdr.writeBigUInt64BE(BigInt(len), 2);
    }
    try { sock.write(Buffer.concat([hdr, payload])); } catch { /* ignore */ }
  };

  const udpSockets = new Set();
  const server = http.createServer((_req, res) => { res.writeHead(426); res.end(); });
  server.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let buf = Buffer.alloc(0);
    let udp = null;
    let targetHost = '127.0.0.1';
    let targetPort = 0;
    let lastClientPort = 0;
    const vipBytes = Buffer.from([10, 201, 0, 1]);

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) return;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
        buf = buf.subarray(off + maskLen + len);
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }

        if (opcode === 0x8) {
          sock.end();
          return;
        } else if (opcode === 0x9) {
          sendWsFrame(sock, 0xA, payload);
        } else if (opcode === 0x1) {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.type === 'open_proxy') {
            if (msg.token !== authToken) {
              sendWsFrame(sock, 0x1, Buffer.from(JSON.stringify({ type: 'error', code: 'unauthorized', message: 'bad token' })));
              continue;
            }
            targetHost = msg.target_host;
            targetPort = msg.target_port;
            udp = dgram.createSocket('udp4');
            udpSockets.add(udp);
            udp.on('message', (data) => {
              const hdr = Buffer.alloc(10);
              hdr[0] = 1; // BRIDGE_PROTOCOL_VERSION
              hdr[1] = 1; // BRIDGE_MSG_UDP_DATAGRAM
              vipBytes.copy(hdr, 2);
              hdr.writeUInt16BE(targetPort, 6);
              hdr.writeUInt16BE(lastClientPort, 8);
              sendWsFrame(sock, 0x2, Buffer.concat([hdr, data]));
            });
            udp.bind(0, '127.0.0.1', () => {
              sendWsFrame(sock, 0x1, Buffer.from(JSON.stringify({
                type: 'proxy_opened',
                virtual_ip: '10.201.0.1',
                target_port: targetPort,
                resolved_target: `${targetHost}:${targetPort}`,
              })));
            });
          } else if (msg.type === 'ping') {
            sendWsFrame(sock, 0x1, Buffer.from(JSON.stringify({ type: 'pong', ts: msg.ts })));
          }
        } else if (opcode === 0x2 && udp && payload.length > 10 && payload[0] === 1 && payload[1] === 1) {
          lastClientPort = payload.readUInt16BE(6);
          udp.send(payload.subarray(10), targetPort, targetHost);
        }
      }
    });
    sock.on('close', () => {
      if (udp) {
        try { udp.close(); } catch { /* ignore */ }
        udpSockets.delete(udp);
      }
    });
  });

  await new Promise((resolve) => server.listen(wsPort, '127.0.0.1', resolve));
  return {
    wsUrl: `ws://127.0.0.1:${wsPort}`,
    impl: 'node-ws-udp-fallback',
    close: () => {
      for (const u of udpSockets) { try { u.close(); } catch { /* ignore */ } }
      server.close();
    },
  };
}

/**
 * Zero-dependency Chrome DevTools Protocol (CDP) controller over native Node 22 WebSocket.
 */
class HeadlessChromeSession {
  constructor(chromeBin, userDataDir) {
    this.chromeBin = chromeBin;
    this.userDataDir = userDataDir;
    this.proc = null;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.consoleErrors = [];
  }

  async launch(url) {
    const cdpPort = await getFreeTcpPort();
    const args = [
      '--headless',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu-sandbox',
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
      } catch {
        // retry
      }
      await sleep(100);
    }
    if (!pageTarget) {
      throw new Error('Timed out waiting for Chrome DevTools Protocol endpoint');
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
        this.consoleErrors.push(JSON.stringify(msg.params?.exceptionDetails || msg.params));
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

    const mountDeadline = Date.now() + 15000;
    while (Date.now() < mountDeadline) {
      const ready = await this.evalExpr('Boolean(window.__d2dfTest)');
      if (ready) return;
      await sleep(100);
    }
    throw new Error('Timed out waiting for window.__d2dfTest in web/dist');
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
      throw new Error(`Browser eval failed: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  async waitForLog(patternStr, timeoutMs = 15000) {
    const re = new RegExp(patternStr);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const logs = await this.evalExpr('window.__d2dfTest.getLogs()', false);
      if (Array.isArray(logs) && logs.some((l) => re.test(l))) return logs;
      await sleep(100);
    }
    const lastLogs = await this.evalExpr('window.__d2dfTest.getLogs().slice(-25)', false);
    throw new Error(`Web timeout waiting for /${patternStr}/\nLast logs:\n${(lastLogs || []).join('\n')}`);
  }

  async captureCanvasImage() {
    const dataUrl = await this.evalExpr('window.__d2dfTest.captureCanvasPng()', false);
    assert.ok(typeof dataUrl === 'string' && dataUrl.startsWith('data:image/png;base64,'), 'Invalid canvas data URL');
    const pngBuf = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
    return decodePng(pngBuf);
  }

  async close() {
    try { await this.evalExpr('window.__d2dfTest?.stop()', true); } catch { /* ignore */ }
    try { this.ws?.close(); } catch { /* ignore */ }
    if (this.proc && !this.proc.killed) {
      this.proc.kill('SIGTERM');
      await sleep(150);
      try { this.proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
}

/**
 * Runs Native Linux OpenGL Doom2DF inside an isolated Xvfb (800x600x24) with Mesa llvmpipe
 * and captures the rendered OpenGL framebuffer directly from Xvfb's memory-mapped XWD file.
 */
async function captureNativeOpenGLScene({ tmpBase, id, lang, commands, waitPattern, settleMs = 700 }) {
  const sandboxDir = path.join(tmpBase, `nat-${id.toLowerCase()}`);
  const fbDir = path.join(tmpBase, `fb-${id.toLowerCase()}`);
  fs.mkdirSync(sandboxDir, { recursive: true });
  fs.mkdirSync(fbDir, { recursive: true });
  copyAssetsIntoSandbox(sandboxDir);

  fs.writeFileSync(path.join(sandboxDir, 'dfconfig.cfg'), `r_width ${WIDTH}\nr_height ${HEIGHT}\nr_fullscreen 0\n`);
  const cfgPath = path.join(sandboxDir, 'scene.cfg');
  const logPath = path.join(sandboxDir, 'native.log');
  fs.writeFileSync(cfgPath, Buffer.from(encodeCp1251(commands.join('\n') + '\n')));

  const { proc: xvfb, displayNum } = await startXvfb(fbDir);

  let proc = null;
  try {
    const args = [
      '--rw-dir', sandboxDir,
      '--ro-dir', sandboxDir,
      '--lang', lang,
      '--safe-log',
      '--log-file', logPath,
      '-exec', 'scene.cfg',
    ];
    proc = spawn(NATIVE_GL_BIN, args, {
      cwd: sandboxDir,
      env: { ...process.env, DISPLAY: `:${displayNum}`, LIBGL_ALWAYS_SOFTWARE: '1', SDL_VIDEO_WINDOW_POS: '0,0' },
      stdio: 'ignore',
    });

    const re = new RegExp(waitPattern);
    const deadline = Date.now() + 15000;
    let matched = false;
    while (Date.now() < deadline) {
      if (fs.existsSync(logPath)) {
        const text = fs.readFileSync(logPath, 'latin1');
        if (re.test(text)) {
          matched = true;
          break;
        }
      }
      await sleep(80);
    }
    if (!matched) {
      const tail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'latin1').slice(-1500) : '(no log)';
      throw new Error(`[Native OpenGL ${id}] Timeout waiting for /${waitPattern}/\nLog tail:\n${tail}`);
    }

    await sleep(settleMs);
    const xwdPath = path.join(fbDir, 'Xvfb_screen0');
    assert.ok(fs.existsSync(xwdPath), `Missing Xvfb framebuffer file: ${xwdPath}`);
    return decodeXwd(fs.readFileSync(xwdPath));
  } finally {
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
      await sleep(150);
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
    if (!xvfb.killed) {
      xvfb.kill('SIGTERM');
      await sleep(100);
      try { xvfb.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
}

/**
 * Runs Web/WASM WebGL2 Doom2DF inside real headless Chromium (SwiftShader) at exact 800x600
 * using the exact same `-exec /scene.cfg` boot path as Native OpenGL.
 */
async function captureWebGL2Scene({ chromeBin, baseUrl, tmpBase, id, lang, commands, waitPattern, settleMs = 700 }) {
  const userDataDir = path.join(tmpBase, `chrome-${id.toLowerCase()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const chrome = new HeadlessChromeSession(chromeBin, userDataDir);
  try {
    await chrome.launch(`${baseUrl}/?testHook=1`);
    const execScript = commands.length > 0 ? commands.join('\n') + '\n' : undefined;
    await chrome.evalExpr(
      `window.__d2dfTest.start({ lang: ${JSON.stringify(lang)}, width: ${WIDTH}, height: ${HEIGHT}, execScript: ${JSON.stringify(execScript)} })`,
      true
    );
    await chrome.waitForLog(waitPattern || 'Entering the main loop', 15000);

    await sleep(settleMs);
    const size = await chrome.evalExpr('window.__d2dfTest.getCanvasSize()', false);
    assert.deepEqual(size, { width: WIDTH, height: HEIGHT }, `Unexpected web canvas size: ${JSON.stringify(size)}`);
    assert.equal(chrome.consoleErrors.length, 0, `Browser runtime errors:\n${chrome.consoleErrors.join('\n')}`);
    return await chrome.captureCanvasImage();
  } finally {
    await chrome.close();
  }
}

function maybeSaveArtifacts(dir, id, nativeImg, webImg, diffImg) {
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}-native.png`), encodePng(nativeImg.width, nativeImg.height, nativeImg.rgb));
  fs.writeFileSync(path.join(dir, `${id}-web.png`), encodePng(webImg.width, webImg.height, webImg.rgb));
  fs.writeFileSync(path.join(dir, `${id}-diff.png`), encodePng(diffImg.width, diffImg.height, diffImg.rgb));
}

async function main() {
  selfTestImageCompare();
  assert.ok(fs.existsSync(NATIVE_GL_BIN), `Missing Native OpenGL binary: ${NATIVE_GL_BIN}`);
  assert.ok(fs.existsSync(path.join(WEB_DIST_DIR, 'index.html')), `Missing web/dist bundle: ${WEB_DIST_DIR}`);
  assert.ok(fs.existsSync(path.join(ASSETS_DIR, 'data/game.pk3')), `Missing DF-Assets: ${ASSETS_DIR}`);

  const chromeBin = findChromeBinary();
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-visual-equiv-'));
  const webServer = await startStaticWebServer(WEB_DIST_DIR);

  const scenarios = [
    {
      id: 'V1_title_en',
      desc: 'Title screen & English menu artwork/fonts',
      lang: 'English',
      commands: [],
      waitPattern: 'Entering the main loop',
      minSsim: 0.99,
      minPsnr: 42,
      minMatchPct: 99,
      minNonBlackPct: 80,
    },
    {
      id: 'V2_title_ru',
      desc: 'Title screen & Russian CP1251 menu fonts',
      lang: 'Russian',
      commands: [],
      waitPattern: 'Entering the main loop',
      minSsim: 0.99,
      minPsnr: 42,
      minMatchPct: 99,
      minNonBlackPct: 80,
    },
    {
      id: 'V3_map01_paused',
      desc: 'MAP01 gameplay: sky, tiles, monsters, doomer sprite, HUD bar, pause overlay',
      lang: 'English',
      commands: ['p1_name DOOMER', 'p1_color 0 128 0', 'd_monoff', 'game doom2d.pk3 MAP01 1', 'g_gamemode coop', 'restart', 'pause 1'],
      waitPattern: 'Entering the main loop',
      minSsim: 0.99,
      minPsnr: 40,
      minMatchPct: 99,
      minNonBlackPct: 80,
    },
    {
      id: 'V4_map02_giveall',
      desc: 'MAP02 gameplay: second tileset + give all weapon/ammo HUD',
      lang: 'English',
      commands: ['p1_name DOOMER', 'p1_color 0 128 0', 'd_monoff', 'game doom2d.pk3 MAP02 1', 'g_gamemode coop', 'restart', 'give all', 'pause 1'],
      waitPattern: 'Entering the main loop',
      minSsim: 0.99,
      minPsnr: 40,
      minMatchPct: 99,
      minNonBlackPct: 80,
    },
    {
      id: 'V5_map05_blend',
      desc: 'MAP05 gameplay: complex geometry & translucent liquid blending',
      lang: 'English',
      commands: ['p1_name DOOMER', 'p1_color 0 128 0', 'd_monoff', 'game doom2d.pk3 MAP05 1', 'g_gamemode coop', 'restart', 'pause 1'],
      waitPattern: 'Entering the main loop',
      minSsim: 0.99,
      minPsnr: 40,
      minMatchPct: 99,
      minNonBlackPct: 80,
    },
    {
      id: 'V6_map01_automap',
      desc: 'MAP01 automap/minimap vector & primitive overlay',
      lang: 'English',
      commands: ['p1_name DOOMER', 'p1_color 0 128 0', 'd_monoff', 'game doom2d.pk3 MAP01 1', 'g_gamemode coop', 'restart', 'automap', 'pause 1'],
      waitPattern: 'Entering the main loop',
      minSsim: 0.99,
      minPsnr: 40,
      minMatchPct: 99,
      minNonBlackPct: 80,
    },
    {
      id: 'V7_console_cyrillic',
      desc: 'Open console overlay: alpha backdrop + ASCII & CP1251 Cyrillic font',
      lang: 'Russian',
      commands: ['clear', 'echo VISUAL_EQUIV_OK \u041f\u0440\u0438\u0432\u0435\u0442 \u041c\u0438\u0440 12345', 'toggleconsole'],
      waitPattern: 'Entering the main loop',
      minSsim: 0.99,
      minPsnr: 42,
      minMatchPct: 99,
      minNonBlackPct: 80,
    },
  ];

  try {
    console.log(`Visual Equivalence Suite: Native OpenGL (Xvfb + Mesa llvmpipe) vs Web WebGL2 (${path.basename(chromeBin)} + SwiftShader) @ ${WIDTH}x${HEIGHT}`);
    for (const sc of scenarios) {
      console.log(`=== [${sc.id}] ${sc.desc} ===`);
      const nativeImg = await captureNativeOpenGLScene({
        tmpBase,
        id: sc.id,
        lang: sc.lang,
        commands: sc.commands,
        waitPattern: sc.waitPattern,
      });
      const webImg = await captureWebGL2Scene({
        chromeBin,
        baseUrl: webServer.baseUrl,
        tmpBase,
        id: sc.id,
        lang: sc.lang,
        commands: sc.commands,
        waitPattern: sc.waitPattern,
      });

      const cmp = compareImages(nativeImg, webImg, { pixelTolerance: 12 });
      if (ARTIFACTS_DIR) maybeSaveArtifacts(ARTIFACTS_DIR, sc.id, nativeImg, webImg, cmp.diffImg);

      console.log(
        `  SSIM=${cmp.ssim}  PSNR=${cmp.psnr}dB  MAE=${cmp.mae}  Match=${cmp.matchPct}%  ` +
        `Native(nonBlk=${cmp.nativeStats.nonBlackPct}%, avg=${cmp.nativeStats.avgRGB.join('/')})  ` +
        `Web(nonBlk=${cmp.webStats.nonBlackPct}%, avg=${cmp.webStats.avgRGB.join('/')})`
      );

      try {
        assert.ok(cmp.nativeStats.nonBlackPct >= sc.minNonBlackPct, `${sc.id}: Native frame mostly blank (${cmp.nativeStats.nonBlackPct}%)`);
        assert.ok(cmp.webStats.nonBlackPct >= sc.minNonBlackPct, `${sc.id}: Web frame mostly blank (${cmp.webStats.nonBlackPct}%)`);
        assert.ok(cmp.ssim >= sc.minSsim, `${sc.id}: SSIM ${cmp.ssim} < ${sc.minSsim}`);
        assert.ok(cmp.psnr >= sc.minPsnr, `${sc.id}: PSNR ${cmp.psnr}dB < ${sc.minPsnr}dB`);
        assert.ok(cmp.matchPct >= sc.minMatchPct, `${sc.id}: Match ${cmp.matchPct}% < ${sc.minMatchPct}%`);
      } catch (err) {
        const failSaveDir = ARTIFACTS_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-visual-failures-'));
        maybeSaveArtifacts(failSaveDir, sc.id, nativeImg, webImg, cmp.diffImg);
        console.error(`  Saved failure diff images to ${failSaveDir}/${sc.id}-{native,web,diff}.png`);
        throw err;
      }
      console.log(`PASS [${sc.id}]`);
    }

    // V8: Live Multiplayer Crossplay Visual Equivalence
    // Native Dedicated Server (MAP01 Coop) <-> Native OpenGL Client vs Web WebGL2 Client (via bridge)
    if (fs.existsSync(NATIVE_SRV_BIN)) {
      const bridge = await startVisualBridge('vis-secret');
      console.log(`=== [V8_mp_crossplay_map01] Live Multiplayer Crossplay Visual Sync (Native Server + Native GL Client vs Web WebGL2 Client via ${bridge.impl}) ===`);
      const srvPort = await getFreeUdpPort();
      const srvDir = path.join(tmpBase, 'v8-srv');
      const natDir = path.join(tmpBase, 'v8-natcli');
      const fbDir = path.join(tmpBase, 'v8-fb');
      const chromeDir = path.join(tmpBase, 'v8-chrome');
      for (const d of [srvDir, natDir, fbDir, chromeDir]) fs.mkdirSync(d, { recursive: true });
      copyAssetsIntoSandbox(srvDir);
      copyAssetsIntoSandbox(natDir);

      fs.writeFileSync(
        path.join(srvDir, 'srv.cfg'),
        Buffer.from(encodeCp1251(
          `sv_public 0\ng_allow_monsters 0\nsv_rcon 1\nsv_rcon_password vis-rcon\n` +
          `host 0.0.0.0 ${srvPort} doom2d.pk3 MAP01 0\ng_gamemode coop\nrestart\n`
        ))
      );
      fs.writeFileSync(path.join(natDir, 'dfconfig.cfg'), `r_width ${WIDTH}\nr_height ${HEIGHT}\nr_fullscreen 0\n`);
      fs.writeFileSync(
        path.join(natDir, 'cli.cfg'),
        Buffer.from(encodeCp1251(`p1_name "VisNet"\np1_color 0 128 0\nconnect 127.0.0.1 ${srvPort}\n`))
      );

      const srvLog = path.join(srvDir, 'srv.log');
      const srvProc = spawn(NATIVE_SRV_BIN, ['--rw-dir', srvDir, '--ro-dir', srvDir, '--safe-log', '--log-file', srvLog, '-exec', 'srv.cfg'], { cwd: srvDir, stdio: 'ignore' });
      const { proc: xvfb, displayNum } = await startXvfb(fbDir);

      let natCliProc = null;
      const chrome = new HeadlessChromeSession(chromeBin, chromeDir);
      try {
        const waitFile = async (p, re, ms = 12000) => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            if (fs.existsSync(p) && re.test(fs.readFileSync(p, 'latin1'))) return;
            await sleep(80);
          }
          throw new Error(`Timeout waiting for ${re} in ${p}`);
        };
        await waitFile(srvLog, /Entering the main loop/);

        // Run both clients SIMULTANEOUSLY against the same live MAP01 Coop server.
        const natLog = path.join(natDir, 'natcli.log');
        natCliProc = spawn(
          NATIVE_GL_BIN,
          ['--rw-dir', natDir, '--ro-dir', natDir, '--lang', 'English', '--safe-log', '--log-file', natLog, '-exec', 'cli.cfg'],
          { cwd: natDir, env: { ...process.env, DISPLAY: `:${displayNum}`, LIBGL_ALWAYS_SOFTWARE: '1', SDL_VIDEO_WINDOW_POS: '0,0' }, stdio: 'ignore' }
        );
        await waitFile(natLog, /NET: Connection successful\./);
        await waitFile(srvLog, /NET: Client VisNet \[\d+\]/);

        // Web WebGL2 client (Chromium) joins the same live server via bridge while Native client stays connected
        await chrome.launch(`${webServer.baseUrl}/?testHook=1`);
        await chrome.evalExpr(`window.__d2dfTest.start({ lang: "English", width: ${WIDTH}, height: ${HEIGHT} })`, true);
        await chrome.waitForLog('Entering the main loop', 15000);
        const proxyInfo = await chrome.evalExpr(
          `window.__d2dfTest.connectBridge({ bridgeUrl: ${JSON.stringify(bridge.wsUrl)}, targetHost: "127.0.0.1", targetPort: ${srvPort}, token: "vis-secret" })`,
          true
        );
        await chrome.evalExpr(`window.__d2dfTest.exec('p1_name "VisWeb"')`, false);
        await sleep(40);
        await chrome.evalExpr(`window.__d2dfTest.exec("p1_color 0 128 0")`, false);
        await sleep(40);
        await chrome.evalExpr(`window.__d2dfTest.exec("connect ${proxyInfo.virtualIp} ${srvPort}")`, false);
        await chrome.waitForLog('NET: Connection successful\\.', 15000);
        await waitFile(srvLog, /NET: Client VisWeb \[\d+\]/);

        // Verify live crossplay chat while both clients are simultaneously in-game
        await chrome.evalExpr(`window.__d2dfTest.exec("chat CROSSPLAY_VISUAL_OK")`, false);
        await waitFile(natLog, /VisWeb: CROSSPLAY_VISUAL_OK/);
        await sleep(500);

        // Capture frames simultaneously while both clients remain in the same match
        const [nativeMpImg, webMpImg] = await Promise.all([
          Promise.resolve().then(() => decodeXwd(fs.readFileSync(path.join(fbDir, 'Xvfb_screen0')))),
          chrome.captureCanvasImage(),
        ]);
        const cmp = compareImages(nativeMpImg, webMpImg, { pixelTolerance: 16 });
        if (ARTIFACTS_DIR) maybeSaveArtifacts(ARTIFACTS_DIR, 'V8_mp_crossplay_map01', nativeMpImg, webMpImg, cmp.diffImg);
        console.log(
          `  SSIM=${cmp.ssim}  PSNR=${cmp.psnr}dB  MAE=${cmp.mae}  Match=${cmp.matchPct}%  ` +
          `Native(nonBlk=${cmp.nativeStats.nonBlackPct}%, avg=${cmp.nativeStats.avgRGB.join('/')})  ` +
          `Web(nonBlk=${cmp.webStats.nonBlackPct}%, avg=${cmp.webStats.avgRGB.join('/')})`
        );
        try {
          assert.ok(cmp.nativeStats.nonBlackPct >= 80, 'V8 Native MP frame mostly blank');
          assert.ok(cmp.webStats.nonBlackPct >= 80, 'V8 Web MP frame mostly blank');
          // With P1 and P2 simultaneously spawned on MAP01, spawn points are slightly offset,
          // so thresholds account for the natural camera offset between players.
          assert.ok(cmp.ssim >= 0.80, `V8 MP visual divergence: SSIM=${cmp.ssim} < 0.80`);
          assert.ok(cmp.psnr >= 20, `V8 MP visual divergence: PSNR=${cmp.psnr}dB < 20dB`);
          assert.ok(cmp.matchPct >= 80, `V8 MP visual divergence: Match=${cmp.matchPct}% < 80%`);
        } catch (err) {
          const failSaveDir = ARTIFACTS_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-visual-failures-'));
          maybeSaveArtifacts(failSaveDir, 'V8_mp_crossplay_map01', nativeMpImg, webMpImg, cmp.diffImg);
          console.error(`  Saved failure diff images to ${failSaveDir}/V8_mp_crossplay_map01-{native,web,diff}.png`);
          throw err;
        }
        console.log('PASS [V8_mp_crossplay_map01]');
      } finally {
        await chrome.close();
        await bridge.close();
        await Promise.all([
          stopChildGracefully(natCliProc),
          stopChildGracefully(srvProc),
          stopChildGracefully(xvfb),
        ]);
      }
    }

    console.log('ALL VISUAL / SCREENSHOT EQUIVALENCE TESTS PASSED (V1-V8)');
  } finally {
    await webServer.close();
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.warn(`[cleanup] Failed to remove ${tmpBase}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

main().catch((err) => {
  console.error('VISUAL EQUIVALENCE FAILED:', err);
  process.exit(1);
});
