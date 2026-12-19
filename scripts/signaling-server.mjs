#!/usr/bin/env node
/**
 * Doom 2D Forever Web — Optional Zero-Dependency WebSocket Signaling Server
 *
 * Lightweight RFC 6455 WebSocket room signaling relay for Stage 2 browser-to-browser
 * WebRTC P2P multiplayer. Relays ONLY SDP offers/answers and ICE candidates; game
 * traffic flows directly peer-to-peer over RTCDataChannel.
 *
 * Usage:
 *   node scripts/signaling-server.mjs
 *   PORT=8787 HOST=0.0.0.0 node scripts/signaling-server.mjs
 */

import crypto from 'node:crypto';
import http from 'node:http';

const PORT = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 8787;
const HOST = process.env.HOST || '0.0.0.0';

const ROOM_CODE_REGEX = /^[A-Z0-9]{4,12}$/;
const MAX_PAYLOAD_BYTES = 65536;
const MAX_ROOMS = 1000;
const MAX_PEERS_PER_ROOM = 32;
const MAX_CONNECTIONS = 1000;
const IDLE_TIMEOUT_MS = 120000;
const RATE_WINDOW_MS = 10000;
const RATE_MAX_MESSAGES = 120;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** @type {Map<string, { hostId: string, peers: Map<string, WsClient> }>} */
const rooms = new Map();
/** @type {Set<WsClient>} */
const activeClients = new Set();

/**
 * Minimal RFC 6455 server-side WebSocket wrapper (zero external dependencies).
 */
class WsClient {
  constructor(socket, head = null) {
    this.id = crypto.randomUUID().slice(0, 12);
    this.socket = socket;
    this.roomCode = null;
    this.isHost = false;
    this.closed = false;
    this.rxBuf = Buffer.alloc(0);
    this.fragChunks = null;
    this.fragBytes = 0;
    this.msgTimestamps = [];

    activeClients.add(this);
    socket.setTimeout(IDLE_TIMEOUT_MS, () => this.close(1001));
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('close', () => this.onDisconnect());
    socket.on('error', () => this.onDisconnect());

    if (head && head.length > 0) {
      this.onData(head);
    }
  }

  checkRateLimit() {
    const now = Date.now();
    while (this.msgTimestamps.length > 0 && now - this.msgTimestamps[0] > RATE_WINDOW_MS) {
      this.msgTimestamps.shift();
    }
    if (this.msgTimestamps.length >= RATE_MAX_MESSAGES) {
      return false;
    }
    this.msgTimestamps.push(now);
    return true;
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    this.sendFrame(0x1, payload);
  }

  sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch {
      this.close();
    }
  }

  close(code = 1000) {
    if (this.closed) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    this.sendFrame(0x8, body);
    this.closed = true;
    activeClients.delete(this);
    this.socket.end();
    this.leaveRoom();
  }

  onDisconnect() {
    if (this.closed) return;
    this.closed = true;
    activeClients.delete(this);
    this.leaveRoom();
  }

  onData(chunk) {
    if (this.closed) return;
    if (this.rxBuf.length + chunk.length > MAX_PAYLOAD_BYTES * 2) {
      this.close(1009);
      return;
    }
    this.rxBuf = Buffer.concat([this.rxBuf, chunk]);

    while (this.rxBuf.length >= 2) {
      const b0 = this.rxBuf[0];
      const b1 = this.rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      // Per RFC 6455, client-to-server frames MUST be masked
      if (!masked) {
        this.close(1002);
        return;
      }

      if (payloadLen === 126) {
        if (this.rxBuf.length < 4) return;
        payloadLen = this.rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuf.length < 10) return;
        const bigLen = this.rxBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009);
        return;
      }

      const frameSize = offset + 4 + payloadLen;
      if (this.rxBuf.length < frameSize) return;

      const maskKey = this.rxBuf.subarray(offset, offset + 4);
      const maskedPayload = this.rxBuf.subarray(offset + 4, frameSize);
      const unmasked = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = maskedPayload[i] ^ maskKey[i & 3];
      }

      this.rxBuf = this.rxBuf.subarray(frameSize);

      if (opcode === 0x8) {
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        this.sendFrame(0xA, unmasked);
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }
      if (opcode === 0x1) {
        if (this.fragChunks !== null) {
          this.close(1002);
          return;
        }
        if (fin) {
          if (!this.checkRateLimit()) {
            this.sendJson({ type: 'error', message: 'Превышен лимит сообщений сигналинга.' });
            this.close(1008);
            return;
          }
          this.handleTextMessage(unmasked.toString('utf8'));
        } else {
          this.fragChunks = [unmasked];
          this.fragBytes = unmasked.length;
        }
      } else if (opcode === 0x0) {
        if (this.fragChunks === null) {
          this.close(1002);
          return;
        }
        this.fragBytes += unmasked.length;
        if (this.fragBytes > MAX_PAYLOAD_BYTES) {
          this.fragChunks = null;
          this.fragBytes = 0;
          this.close(1009);
          return;
        }
        this.fragChunks.push(unmasked);
        if (fin) {
          const full = Buffer.concat(this.fragChunks, this.fragBytes);
          this.fragChunks = null;
          this.fragBytes = 0;
          if (!this.checkRateLimit()) {
            this.sendJson({ type: 'error', message: 'Превышен лимит сообщений сигналинга.' });
            this.close(1008);
            return;
          }
          this.handleTextMessage(full.toString('utf8'));
        }
      }
    }
  }

  handleTextMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      this.sendJson({ type: 'error', message: 'Некорректный JSON.' });
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'create') {
      const code = typeof msg.room === 'string' ? msg.room.trim().toUpperCase() : '';
      if (!ROOM_CODE_REGEX.test(code)) {
        this.sendJson({ type: 'error', message: 'Недопустимый код комнаты.' });
        return;
      }
      if (rooms.has(code)) {
        this.sendJson({ type: 'error', message: `Комната ${code} уже занята.` });
        return;
      }
      if (rooms.size >= MAX_ROOMS) {
        this.sendJson({ type: 'error', message: 'Достигнут лимит активных комнат на сервере.' });
        return;
      }
      this.leaveRoom();
      const room = { hostId: this.id, peers: new Map([[this.id, this]]) };
      rooms.set(code, room);
      this.roomCode = code;
      this.isHost = true;
      this.sendJson({ type: 'created', room: code, peerId: this.id });
      return;
    }

    if (msg.type === 'join') {
      const code = typeof msg.room === 'string' ? msg.room.trim().toUpperCase() : '';
      if (!ROOM_CODE_REGEX.test(code)) {
        this.sendJson({ type: 'error', message: 'Недопустимый код комнаты.' });
        return;
      }
      const room = rooms.get(code);
      if (!room) {
        this.sendJson({ type: 'error', message: `Комната ${code} не найдена.` });
        return;
      }
      if (room.peers.size >= MAX_PEERS_PER_ROOM) {
        this.sendJson({ type: 'error', message: 'Комната заполнена.' });
        return;
      }
      this.leaveRoom();
      room.peers.set(this.id, this);
      this.roomCode = code;
      this.isHost = false;
      this.sendJson({ type: 'joined', room: code, peerId: this.id, hostId: room.hostId });
      const host = room.peers.get(room.hostId);
      if (host) {
        host.sendJson({ type: 'peer-joined', peerId: this.id });
      }
      return;
    }

    if (msg.type === 'signal') {
      if (!this.roomCode) return;
      const room = rooms.get(this.roomCode);
      if (!room) return;
      const targetId = typeof msg.to === 'string' ? msg.to : '';
      // Enforce star topology: non-host peers may only signal the room host
      if (!this.isHost && targetId !== room.hostId) return;
      const target = room.peers.get(targetId);
      if (!target || target === this) return;

      const payload = msg.payload;
      if (!payload || typeof payload !== 'object') return;
      if (payload.kind !== 'offer' && payload.kind !== 'answer' && payload.kind !== 'ice') return;

      target.sendJson({ type: 'signal', from: this.id, payload });
      return;
    }

    if (msg.type === 'leave') {
      this.leaveRoom();
    }
  }

  leaveRoom() {
    if (!this.roomCode) return;
    const code = this.roomCode;
    const wasHost = this.isHost;
    this.roomCode = null;
    this.isHost = false;

    const room = rooms.get(code);
    if (!room) return;
    room.peers.delete(this.id);

    if (wasHost) {
      for (const peer of room.peers.values()) {
        peer.sendJson({ type: 'peer-left', peerId: this.id });
        peer.roomCode = null;
      }
      rooms.delete(code);
    } else {
      const host = room.peers.get(room.hostId);
      if (host) {
        host.sendJson({ type: 'peer-left', peerId: this.id });
      }
      if (room.peers.size === 0) {
        rooms.delete(code);
      }
    }
  }
}

export function createSignalingServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
      return;
    }
    res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Doom 2D Forever WebRTC Signaling Server (WebSocket Upgrade Required)\n');
  });

  server.on('upgrade', (req, socket, head) => {
    if (activeClients.size >= MAX_CONNECTIONS) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers['upgrade'] || '').toLowerCase();
    if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim()) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(key.trim() + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    new WsClient(socket, head);
  });

  return server;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  const server = createSignalingServer();
  server.listen(PORT, HOST, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
    console.log(`[d2df-signaling] Listening on ws://${HOST}:${actualPort}`);
  });
}
