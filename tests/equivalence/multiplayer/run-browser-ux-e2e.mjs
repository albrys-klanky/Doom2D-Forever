#!/usr/bin/env node
/**
 * Real Browser-Interaction UX E2E Test Suite.
 *
 * Drives the actual production Web UI and in-game menus with real keyboard
 * and click events (NO __d2dfTest hook and NO queueCommand cheats):
 *
 *   U1: Viewport & WebGL2 resize sync — verifies gl.viewport matches the real
 *       canvas size at 1280x720 (catches stale 720x424 startup viewport bugs)
 *       and updates cleanly when the window resizes to 1024x600 and back.
 *   U2: Real menu -> New Game -> 1 Player — verifies singleplayer starts
 *       (automatic doom2d.wad -> doom2d.pk3 fallback) and canvas updates.
 *   U3: Real menu -> New Game -> 2 Players — verifies 2-player local start.
 *   U4: Real menu -> New Game -> Campaign — verifies TGUIFileListBox does NOT
 *       emit double leading slashes (`//maps/...`) and launches campaign.
 *   U5: Real menu -> Multiplayer -> Join Game -> Server List — spins up a local
 *       RFC 6455 mock d2df-bridge + local UDP ENet 1.3.x mock master server,
 *       verifies AutoProxyPool opens `open_proxy` for `dfms.doom2d.org:25665`,
 *       completes a real ENet handshake, and parses `got 1 server(s)` from
 *       the master server (plus confirms no master-server error crash).
 *   U6: Branding, repo link, scale tooltips, direct text input & Backspace in
 *       UI edit fields & console, and /dfconfig.cfg client-side persistence.
 *   U7: Header RU-EN language switch, clean Menu -> Exit (no hang), and reload
 *       persistence (skips FirstLanguageMenu, preserves player name & lang).
 *   U8: Reset All Saved Data ("First Launch") wipes IndexedDB & localStorage
 *       and returns the game to FirstLanguageMenu.
 *   U9: Mobile portrait viewport (390x844), responsive layout geometry,
 *       real touch controls (D-pad + FIRE/JUMP/WEAP/USE via VK_*), and
 *       centered WebAudio stereo pan (pan === 0, not hard-left -1).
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
import { decodePng } from '../visual/image-compare.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../..');
const WEB_DIST_DIR = process.env.WEB_DIST_DIR || path.join(ROOT_DIR, 'web/dist');
const LIVE_WEB_URL = (process.env.WEB_URL || '').trim();

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;
const BRIDGE_VERSION = 1;
const BRIDGE_MSG_UDP = 0x01;
const BRIDGE_HDR_LEN = 10;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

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
      } else if (
        entry.startsWith('chromium_headless_shell-') ||
        entry.startsWith('chrome-headless-shell')
      ) {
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
  throw new Error(`No Chrome/Chromium binary found (tried: ${candidates.join(', ')}).`);
}

async function stopChildGracefully(proc, timeoutMs = 2000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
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

// ---------------------------------------------------------------------------
// Minimal RFC 6455 WebSocket + d2df-bridge mock + UDP ENet 1.3.x mock master
// ---------------------------------------------------------------------------

function writeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function encodeBridgeFrame(ipBytes, srcPort, dstPort, payload) {
  const out = Buffer.alloc(BRIDGE_HDR_LEN + payload.length);
  out[0] = BRIDGE_VERSION;
  out[1] = BRIDGE_MSG_UDP;
  out[2] = ipBytes[0];
  out[3] = ipBytes[1];
  out[4] = ipBytes[2];
  out[5] = ipBytes[3];
  out.writeUInt16BE(srcPort & 0xffff, 6);
  out.writeUInt16BE(dstPort & 0xffff, 8);
  Buffer.from(payload).copy(out, BRIDGE_HDR_LEN);
  return out;
}

function writePascalString(str) {
  const b = Buffer.from(str, 'ascii');
  return Buffer.concat([Buffer.from([b.length]), b]);
}

function buildMasterListPayload() {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16LE(25666, 0);
  return Buffer.concat([
    Buffer.from([202, 1]), // NET_MMSG_GET, count = 1
    writePascalString('89.179.73.123'),
    portBuf,
    writePascalString('[E2E] Test Server'),
    writePascalString('doom2d.wad:/map01'),
    Buffer.from([1, 1, 8, 1, 0]), // gamemode=DM, players=1, max=8, proto=1, password=0
    writePascalString('0.667'),
    writePascalString(''),
    writePascalString(''),
  ]);
}

async function startMockMasterUdpServer() {
  const sock = dgram.createSocket('udp4');
  await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve));
  const masterPort = sock.address().port;
  let receivedGet = false;
  let repliedList = false;
  let clientOutgoingPeerId = 0;
  const serverSessionId = 1;
  const chanSeq = new Map();
  const nextChanSeq = (ch) => {
    const n = (chanSeq.get(ch) || 0) + 1;
    chanSeq.set(ch, n);
    return n;
  };

  sock.on('message', (msg, rinfo) => {
    if (msg.length < 4) return;
    const peerHeader = msg.readUInt16BE(0);
    const hasSentTime = (peerHeader & 0x8000) !== 0;
    let off = hasSentTime ? 4 : 2;
    const sentTime = hasSentTime ? msg.readUInt16BE(2) : 0;

    while (off + 4 <= msg.length) {
      const cmd = msg[off];
      const cmdType = cmd & 0x0f;
      const chan = msg[off + 1];
      const reliableSeq = msg.readUInt16BE(off + 2);
      off += 4;

      if (cmdType === 1 && off + 4 <= msg.length) {
        // ENet ACKNOWLEDGE bundled ahead of SEND_RELIABLE/other commands
        off += 4;
        continue;
      }
      if (cmdType === 4 && off + 4 <= msg.length) {
        off += 4;
        continue;
      }
      if (cmdType === 10 && off + 8 <= msg.length) {
        off += 8;
        continue;
      }
      if (cmdType === 11 && off + 12 <= msg.length) {
        off += 12;
        continue;
      }
      if (cmdType === 2 && off + 44 <= msg.length) {
        // ENet CONNECT (48 bytes command total: 4 header + 44 body)
        const outgoingPeerId = msg.readUInt16BE(off);
        clientOutgoingPeerId = outgoingPeerId & 0x0fff;
        const mtu = msg.readUInt32BE(off + 4);
        const windowSize = msg.readUInt32BE(off + 8);
        const channelCount = msg.readUInt32BE(off + 12);
        const connectId = msg.readUInt32BE(off + 36);
        off += 44;

        const resp = Buffer.alloc(4 + 4 + 40);
        // Header: peerID = client's outgoingPeerID, sentTime flag set
        resp.writeUInt16BE(clientOutgoingPeerId | (serverSessionId << 12) | 0x8000, 0);
        resp.writeUInt16BE(0, 2);
        // Command: VERIFY_CONNECT (3 | ACKNOWLEDGE_BIT 0x80)
        resp[4] = 0x83;
        resp[5] = 0xff;
        resp.writeUInt16BE(1, 6);
        // Body (40 bytes matching ENetProtocolVerifyConnect)
        resp.writeUInt16BE(0, 8); // outgoingPeerID assigned by server
        resp[10] = serverSessionId; // incomingSessionID
        resp[11] = serverSessionId; // outgoingSessionID
        resp.writeUInt32BE(mtu || 1400, 12);
        resp.writeUInt32BE(windowSize || 32768, 16);
        resp.writeUInt32BE(channelCount || 2, 20);
        resp.writeUInt32BE(0, 24);
        resp.writeUInt32BE(0, 28);
        resp.writeUInt32BE(5000, 32);
        resp.writeUInt32BE(2, 36);
        resp.writeUInt32BE(2, 40);
        resp.writeUInt32BE(connectId, 44);
        console.log(`[MockMaster] CONNECT peer=${clientOutgoingPeerId} cid=0x${connectId.toString(16)}`);
        sock.send(resp, rinfo.port, rinfo.address);
      } else if (cmdType === 6 && off + 2 <= msg.length) {
        // ENet SEND_RELIABLE
        const dataLen = msg.readUInt16BE(off);
        off += 2;
        const data = msg.subarray(off, off + dataLen);
        off += dataLen;

        if (data.length >= 1 && data[0] === 202) {
          receivedGet = true;
          const payload = buildMasterListPayload();
          const pkt = Buffer.alloc(4 + 8 + 6 + payload.length);
          // Client peer ID + negotiated session ID + sentTime flag
          pkt.writeUInt16BE(clientOutgoingPeerId | (serverSessionId << 12) | 0x8000, 0);
          pkt.writeUInt16BE(0, 2);
          // ACKNOWLEDGE (1) for client's SEND_RELIABLE
          pkt[4] = 1;
          pkt[5] = chan;
          pkt.writeUInt16BE(0, 6);
          pkt.writeUInt16BE(reliableSeq, 8);
          pkt.writeUInt16BE(sentTime, 10);
          // SEND_RELIABLE (6 | ACKNOWLEDGE_BIT 0x80)
          pkt[12] = 0x86;
          pkt[13] = chan;
          pkt.writeUInt16BE(nextChanSeq(chan), 14);
          pkt.writeUInt16BE(payload.length, 16);
          payload.copy(pkt, 18);
          console.log(`[MockMaster] GET chan=${chan} rseq=${reliableSeq} -> replying ${payload.length}B`);
          sock.send(pkt, rinfo.port, rinfo.address);
          repliedList = true;
        }
      } else if (cmdType === 5) {
        // ENet PING: reply with ACKNOWLEDGE so connection stays alive
        const ack = Buffer.alloc(12);
        ack.writeUInt16BE(clientOutgoingPeerId | (serverSessionId << 12) | 0x8000, 0);
        ack.writeUInt16BE(0, 2);
        ack[4] = 1;
        ack[5] = chan;
        ack.writeUInt16BE(0, 6);
        ack.writeUInt16BE(reliableSeq, 8);
        ack.writeUInt16BE(sentTime, 10);
        sock.send(ack, rinfo.port, rinfo.address);
      } else {
        console.log(`[MockMaster] unhandled cmd=0x${cmd.toString(16)} type=${cmdType} len=${msg.length} off=${off}`);
        break;
      }
    }
  });

  return {
    port: masterPort,
    wasGetReceived: () => receivedGet,
    wasListReplied: () => repliedList,
    close: () => new Promise((resolve) => sock.close(resolve)),
  };
}

async function startMockWsBridge(mockMasterPort) {
  const port = await getFreeTcpPort();
  const openedTargets = [];
  const sockets = new Set();

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);

    const udp = dgram.createSocket('udp4');
    let clientSrcPort = 0;
    let targetPort = 0;
    const vipBytes = [10, 201, 0, 7];

    udp.on('message', (msg) => {
      if (clientSrcPort === 0 || socket.destroyed) return;
      const frame = encodeBridgeFrame(vipBytes, targetPort, clientSrcPort, msg);
      socket.write(writeWsFrame(0x02, frame));
    });

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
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
        off += maskLen;
        const payload = Buffer.from(buf.subarray(off, off + len));
        buf = buf.subarray(off + len);
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }

        if (opcode === 0x08) {
          socket.end();
          return;
        }
        if (opcode === 0x01) {
          let msg;
          try {
            msg = JSON.parse(payload.toString('utf8'));
          } catch {
            continue;
          }
          if (msg.type === 'open_proxy') {
            openedTargets.push({ host: String(msg.target_host || ''), port: Number(msg.target_port || 0) });
            if (msg.target_host === 'dfms.doom2d.org' && Number(msg.target_port) === 25665) {
              targetPort = 25665;
              const resp = JSON.stringify({
                type: 'proxy_opened',
                virtual_ip: '10.201.0.7',
                target_port: 25665,
                resolved_target: `127.0.0.1:${mockMasterPort}`,
                transport: 'mock-udp',
              });
              socket.write(writeWsFrame(0x01, Buffer.from(resp, 'utf8')));
            } else {
              const err = JSON.stringify({
                type: 'error',
                code: 'target_blocked',
                message: `mock bridge blocks ${msg.target_host}:${msg.target_port}`,
              });
              socket.write(writeWsFrame(0x01, Buffer.from(err, 'utf8')));
            }
          }
        } else if (opcode === 0x02 && payload.length > BRIDGE_HDR_LEN && targetPort === 25665) {
          clientSrcPort = payload.readUInt16BE(6);
          const udpData = payload.subarray(BRIDGE_HDR_LEN);
          udp.send(udpData, mockMasterPort, '127.0.0.1');
        }
      }
    });

    const cleanup = () => {
      sockets.delete(socket);
      try {
        udp.close();
      } catch {
        /* ignore */
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    wsUrl: `ws://127.0.0.1:${port}/bridge`,
    openedTargets,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(resolve);
      }),
  };
}

// ---------------------------------------------------------------------------
// Minimal CDP browser controller
// ---------------------------------------------------------------------------

class UxBrowser {
  constructor(name, chromeBin, userDataDir) {
    this.name = name;
    this.chromeBin = chromeBin;
    this.userDataDir = userDataDir;
    this.proc = null;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.logs = [];
    this.exceptions = [];
  }

  async launch(url, initScript = '') {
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
      `--window-size=${DEFAULT_WIDTH},${DEFAULT_HEIGHT}`,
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
        /* retry */
      }
      await sleep(100);
    }
    if (!pageTarget) throw new Error(`[${this.name}] Timed out waiting for CDP`);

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
        this.exceptions.push(msg.params?.exceptionDetails?.text || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params?.args || [])
          .map((a) => a.value ?? a.description ?? '')
          .join(' ');
        if (text) this.logs.push(text);
      }
    });

    await this.cdp('Page.enable');
    await this.cdp('Runtime.enable');
    await this.cdp('Emulation.setDeviceMetricsOverride', {
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (initScript) {
      await this.cdp('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
    }
    await this.cdp('Page.navigate', { url });
  }

  cdp(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.cdp('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`[${this.name}] eval error: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async click(selector) {
    const ok = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`);
    assert.equal(ok, true, `[${this.name}] Missing element ${selector}`);
  }

  async pressKey(key, code, windowsVirtualKeyCode, holdMs = 80) {
    await this.closeDrawer();
    const printable = key.length === 1;
    await this.cdp('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code,
      ...(printable ? { text: key, unmodifiedText: key } : {}),
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
    await sleep(holdMs);
    await this.cdp('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
    await sleep(160);
  }

  async typeDirectText(str) {
    for (const ch of str) {
      let code = 'Space';
      let vk = 32;
      if (ch >= 'a' && ch <= 'z') {
        code = `Key${ch.toUpperCase()}`;
        vk = ch.toUpperCase().charCodeAt(0);
      } else if (ch >= 'A' && ch <= 'Z') {
        code = `Key${ch}`;
        vk = ch.charCodeAt(0);
      } else if (ch >= '0' && ch <= '9') {
        code = `Digit${ch}`;
        vk = ch.charCodeAt(0);
      } else if (ch === '_') {
        code = 'Minus';
        vk = 189;
      } else if (ch === '.') {
        code = 'Period';
        vk = 190;
      }
      await this.pressKey(ch, code, vk, 45);
    }
  }

  async touchElement(selector, holdMs = 90, verifyActive = false) {
    const rect = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`);
    assert.ok(rect && rect.w > 0 && rect.h > 0, `[${this.name}] Touch target not visible: ${selector}`);
    const pt = { x: Math.round(rect.x), y: Math.round(rect.y), radiusX: 12, radiusY: 12, id: 1 };
    await this.cdp('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [pt],
    });
    await sleep(Math.min(holdMs, 80));
    let midClass = '';
    if (verifyActive) {
      midClass = await this.eval(`document.querySelector(${JSON.stringify(selector)})?.className || ""`);
    }
    if (holdMs > 80) await sleep(holdMs - 80);
    await this.cdp('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
    await sleep(160);
    return midClass;
  }

  async readIdbUserFiles() {
    return await this.eval(`new Promise((resolve, reject) => {
      const req = indexedDB.open('d2df_web_v1', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets', { keyPath: 'path' });
        if (!db.objectStoreNames.contains('userdata')) db.createObjectStore('userdata', { keyPath: 'path' });
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('userdata', 'readonly');
        const getAll = tx.objectStore('userdata').getAll();
        getAll.onerror = () => reject(getAll.error);
        getAll.onsuccess = () => {
          const out = {};
          for (const rec of getAll.result || []) {
            const bytes = rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes);
            let text = '';
            for (let i = 0; i < Math.min(bytes.length, 32768); i++) {
              text += String.fromCharCode(bytes[i]);
            }
            out[rec.path] = { len: bytes.length, text };
          }
          resolve(out);
        };
      };
    })`);
  }

  async openControlsLog() {
    await this.eval(`(() => {
      const drawer = document.querySelector('#side-drawer');
      const open = drawer && !drawer.classList.contains('translate-x-full');
      if (!open) {
        const btn = document.querySelector('button[data-drawer="controls"]');
        if (btn) btn.click();
      } else {
        const tab = document.querySelector('button[data-tab="controls"]');
        if (tab) tab.click();
      }
      return true;
    })()`);
    await sleep(60);
  }

  async closeDrawer() {
    await this.eval(`(() => {
      const drawer = document.querySelector('#side-drawer');
      if (drawer && !drawer.classList.contains('translate-x-full')) {
        document.querySelector('#btn-close-drawer')?.click();
      }
      document.querySelector('#d2df-canvas')?.focus();
      return true;
    })()`);
    await sleep(80);
  }

  async getEngineLogs() {
    await this.openControlsLog();
    const domLogs = await this.eval(
      `document.querySelector('#engine-log-box')?.textContent || ''`
    );
    return `${this.logs.join('\n')}\n${domLogs}`;
  }

  async waitForLog(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        const text = await this.getEngineLogs();
        if (predicate(text)) return text;
        await sleep(250);
      }
      const tail = (await this.getEngineLogs()).slice(-1800);
      throw new Error(`[${this.name}] Timed out waiting for ${label}.\nLog tail:\n${tail}`);
    } finally {
      await this.closeDrawer();
    }
  }

  async captureCanvasStats() {
    await this.closeDrawer();
    const shot = await this.cdp('Page.captureScreenshot', { format: 'png' });
    const img = decodePng(Buffer.from(shot.data, 'base64'));
    let nonBlack = 0;
    const total = img.width * img.height;
    const rgb = img.rgb;
    for (let i = 0; i < rgb.length; i += 3) {
      if (rgb[i] > 10 || rgb[i + 1] > 10 || rgb[i + 2] > 10) nonBlack++;
    }
    return { width: img.width, height: img.height, nonBlackFrac: nonBlack / total, data: rgb };
  }

  async waitForPlayReady() {
    await this.eval(`(() => {
      const deadline = Date.now() + 25000;
      return new Promise((resolve, reject) => {
        const tick = () => {
          const btn = document.querySelector('#btn-play');
          if (btn && !btn.disabled) return resolve(true);
          if (Date.now() > deadline) return reject(new Error('btn-play not ready'));
          setTimeout(tick, 100);
        };
        tick();
      });
    })()`);
  }

  async bootEngineToMainMenu() {
    await this.waitForPlayReady();
    await this.click('#btn-play');
    await this.waitForLog(
      (t) => t.includes('Entering the main loop'),
      60000,
      'engine main loop'
    );
    await this.closeDrawer();
    await sleep(600);
  }

  async selectEnglishFromFirstLanguageMenu() {
    // FirstLanguageMenu: [0]=Russian, [1]=English
    await this.pressKey('ArrowDown', 'ArrowDown', 40);
    await this.pressKey('Enter', 'Enter', 13);
    await sleep(700);
  }

  async close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    await stopChildGracefully(this.proc);
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.warn(
        `[cleanup] Failed to remove ${this.userDataDir}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

function diffRatio(a, b) {
  const n = Math.min(a.length, b.length);
  let changed = 0;
  let total = 0;
  for (let i = 0; i < n; i += 3) {
    total++;
    if (
      Math.abs(a[i] - b[i]) > 12 ||
      Math.abs(a[i + 1] - b[i + 1]) > 12 ||
      Math.abs(a[i + 2] - b[i + 2]) > 12
    ) {
      changed++;
    }
  }
  return total > 0 ? changed / total : 0;
}

const VIEWPORT_SPY_SCRIPT = `(() => {
  window.__glVpSpy = { viewport: null, calls: 0 };
  const orig = WebGL2RenderingContext.prototype.viewport;
  WebGL2RenderingContext.prototype.viewport = function (x, y, w, h) {
    if (w >= 320 && h >= 200) {
      window.__glVpSpy.viewport = [x, y, w, h];
      window.__glVpSpy.calls++;
    }
    return orig.call(this, x, y, w, h);
  };
})();`;

const AUDIO_PAN_SPY_SCRIPT = `(() => {
  window.__audioPanSpy = { pans: [], created: 0 };
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx || !Ctx.prototype || typeof Ctx.prototype.createStereoPanner !== 'function') return;
  const origCreate = Ctx.prototype.createStereoPanner;
  Ctx.prototype.createStereoPanner = function (...args) {
    const node = origCreate.apply(this, args);
    window.__audioPanSpy.created++;
    const origSet = node.pan.setValueAtTime.bind(node.pan);
    node.pan.setValueAtTime = (val, t) => {
      window.__audioPanSpy.pans.push(Number(val));
      return origSet(val, t);
    };
    return node;
  };
})();`;

async function main() {
  const chromeBin = findChromeBinary();
  console.log(`[UX-E2E] Using Chrome binary: ${chromeBin}`);

  let staticSrv = null;
  const baseUrl = LIVE_WEB_URL || (staticSrv = await startStaticWebServer(WEB_DIST_DIR)).baseUrl;
  const mockMaster = await startMockMasterUdpServer();
  const mockBridge = await startMockWsBridge(mockMaster.port);
  console.log(`[UX-E2E] Web=${baseUrl}, MockBridge=${mockBridge.wsUrl}, MockMaster=127.0.0.1:${mockMaster.port}`);

  try {
    // ------------------------------------------------------------------
    // U1 & U2: Viewport/resize sync + Real menu -> New Game -> 1 Player
    // ------------------------------------------------------------------
    const b1 = new UxBrowser(
      'UX-1P',
      chromeBin,
      fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-ux-1p-'))
    );
    try {
      await b1.launch(baseUrl, VIEWPORT_SPY_SCRIPT);
      await b1.bootEngineToMainMenu();

      // U1: Viewport must match real canvas dimensions at 1280x720 (no 720x424 bug)
      const waitVpMatch = async (label, minW, maxW) => {
        const deadline = Date.now() + 8000;
        let last = null;
        while (Date.now() < deadline) {
          last = await b1.eval(`(() => {
            const c = document.querySelector('canvas');
            return { cw: c?.width || 0, ch: c?.height || 0, vp: window.__glVpSpy?.viewport || null };
          })()`);
          if (
            last &&
            last.vp &&
            last.vp[2] === last.cw &&
            last.vp[3] === last.ch &&
            last.cw >= minW &&
            last.cw <= maxW
          ) {
            return last;
          }
          await sleep(150);
        }
        throw new Error(`[U1] Viewport mismatch (${label}): ${JSON.stringify(last)}`);
      };

      const vp1280 = await waitVpMatch('initial 1280x720', 1000, 1280);
      console.log(`[U1] Initial viewport OK: ${JSON.stringify(vp1280)}`);

      // Resize to 1024x600 and confirm engine viewport follows
      await b1.cdp('Emulation.setDeviceMetricsOverride', {
        width: 1024,
        height: 600,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const vp1024 = await waitVpMatch('resized 1024x600', 800, 1024);
      console.log(`[U1] Resized viewport OK: ${JSON.stringify(vp1024)}`);

      // Resize back to 1280x720
      await b1.cdp('Emulation.setDeviceMetricsOverride', {
        width: DEFAULT_WIDTH,
        height: DEFAULT_HEIGHT,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const vpBack = await waitVpMatch('restored 1280x720', 1200, 1280);
      console.log(`[U1] Restored viewport OK: ${JSON.stringify(vpBack)}`);

      // U2: Real keyboard navigation: Language -> English -> New Game -> 1 Player
      await b1.selectEnglishFromFirstLanguageMenu();
      const menuFrame = await b1.captureCanvasStats();
      await b1.pressKey('Enter', 'Enter', 13); // New Game
      await b1.pressKey('Enter', 'Enter', 13); // 1 Player
      const logs1p = await b1.waitForLog(
        (t) => t.includes('Starting singleplayer game...') || t.includes('ERROR: megawad'),
        15000,
        '1P start log'
      );
      assert.ok(logs1p.includes('Starting singleplayer game...'), `[U2] 1P did not start: ${logs1p.slice(-500)}`);
      assert.ok(!logs1p.includes('ERROR: megawad'), `[U2] megawad error: ${logs1p.slice(-500)}`);
      await sleep(1000);
      const gameFrame1 = await b1.captureCanvasStats();
      assert.ok(gameFrame1.nonBlackFrac > 0.15, `[U2] 1P canvas too dark (${gameFrame1.nonBlackFrac})`);
      assert.ok(diffRatio(menuFrame.data, gameFrame1.data) > 0.05, '[U2] Canvas did not change from menu after starting 1P');

      // Hold movement key and ensure engine remains healthy
      await b1.pressKey('d', 'KeyD', 68, 450);
      assert.equal(b1.exceptions.length, 0, `[U2] Uncaught exceptions: ${b1.exceptions.join('; ')}`);
      console.log('[U2] PASS: 1 Player started via real menu & rendered live frame');
    } finally {
      await b1.close();
    }

    // ------------------------------------------------------------------
    // U3: Real menu -> New Game -> 2 Players
    // ------------------------------------------------------------------
    const b2 = new UxBrowser(
      'UX-2P',
      chromeBin,
      fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-ux-2p-'))
    );
    try {
      await b2.launch(baseUrl);
      await b2.bootEngineToMainMenu();
      await b2.selectEnglishFromFirstLanguageMenu();
      await b2.pressKey('Enter', 'Enter', 13); // New Game
      await b2.pressKey('ArrowDown', 'ArrowDown', 40); // 2 Players
      await b2.pressKey('Enter', 'Enter', 13);
      const logs2p = await b2.waitForLog(
        (t) => t.includes('Starting singleplayer game...') || t.includes('ERROR: megawad'),
        15000,
        '2P start log'
      );
      assert.ok(logs2p.includes('Starting singleplayer game...'), `[U3] 2P did not start`);
      assert.ok(!logs2p.includes('ERROR: megawad'), `[U3] megawad error`);
      assert.equal(b2.exceptions.length, 0, `[U3] Uncaught exceptions: ${b2.exceptions.join('; ')}`);
      console.log('[U3] PASS: 2 Players started via real menu');
    } finally {
      await b2.close();
    }

    // ------------------------------------------------------------------
    // U4: Real menu -> New Game -> Campaign (no //maps/ slash bug)
    // ------------------------------------------------------------------
    const b3 = new UxBrowser(
      'UX-CAMPAIGN',
      chromeBin,
      fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-ux-camp-'))
    );
    try {
      await b3.launch(baseUrl);
      await b3.bootEngineToMainMenu();
      await b3.selectEnglishFromFirstLanguageMenu();
      await b3.pressKey('Enter', 'Enter', 13); // New Game
      await b3.pressKey('ArrowDown', 'ArrowDown', 40); // 2 Players
      await b3.pressKey('ArrowDown', 'ArrowDown', 40); // Campaign
      await b3.pressKey('Enter', 'Enter', 13); // open CampaignMenu
      // Focus lsWAD file list, select first megawad (doom2d.pk3), then return focus to menu
      await b3.pressKey('Enter', 'Enter', 13); // activate lsWAD
      await b3.pressKey('ArrowDown', 'ArrowDown', 40); // move past initial entry to doom2d.pk3
      const campLogs = await b3.waitForLog(
        (t) => t.includes('TGUIFileListBox.SelectedItem -> "/maps/'),
        15000,
        'normalized SelectedItem path'
      );
      assert.ok(
        !campLogs.includes('TGUIFileListBox.SelectedItem -> "//'),
        `[U4] Duplicate leading slash found in SelectedItem log`
      );
      await b3.pressKey('Enter', 'Enter', 13); // deactivate lsWAD -> back to mCampaignMenu
      // Wrap up to Start Game button in mCampaignMenu and launch
      await b3.pressKey('ArrowUp', 'ArrowUp', 38);
      await b3.pressKey('Enter', 'Enter', 13);
      const campStart = await b3.waitForLog(
        (t) => t.includes('Starting singleplayer game...') || t.includes('Cannot start campaign'),
        15000,
        'campaign start log'
      );
      assert.ok(campStart.includes('Starting singleplayer game...'), `[U4] Campaign did not start`);
      assert.equal(b3.exceptions.length, 0, `[U4] Uncaught exceptions: ${b3.exceptions.join('; ')}`);
      console.log('[U4] PASS: Campaign path normalized (no //) and started via real menu');
    } finally {
      await b3.close();
    }

    // ------------------------------------------------------------------
    // U5: Real menu -> Multiplayer -> Join Game -> Server List via AutoProxyPool
    // ------------------------------------------------------------------
    const b4 = new UxBrowser(
      'UX-SLIST',
      chromeBin,
      fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-ux-slist-'))
    );
    try {
      const seedBridge = `localStorage.setItem('d2df_bridge_url', ${JSON.stringify(mockBridge.wsUrl)});`;
      await b4.launch(baseUrl, seedBridge);
      await b4.bootEngineToMainMenu();
      await b4.selectEnglishFromFirstLanguageMenu();
      await b4.pressKey('ArrowDown', 'ArrowDown', 40); // Multiplayer
      await b4.pressKey('Enter', 'Enter', 13);
      await b4.pressKey('Enter', 'Enter', 13); // Join Game
      await b4.pressKey('Enter', 'Enter', 13); // Server List

      const slistLogs = await b4.waitForLog(
        (t) =>
          t.includes('got 1 server(s) from master') ||
          t.includes('Failed to connect to masterserver'),
        20000,
        'master server list reply'
      );
      assert.ok(
        mockBridge.openedTargets.some((t) => t.host === 'dfms.doom2d.org' && t.port === 25665),
        `[U5] Bridge did not receive open_proxy for dfms.doom2d.org:25665 (got: ${mockBridge.openedTargets.map((t) => `${t.host}:${t.port}`).join(', ')})`
      );
      assert.ok(mockMaster.wasGetReceived(), '[U5] Mock master never received ENet NET_MMSG_GET');
      assert.ok(mockMaster.wasListReplied(), '[U5] Mock master never sent server list reply');
      assert.ok(
        slistLogs.includes('got 1 server(s) from master'),
        `[U5] Engine did not parse master server reply:\n${slistLogs.slice(-800)}`
      );
      assert.equal(b4.exceptions.length, 0, `[U5] Uncaught exceptions: ${b4.exceptions.join('; ')}`);
      console.log('[U5] PASS: Server browser fetched live ENet list through AutoProxyPool WS bridge');
    } finally {
      await b4.close();
    }

    // ------------------------------------------------------------------
    // U6, U7, U8: Rebrand + direct text/Backspace + persistence + Clean Exit + Reset
    // ------------------------------------------------------------------
    const b5 = new UxBrowser(
      'UX-PERSIST',
      chromeBin,
      fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-ux-persist-'))
    );
    try {
      await b5.launch(baseUrl);
      await b5.waitForPlayReady();

      // U6.1: Verify branding, repo link & scale switch tooltips
      const uiMeta = await b5.eval(`(() => {
        const link = document.querySelector('#repo-brand-link');
        const scales = Array.from(document.querySelectorAll('.scale-btn')).map((el) => ({
          scale: el.getAttribute('data-scale'),
          title: el.getAttribute('title') || '',
        }));
        return {
          docTitle: document.title,
          href: link?.getAttribute('href') || '',
          target: link?.getAttribute('target') || '',
          brandText: link?.textContent?.replace(/\s+/g, ' ').trim() || '',
          scales,
        };
      })()`);
      assert.ok(uiMeta.docTitle.includes('Web Doom 2D Forever'), `[U6] Title mismatch: ${uiMeta.docTitle}`);
      assert.equal(uiMeta.href, 'https://github.com/albrys-klanky/Web-Doom2D-Forever');
      assert.equal(uiMeta.target, '_blank');
      assert.ok(uiMeta.brandText.toUpperCase().includes('WEB DOOM 2D FOREVER'), `[U6] Brand text mismatch: ${uiMeta.brandText}`);
      assert.equal(uiMeta.scales.length, 3);
      for (const s of uiMeta.scales) {
        assert.ok(s.title.length >= 10, `[U6] Scale button ${s.scale} missing tooltip`);
      }

      // Boot engine -> FirstLanguageMenu -> English -> MainMenu
      await b5.bootEngineToMainMenu();
      await b5.selectEnglishFromFirstLanguageMenu();

      // Scale switcher sanity (1X -> 2X -> AUTO)
      await b5.click('.scale-btn[data-scale="1x"]');
      await sleep(120);
      await b5.click('.scale-btn[data-scale="2x"]');
      await sleep(120);
      await b5.click('.scale-btn[data-scale="auto"]');
      await sleep(120);

      // U6.2: Options -> Players -> Player 1 -> Name direct edit + Backspace (no popup)
      await b5.pressKey('ArrowDown', 'ArrowDown', 40); // Multiplayer
      await b5.pressKey('ArrowDown', 'ArrowDown', 40); // Load Game
      await b5.pressKey('ArrowDown', 'ArrowDown', 40); // Options
      await b5.pressKey('Enter', 'Enter', 13);
      await b5.pressKey('ArrowDown', 'ArrowDown', 40); // Sound
      await b5.pressKey('ArrowDown', 'ArrowDown', 40); // Game
      await b5.pressKey('ArrowDown', 'ArrowDown', 40); // Controls
      await b5.pressKey('ArrowDown', 'ArrowDown', 40); // Players
      await b5.pressKey('Enter', 'Enter', 13);
      await b5.pressKey('Enter', 'Enter', 13); // Player 1
      await b5.pressKey('Enter', 'Enter', 13); // Activate edP1Name

      const popupHidden = await b5.eval(`document.querySelector('#mobile-input-wrap')?.classList.contains('hidden')`);
      assert.equal(popupHidden, true, '[U6] #mobile-input-wrap should stay hidden for desktop direct typing');

      // Delete default "Player" with Backspace and type "Ace"
      for (let i = 0; i < 6; i++) {
        await b5.pressKey('Backspace', 'Backspace', 8, 40);
      }
      await b5.typeDirectText('Ace');
      await b5.pressKey('Enter', 'Enter', 13); // Commit edP1Name & trigger ProcApplyOptionsCB
      await b5.pressKey('Escape', 'Escape', 27); // Players menu
      await b5.pressKey('Escape', 'Escape', 27); // Options menu
      await b5.pressKey('Escape', 'Escape', 27); // MainMenu

      // Wait for persisted /dfconfig.cfg from edP1Name direct UI edit ("Ace")
      let filesAfterEdit = {};
      const cfgDeadline = Date.now() + 10000;
      while (Date.now() < cfgDeadline) {
        filesAfterEdit = await b5.readIdbUserFiles();
        if (filesAfterEdit['/dfconfig.cfg']?.text.includes('Ace')) break;
        await sleep(200);
      }
      assert.ok(
        filesAfterEdit['/dfconfig.cfg']?.text.includes('Ace'),
        `[U6] /dfconfig.cfg missing edited player name Ace: ${JSON.stringify(filesAfterEdit['/dfconfig.cfg'])}`
      );

      // U6.3: Direct console typing + Backspace -> updates p1_name to "AceConsole"
      await b5.pressKey('`', 'Backquote', 192);
      await b5.typeDirectText('p1_name AceX');
      await b5.pressKey('Backspace', 'Backspace', 8, 40);
      await b5.typeDirectText('Console');
      await b5.pressKey('Enter', 'Enter', 13);
      await b5.typeDirectText('writeconfig dfconfig.cfg');
      await b5.pressKey('Enter', 'Enter', 13);
      await b5.pressKey('`', 'Backquote', 192);

      let filesAfterCon = {};
      const conCfgDeadline = Date.now() + 10000;
      while (Date.now() < conCfgDeadline) {
        filesAfterCon = await b5.readIdbUserFiles();
        if (filesAfterCon['/dfconfig.cfg']?.text.includes('AceConsole')) break;
        await sleep(200);
      }
      assert.ok(
        filesAfterCon['/dfconfig.cfg']?.text.includes('AceConsole'),
        `[U6] Console typing+Backspace did not persist AceConsole: ${JSON.stringify(filesAfterCon['/dfconfig.cfg'])}`
      );
      console.log('[U6] PASS: Brand link, tooltips, direct UI/console Backspace+typing & dfconfig persistence');

      // U7.1: Live header RU -> EN toggle updates engine & config
      await b5.click('.lang-btn[data-lang="Russian"]');
      await sleep(500);
      let filesRu = await b5.readIdbUserFiles();
      const ruDeadline = Date.now() + 6000;
      while (Date.now() < ruDeadline && !filesRu['/dfconfig.cfg']?.text.includes('Russian')) {
        await sleep(200);
        filesRu = await b5.readIdbUserFiles();
      }
      assert.ok(
        filesRu['/dfconfig.cfg']?.text.includes('Russian'),
        '[U7] Clicking RU header button did not persist g_language Russian'
      );
      await b5.click('.lang-btn[data-lang="English"]');
      await sleep(500);
      const enDeadline = Date.now() + 6000;
      let filesEn = await b5.readIdbUserFiles();
      while (Date.now() < enDeadline && !filesEn['/dfconfig.cfg']?.text.includes('English')) {
        await sleep(200);
        filesEn = await b5.readIdbUserFiles();
      }
      assert.ok(
        filesEn['/dfconfig.cfg']?.text.includes('English'),
        '[U7] Clicking EN header button did not persist g_language English'
      );

      // U7.2: Clean Menu -> Exit -> Yes (no hang, returns to SESSION ENDED)
      for (let i = 0; i < 5; i++) {
        await b5.pressKey('ArrowDown', 'ArrowDown', 40);
      }
      await b5.pressKey('Enter', 'Enter', 13); // ExitMenu
      await sleep(300);
      await b5.pressKey('Enter', 'Enter', 13); // Yes

      const exitDeadline = Date.now() + 8000;
      let exitTitle = '';
      let exitOverlayHidden = true;
      while (Date.now() < exitDeadline) {
        const st = await b5.eval(`({
          title: document.querySelector('#overlay-title')?.textContent || '',
          hidden: document.querySelector('#launch-overlay')?.classList.contains('hidden') ?? true,
        })`);
        exitTitle = st.title;
        exitOverlayHidden = st.hidden;
        if (!exitOverlayHidden && exitTitle === 'SESSION ENDED') break;
        await sleep(150);
      }
      assert.equal(exitOverlayHidden, false, '[U7] Launch overlay did not reappear after Menu -> Exit');
      assert.equal(exitTitle, 'SESSION ENDED', `[U7] Expected SESSION ENDED after Exit, got ${exitTitle}`);

      // U7.3: Reload page -> persisted language & dfconfig skip FirstLanguageMenu
      await b5.cdp('Page.reload', { ignoreCache: false });
      await sleep(600);
      const persistedLsLang = await b5.eval(`localStorage.getItem('d2df_lang')`);
      assert.equal(persistedLsLang, 'English', '[U7] d2df_lang lost across reload');
      const reloadedFiles = await b5.readIdbUserFiles();
      assert.ok(
        reloadedFiles['/dfconfig.cfg']?.text.includes('AceConsole'),
        '[U7] /dfconfig.cfg player name AceConsole lost across reload'
      );

      await b5.bootEngineToMainMenu();
      await sleep(500);
      // Since config exists, FirstLanguageMenu is skipped -> Title Screen: Enter (MainMenu) -> Enter (New Game) -> Enter (1P)
      await b5.pressKey('Enter', 'Enter', 13);
      await b5.pressKey('Enter', 'Enter', 13);
      await b5.pressKey('Enter', 'Enter', 13);
      const relaunch1p = await b5.waitForLog(
        (t) => t.includes('Starting singleplayer game...') || t.includes('ERROR: megawad'),
        15000,
        'relaunch direct 1P without FirstLanguageMenu'
      );
      assert.ok(
        relaunch1p.includes('Starting singleplayer game...'),
        '[U7] Relaunch did not skip FirstLanguageMenu with persisted dfconfig'
      );
      console.log('[U7] PASS: RU-EN switch, clean Menu Exit without hang, and full reload persistence');

      // U8: Reset All Saved Data ("First Launch") wipes IndexedDB & localStorage cleanly
      await b5.eval(`document.querySelector('button[data-drawer="saves"]')?.click()`);
      await sleep(150);
      await b5.click('#btn-reset-all-data');
      await sleep(100);
      await b5.click('#btn-confirm-reset-all');

      const resetDeadline = Date.now() + 8000;
      let afterReset = { files: { '/dfconfig.cfg': {} }, lsKeys: ['x'] };
      while (Date.now() < resetDeadline) {
        const filesNow = await b5.readIdbUserFiles();
        const lsKeys = await b5.eval(`Object.keys(localStorage).filter((k) => k.startsWith('d2df_'))`);
        afterReset = { files: filesNow, lsKeys };
        if (Object.keys(filesNow).length === 0 && lsKeys.length === 0) break;
        await sleep(150);
      }
      assert.equal(Object.keys(afterReset.files).length, 0, '[U8] Reset All Saved Data did not clear userdata store');
      assert.equal(afterReset.lsKeys.length, 0, `[U8] d2df_* localStorage keys remained: ${afterReset.lsKeys.join(', ')}`);

      // Reload after full reset -> FirstLanguageMenu is shown again
      await b5.cdp('Page.reload', { ignoreCache: false });
      await sleep(600);
      await b5.bootEngineToMainMenu();
      await b5.selectEnglishFromFirstLanguageMenu();
      await b5.pressKey('Enter', 'Enter', 13);
      await b5.pressKey('Enter', 'Enter', 13);
      const reset1p = await b5.waitForLog(
        (t) => t.includes('Starting singleplayer game...'),
        15000,
        'first-launch menu after reset'
      );
      assert.ok(reset1p.includes('Starting singleplayer game...'), '[U8] FirstLanguageMenu flow failed after reset');
      assert.equal(b5.exceptions.length, 0, `[U6-U8] Uncaught exceptions: ${b5.exceptions.join('; ')}`);
      console.log('[U8] PASS: Reset All Saved Data restores clean first-launch state');
    } finally {
      await b5.close();
    }

    // ------------------------------------------------------------------
    // U9: Mobile Portrait Layout, Real Touch Controls (VK_*), & Stereo Center Audio
    // ------------------------------------------------------------------
    const b6 = new UxBrowser(
      'UX-MOBILE',
      chromeBin,
      fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-ux-mobile-'))
    );
    try {
      await b6.launch(baseUrl, AUDIO_PAN_SPY_SCRIPT);
      await b6.cdp('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await b6.cdp('Emulation.setTouchEmulationEnabled', {
        enabled: true,
        maxTouchPoints: 5,
      });
      await b6.waitForPlayReady();
      await sleep(200);

      // Verify pre-launch mobile portrait layout does not overflow horizontally
      const preMob = await b6.eval(`(() => {
        const play = document.querySelector('#btn-play')?.getBoundingClientRect();
        const link = document.querySelector('#repo-brand-link')?.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          playVisible: Boolean(play && play.width > 0 && play.bottom <= window.innerHeight && play.top >= 0),
          linkVisible: Boolean(link && link.width > 0 && link.right <= window.innerWidth),
        };
      })()`);
      assert.ok(
        preMob.scrollWidth <= 390,
        `[U9] Mobile portrait header/layout overflows horizontally: scrollWidth=${preMob.scrollWidth}`
      );
      assert.equal(preMob.playVisible, true, '[U9] Play button clipped outside mobile portrait viewport');
      assert.equal(preMob.linkVisible, true, '[U9] Header brand link overflows mobile portrait viewport');

      // Start via real touch tap on #btn-play
      await b6.touchElement('#btn-play');
      await b6.waitForLog((t) => t.includes('Entering the main loop'), 60000, 'mobile main loop');
      await sleep(700);

      // Assert touch overlay is visible and HUD / controls fit without clashing
      const mobLayout = await b6.eval(`(() => {
        const canvas = document.querySelector('#d2df-canvas');
        const overlay = document.querySelector('#touch-overlay');
        const util = document.querySelector('#touch-utility-bar')?.getBoundingClientRect();
        const dpad = document.querySelector('#touch-dpad')?.getBoundingClientRect();
        const act = document.querySelector('#touch-action-cluster')?.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          cw: canvas?.width || 0,
          ch: canvas?.height || 0,
          touchHidden: overlay?.classList.contains('hidden') ?? true,
          utilRight: util?.right || 999,
          utilTop: util?.top ?? -1,
          dpadRight: dpad?.right || 999,
          actLeft: act?.left || 0,
          actRight: act?.right || 999,
          actBottom: act?.bottom || 999,
        };
      })()`);
      assert.equal(mobLayout.touchHidden, false, '[U9] #touch-overlay should be visible on mobile touch device');
      assert.ok(mobLayout.scrollWidth <= 390, `[U9] Running mobile layout overflow: ${mobLayout.scrollWidth}`);
      assert.ok(
        mobLayout.cw >= 640,
        `[U9] Expected logical canvas width >= 640 on mobile so HUD does not dominate screen, got ${mobLayout.cw}x${mobLayout.ch}`
      );
      assert.ok(
        mobLayout.utilRight <= 230,
        `[U9] Utility bar (${mobLayout.utilRight}) overlaps right-hand HUD area`
      );
      assert.ok(
        mobLayout.dpadRight < mobLayout.actLeft,
        `[U9] D-Pad (${mobLayout.dpadRight}) overlaps action cluster (${mobLayout.actLeft})`
      );
      assert.ok(mobLayout.actRight <= 390 && mobLayout.actBottom <= 844, '[U9] Touch controls exceed viewport bounds');

      // Navigate FirstLanguageMenu -> English -> MainMenu -> New Game -> 1P using ONLY real touch inputs
      const downCls = await b6.touchElement('[data-dpad-dir="VK_DOWN"]', 110, true);
      assert.ok(downCls.includes('bg-[#e8482b]/65'), `[U9] D-Pad VK_DOWN did not activate visually: ${downCls}`);
      await b6.touchElement('[data-touch-key="VK_FIRE"]');
      await sleep(700);
      const mobCfg = await b6.readIdbUserFiles();
      assert.ok(
        mobCfg['/dfconfig.cfg']?.text?.includes('g_language English'),
        `[U9] Touch D-Pad VK_DOWN + VK_FIRE did not select English in FirstLanguageMenu (${mobCfg['/dfconfig.cfg']?.text?.slice(0, 200)})`
      );

      await b6.touchElement('[data-touch-key="VK_FIRE"]'); // New Game
      await sleep(350);
      await b6.touchElement('[data-touch-key="VK_FIRE"]'); // 1 Player

      const mob1pLogs = await b6.waitForLog(
        (t) => t.includes('Starting singleplayer game...') || t.includes('ERROR: megawad'),
        15000,
        'mobile 1P launch via real touch controls'
      );
      assert.ok(mob1pLogs.includes('Starting singleplayer game...'), '[U9] Touch controls failed to launch 1P game');
      await sleep(1100);

      // Verify centered menu/music WebAudio stereo pan (pan === 0, never stuck at -1!)
      const menuPanStats = await b6.eval(`window.__audioPanSpy`);
      assert.ok(
        menuPanStats && Array.isArray(menuPanStats.pans) && menuPanStats.pans.length > 0,
        `[U9] Expected WebAudio pan spy to record at least one pan write; got: ${JSON.stringify(menuPanStats)}`
      );
      assert.ok(
        menuPanStats.pans.some((v) => Math.abs(v) < 0.01),
        `[U9] WebAudio menu/music pan was never centered (0.0); got: ${JSON.stringify(menuPanStats.pans.slice(0, 12))}`
      );

      const mobFrame1 = await b6.captureCanvasStats();
      assert.ok(mobFrame1.nonBlackFrac > 0.15, `[U9] Mobile 1P canvas too dark (${mobFrame1.nonBlackFrac})`);

      // Drive live player movement (Left + Right), jump, attack, weapon switch, & activate via real touch controls
      const leftCls = await b6.touchElement('[data-dpad-dir="VK_LEFT"]', 650, true);
      assert.ok(leftCls.includes('bg-[#e8482b]/65'), `[U9] D-Pad VK_LEFT did not activate visually: ${leftCls}`);
      const mobFrameLeft = await b6.captureCanvasStats();

      await b6.touchElement('[data-dpad-dir="VK_RIGHT"]', 650);
      await b6.touchElement('[data-touch-key="VK_JUMP"]', 220);
      const fireCls = await b6.touchElement('[data-touch-key="VK_FIRE"]', 220, true);
      assert.ok(fireCls.includes('bg-[#e8482b]/65'), `[U9] VK_FIRE did not activate visually: ${fireCls}`);
      await b6.touchElement('[data-touch-key="VK_NEXT"]', 90);
      await b6.touchElement('[data-touch-key="VK_OPEN"]', 90);
      const mobFrame2 = await b6.captureCanvasStats();

      const diffLeft = diffRatio(mobFrame1.data, mobFrameLeft.data);
      const diffAfter = diffRatio(mobFrame1.data, mobFrame2.data);
      const diffMid = diffRatio(mobFrameLeft.data, mobFrame2.data);
      const maxPlayDiff = Math.max(diffLeft, diffAfter, diffMid);
      assert.ok(
        maxPlayDiff > 0.002,
        `[U9] Gameplay frame did not change after real touch D-pad/Jump/Fire inputs (left=${diffLeft.toFixed(4)}, after=${diffAfter.toFixed(4)}, mid=${diffMid.toFixed(4)})`
      );

      // Verify top-left ESC utility button opens in-game pause menu cleanly
      await b6.touchElement('[data-touch-key="Escape"]', 100);
      await sleep(300);
      const mobEscFrame = await b6.captureCanvasStats();
      const diffEsc = diffRatio(mobFrame2.data, mobEscFrame.data);
      assert.ok(diffEsc > 0.02, `[U9] Touch ESC button did not open pause menu (diff=${diffEsc.toFixed(4)})`);

      // Verify KEYB button opens mobile text input bar and allows typing + closing
      await b6.touchElement('#touch-btn-kbd', 90);
      await sleep(120);
      const kbdOpen = await b6.eval(`!document.querySelector("#mobile-input-wrap")?.classList.contains("hidden")`);
      assert.equal(kbdOpen, true, '[U9] Touch KEYB button did not open mobile input bar');
      await b6.touchElement('#mobile-text-close', 90);
      await sleep(100);

      // Verify mobile landscape layout (844x390) also scales >= 640x480 cleanly without overlap
      await b6.cdp('Emulation.setDeviceMetricsOverride', {
        width: 844,
        height: 390,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await sleep(300);
      const landLayout = await b6.eval(`(() => {
        const canvas = document.querySelector('#d2df-canvas');
        const dpad = document.querySelector('#touch-dpad')?.getBoundingClientRect();
        const act = document.querySelector('#touch-action-cluster')?.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          cw: canvas?.width || 0,
          ch: canvas?.height || 0,
          dpadRight: dpad?.right || 999,
          actLeft: act?.left || 0,
        };
      })()`);
      assert.ok(landLayout.scrollWidth <= 844, `[U9] Mobile landscape overflow: ${landLayout.scrollWidth}`);
      assert.ok(landLayout.cw >= 640 && landLayout.ch >= 480, `[U9] Mobile landscape canvas too small: ${landLayout.cw}x${landLayout.ch}`);
      assert.ok(landLayout.dpadRight < landLayout.actLeft, `[U9] Landscape D-Pad overlaps action cluster`);

      assert.equal(b6.exceptions.length, 0, `[U9] Uncaught exceptions: ${b6.exceptions.join('; ')}`);
      console.log(
        `[U9] PASS: Mobile portrait (${mobLayout.cw}x${mobLayout.ch}) & landscape (${landLayout.cw}x${landLayout.ch}), touch gameplay (diff=${maxPlayDiff.toFixed(4)}, esc=${diffEsc.toFixed(4)}), & WebAudio pans (${menuPanStats?.pans?.length || 0})`
      );
    } finally {
      await b6.close();
    }

    console.log('[UX-E2E] ALL CHECKS PASSED (U1, U2, U3, U4, U5, U6, U7, U8, U9)');
  } finally {
    await mockBridge.close();
    await mockMaster.close();
    if (staticSrv) await staticSrv.close();
  }
}

main().catch((err) => {
  console.error('[UX-E2E] FAILED:', err);
  process.exit(1);
});
