// Browser Bridge Client (WebSocket binary + HTTP/3 WebTransport Unreliable Datagrams)
// Connects Doom2DF.wasm's virtual 10.201.0.0/16 subnet to the Rust d2df-bridge server for:
//   1. Client Proxy mode: Browser Client -> Bridge -> Native Doom2DF UDP Server
//   2. Reverse Tunnel mode: Native Desktop Clients -> Bridge Public UDP Port -> Hybrid Browser Host

import { beToIpv4, DEFAULT_GAME_PORT, ipv4ToBe, NetRouter } from './router';

export const BRIDGE_PROTOCOL_VERSION = 1;
export const BRIDGE_MSG_UDP_DATAGRAM = 0x01;
export const BRIDGE_FRAME_HEADER_LEN = 10;
export const BRIDGE_MAX_UDP_PAYLOAD = 4096;

export type BridgeMode = 'idle' | 'proxy' | 'tunnel';
export type BridgeTransportKind = 'websocket' | 'webtransport';

export interface BridgePeerInfo {
  virtualIp: string;
  remotePort: number;
  txPackets: number;
  rxPackets: number;
}

export interface BridgeSnapshot {
  mode: BridgeMode;
  transport: BridgeTransportKind | null;
  connected: boolean;
  bridgeUrl: string;
  virtualIp: string;
  targetDisplay: string;
  resolvedTarget: string;
  tunnelId: string;
  publicPort: number;
  gamePort: number;
  statusMessage: string;
  txPackets: number;
  rxPackets: number;
  nativePeers: BridgePeerInfo[];
}

export interface BridgeProxyOptions {
  bridgeUrl: string;
  targetHost: string;
  targetPort: number;
  token?: string;
  certHashHex?: string;
}

export interface BridgeTunnelOptions {
  bridgeUrl: string;
  gamePort?: number;
  token?: string;
  certHashHex?: string;
}

export interface BridgeCallbacks {
  onStateChange?: (snapshot: BridgeSnapshot) => void;
  onError?: (message: string) => void;
}

interface WtBiStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}
interface WtInstance {
  ready: Promise<void>;
  closed: Promise<unknown>;
  datagrams: {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    maxDatagramSize?: number;
  };
  createBidirectionalStream(): Promise<WtBiStream>;
  close(): void;
}
type WtConstructor = new (
  url: string,
  options?: { serverCertificateHashes?: Array<{ algorithm: 'sha-256'; value: BufferSource }> }
) => WtInstance;

export function isWebTransportSupported(): boolean {
  return typeof (globalThis as { WebTransport?: unknown }).WebTransport === 'function';
}

export function validateBridgeUrl(raw: string): { url: string; transport: BridgeTransportKind } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Укажите адрес Bridge-сервера (ws://, wss:// или https:// для WebTransport).');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Некорректный URL Bridge-сервера.');
  }
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return { url: parsed.toString(), transport: 'websocket' };
  }
  if (parsed.protocol === 'https:') {
    return { url: parsed.toString(), transport: 'webtransport' };
  }
  throw new Error('Поддерживаются только протоколы ws://, wss:// или https:// (WebTransport).');
}

export function parseServerAddress(raw: string): { host: string; port: number } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Укажите адрес нативного сервера (например, play.example.com:25666).');
  }
  if (trimmed.includes('://') || trimmed.includes('/') || trimmed.includes('@')) {
    throw new Error('Адрес сервера должен быть в формате host или host:port без протокола.');
  }

  let host = trimmed;
  let port = DEFAULT_GAME_PORT;
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon !== -1) {
    host = trimmed.slice(0, lastColon).trim();
    const portStr = trimmed.slice(lastColon + 1).trim();
    if (!/^\d{1,5}$/.test(portStr)) {
      throw new Error('Некорректный порт сервера.');
    }
    port = Number(portStr);
  }

  if (!host || host.length > 253 || !/^[a-zA-Z0-9._-]+$/.test(host)) {
    throw new Error('Некорректное имя хоста или IP-адрес сервера.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Порт сервера должен быть в диапазоне 1–65535.');
  }
  return { host, port };
}

export function parseCertHashHex(raw: string): Uint8Array | null {
  const clean = raw.replace(/[:\s-]/g, '').trim().toLowerCase();
  if (!clean) return null;
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error('SHA-256 отпечаток сертификата WebTransport должен содержать 64 hex-символа.');
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function encodeBridgeUdpFrame(
  peerIpBe: number,
  srcPort: number,
  dstPort: number,
  payload: Uint8Array
): Uint8Array {
  const out = new Uint8Array(BRIDGE_FRAME_HEADER_LEN + payload.byteLength);
  out[0] = BRIDGE_PROTOCOL_VERSION;
  out[1] = BRIDGE_MSG_UDP_DATAGRAM;
  out[2] = peerIpBe & 0xff;
  out[3] = (peerIpBe >>> 8) & 0xff;
  out[4] = (peerIpBe >>> 16) & 0xff;
  out[5] = (peerIpBe >>> 24) & 0xff;
  out[6] = (srcPort >>> 8) & 0xff;
  out[7] = srcPort & 0xff;
  out[8] = (dstPort >>> 8) & 0xff;
  out[9] = dstPort & 0xff;
  out.set(payload, BRIDGE_FRAME_HEADER_LEN);
  return out;
}

export interface DecodedBridgeUdpFrame {
  peerIpBe: number;
  srcPort: number;
  dstPort: number;
  payload: Uint8Array;
}

export function decodeBridgeUdpFrame(data: Uint8Array): DecodedBridgeUdpFrame | null {
  if (data.byteLength <= BRIDGE_FRAME_HEADER_LEN) return null;
  if (data[0] !== BRIDGE_PROTOCOL_VERSION || data[1] !== BRIDGE_MSG_UDP_DATAGRAM) return null;
  const payloadLen = data.byteLength - BRIDGE_FRAME_HEADER_LEN;
  if (payloadLen > BRIDGE_MAX_UDP_PAYLOAD) return null;
  const peerIpBe = ((data[2] | (data[3] << 8) | (data[4] << 16) | (data[5] << 24)) >>> 0);
  const srcPort = ((data[6] << 8) | data[7]) >>> 0;
  const dstPort = ((data[8] << 8) | data[9]) >>> 0;
  return {
    peerIpBe,
    srcPort,
    dstPort,
    payload: data.subarray(BRIDGE_FRAME_HEADER_LEN),
  };
}

interface TransportHandle {
  id: number;
  kind: BridgeTransportKind;
  sendControl(obj: Record<string, unknown>): void;
  sendDatagram(frame: Uint8Array): void;
  close(): void;
}

interface ServerControlMsg {
  type: string;
  virtual_ip?: string;
  target_port?: number;
  resolved_target?: string;
  transport?: string;
  tunnel_id?: string;
  public_port?: number;
  game_port?: number;
  event?: string;
  remote_port?: number;
  code?: string;
  message?: string;
}

export class BridgeClient {
  private router: NetRouter;
  private cb: BridgeCallbacks;

  private transport: TransportHandle | null = null;
  private nextConnectionId = 0;
  private activeConnectionId = 0;
  private mode: BridgeMode = 'idle';
  private connected = false;
  private bridgeUrl = '';
  private virtualIp = '';
  private virtualIpBe = 0;
  private targetDisplay = '';
  private resolvedTarget = '';
  private tunnelId = '';
  private publicPort = 0;
  private gamePort = DEFAULT_GAME_PORT;
  private statusMessage = 'Мост не подключён';
  private txPackets = 0;
  private rxPackets = 0;
  private nativePeers = new Map<string, BridgePeerInfo>();

  private pendingOpenResolve: ((msg: ServerControlMsg) => void) | null = null;
  private pendingOpenReject: ((err: Error) => void) | null = null;
  private pingTimer = 0;

  constructor(router: NetRouter, cb: BridgeCallbacks = {}) {
    this.router = router;
    this.cb = cb;
  }

  getMode(): BridgeMode {
    return this.mode;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getSnapshot(): BridgeSnapshot {
    return {
      mode: this.mode,
      transport: this.transport?.kind ?? null,
      connected: this.connected,
      bridgeUrl: this.bridgeUrl,
      virtualIp: this.virtualIp,
      targetDisplay: this.targetDisplay,
      resolvedTarget: this.resolvedTarget,
      tunnelId: this.tunnelId,
      publicPort: this.publicPort,
      gamePort: this.gamePort,
      statusMessage: this.statusMessage,
      txPackets: this.txPackets,
      rxPackets: this.rxPackets,
      nativePeers: Array.from(this.nativePeers.values()).map((p) => ({ ...p })),
    };
  }

  private emitState(): void {
    this.cb.onStateChange?.(this.getSnapshot());
  }

  async connectProxy(opts: BridgeProxyOptions): Promise<{
    virtualIp: string;
    targetPort: number;
    resolvedTarget: string;
    transport: BridgeTransportKind;
  }> {
    this.stop();

    const { url, transport: kind } = validateBridgeUrl(opts.bridgeUrl);
    const certHash = opts.certHashHex ? parseCertHashHex(opts.certHashHex) : null;

    this.mode = 'proxy';
    this.bridgeUrl = url;
    this.targetDisplay = `${opts.targetHost}:${opts.targetPort}`;
    this.statusMessage = `Подключение к Bridge (${kind === 'webtransport' ? 'HTTP/3 WebTransport' : 'WebSocket'})...`;
    this.emitState();

    const connId = ++this.nextConnectionId;
    this.activeConnectionId = connId;

    try {
      const transport = await this.openTransport(url, kind, certHash, connId);
      if (this.activeConnectionId !== connId) {
        transport.close();
        throw new Error('Подключение к Bridge было отменено.');
      }
      this.transport = transport;
      const reply = await this.sendControlAndWait(
        {
          type: 'open_proxy',
          target_host: opts.targetHost,
          target_port: opts.targetPort,
          ...(opts.token ? { token: opts.token } : {}),
        },
        'proxy_opened'
      );

      const vip = reply.virtual_ip || '10.201.0.1';
      const vipBe = ipv4ToBe(vip);
      if (vipBe === null) {
        throw new Error(`Bridge вернул некорректный виртуальный IP: ${vip}`);
      }

      this.connected = true;
      this.virtualIp = vip;
      this.virtualIpBe = vipBe;
      this.resolvedTarget = reply.resolved_target || this.targetDisplay;
      this.statusMessage = `Прокси активен: ${vip} ↔ ${this.resolvedTarget}`;
      this.installRouterHook();
      this.startKeepAlivePing();
      this.emitState();

      return {
        virtualIp: vip,
        targetPort: reply.target_port ?? opts.targetPort,
        resolvedTarget: this.resolvedTarget,
        transport: kind,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.stop();
      throw new Error(message);
    }
  }

  async openReverseTunnel(opts: BridgeTunnelOptions): Promise<{
    tunnelId: string;
    publicPort: number;
    gamePort: number;
    transport: BridgeTransportKind;
  }> {
    this.stop();

    const { url, transport: kind } = validateBridgeUrl(opts.bridgeUrl);
    const certHash = opts.certHashHex ? parseCertHashHex(opts.certHashHex) : null;
    const gamePort = opts.gamePort ?? DEFAULT_GAME_PORT;

    this.mode = 'tunnel';
    this.bridgeUrl = url;
    this.gamePort = gamePort;
    this.statusMessage = 'Открытие обратного UDP-туннеля на Bridge...';
    this.emitState();

    const connId = ++this.nextConnectionId;
    this.activeConnectionId = connId;

    try {
      const transport = await this.openTransport(url, kind, certHash, connId);
      if (this.activeConnectionId !== connId) {
        transport.close();
        throw new Error('Подключение к Bridge было отменено.');
      }
      this.transport = transport;
      const reply = await this.sendControlAndWait(
        {
          type: 'open_tunnel',
          game_port: gamePort,
          ...(opts.token ? { token: opts.token } : {}),
        },
        'tunnel_opened'
      );

      this.connected = true;
      this.tunnelId = reply.tunnel_id || 'T000001';
      this.publicPort = reply.public_port ?? 0;
      this.gamePort = reply.game_port ?? gamePort;
      this.statusMessage = `Обратный туннель открыт: UDP порт ${this.publicPort} → локальный ${this.gamePort}`;
      this.installRouterHook();
      this.startKeepAlivePing();
      this.emitState();

      return {
        tunnelId: this.tunnelId,
        publicPort: this.publicPort,
        gamePort: this.gamePort,
        transport: kind,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.stop();
      throw new Error(message);
    }
  }

  stop(): void {
    this.activeConnectionId = ++this.nextConnectionId;
    clearInterval(this.pingTimer);
    this.pingTimer = 0;

    if (this.pendingOpenReject) {
      const reject = this.pendingOpenReject;
      this.pendingOpenResolve = null;
      this.pendingOpenReject = null;
      reject(new Error('Соединение с Bridge закрыто.'));
    }

    this.router.setBridgeHandler(null);

    if (this.transport) {
      try {
        this.transport.sendControl({ type: 'close' });
      } catch {
        // Ignore close send error
      }
      this.transport.close();
      this.transport = null;
    }

    this.mode = 'idle';
    this.connected = false;
    this.virtualIp = '';
    this.virtualIpBe = 0;
    this.targetDisplay = '';
    this.resolvedTarget = '';
    this.tunnelId = '';
    this.publicPort = 0;
    this.txPackets = 0;
    this.rxPackets = 0;
    this.nativePeers.clear();
    this.statusMessage = 'Мост не подключён';
    this.emitState();
  }

  private installRouterHook(): void {
    this.router.setBridgeHandler((dstHostBe, dstPort, srcPort, payload) => {
      if (!this.transport || !this.connected) return false;
      if (payload.byteLength === 0 || payload.byteLength > BRIDGE_MAX_UDP_PAYLOAD) return false;

      if (this.mode === 'proxy' && dstHostBe !== this.virtualIpBe) {
        return false;
      }

      const frame = encodeBridgeUdpFrame(dstHostBe, srcPort, dstPort, payload);
      this.transport.sendDatagram(frame);
      this.txPackets++;

      if (this.mode === 'tunnel') {
        const ipStr = beToIpv4(dstHostBe);
        const peer = this.nativePeers.get(ipStr);
        if (peer) peer.txPackets++;
      }
      return true;
    });
  }

  private startKeepAlivePing(): void {
    clearInterval(this.pingTimer);
    this.pingTimer = window.setInterval(() => {
      if (this.transport && this.connected) {
        this.transport.sendControl({ type: 'ping', ts: Date.now() });
      }
    }, 30_000);
  }

  private handleIncomingDatagram(raw: Uint8Array): void {
    const decoded = decodeBridgeUdpFrame(raw);
    if (!decoded) return;

    this.rxPackets++;
    if (this.mode === 'tunnel') {
      const ipStr = beToIpv4(decoded.peerIpBe);
      let peer = this.nativePeers.get(ipStr);
      if (!peer) {
        peer = { virtualIp: ipStr, remotePort: decoded.srcPort, txPackets: 0, rxPackets: 0 };
        this.nativePeers.set(ipStr, peer);
        this.emitState();
      }
      peer.rxPackets++;
    }

    this.router.deliverIncoming(decoded.peerIpBe, decoded.srcPort, decoded.dstPort, decoded.payload);
  }

  private handleIncomingControl(text: string): void {
    let msg: ServerControlMsg;
    try {
      msg = JSON.parse(text) as ServerControlMsg;
    } catch {
      return;
    }

    if (msg.type === 'error') {
      const errText = msg.message || `Ошибка Bridge (${msg.code || 'unknown'})`;
      if (this.pendingOpenReject) {
        const reject = this.pendingOpenReject;
        this.pendingOpenResolve = null;
        this.pendingOpenReject = null;
        reject(new Error(errText));
      } else {
        this.cb.onError?.(errText);
      }
      return;
    }

    if (msg.type === 'proxy_opened' || msg.type === 'tunnel_opened') {
      if (this.pendingOpenResolve) {
        const resolve = this.pendingOpenResolve;
        this.pendingOpenResolve = null;
        this.pendingOpenReject = null;
        resolve(msg);
      }
      return;
    }

    if (msg.type === 'tunnel_peer' && msg.virtual_ip) {
      if (!this.nativePeers.has(msg.virtual_ip)) {
        this.nativePeers.set(msg.virtual_ip, {
          virtualIp: msg.virtual_ip,
          remotePort: msg.remote_port ?? 0,
          txPackets: 0,
          rxPackets: 0,
        });
        this.emitState();
      }
    }
  }

  private handleTransportClosed(connId: number, reason: string): void {
    if (connId !== this.activeConnectionId || (this.transport && this.transport.id !== connId)) {
      return;
    }
    const wasConnected = this.connected;
    if (this.pendingOpenReject) {
      const reject = this.pendingOpenReject;
      this.pendingOpenResolve = null;
      this.pendingOpenReject = null;
      reject(new Error(reason));
    }
    if (wasConnected) {
      this.stop();
      this.cb.onError?.(reason);
    }
  }

  private sendControlAndWait(
    payload: Record<string, unknown>,
    expectedType: string
  ): Promise<ServerControlMsg> {
    return new Promise((resolve, reject) => {
      if (!this.transport) {
        reject(new Error('Транспорт Bridge не открыт.'));
        return;
      }

      const timer = window.setTimeout(() => {
        if (this.pendingOpenReject) {
          this.pendingOpenResolve = null;
          this.pendingOpenReject = null;
          reject(new Error('Тайм-аут ответа от Bridge-сервера.'));
        }
      }, 10_000);

      this.pendingOpenResolve = (msg) => {
        clearTimeout(timer);
        if (msg.type !== expectedType) {
          reject(new Error(`Неожиданный ответ Bridge: ${msg.type}`));
        } else {
          resolve(msg);
        }
      };
      this.pendingOpenReject = (err) => {
        clearTimeout(timer);
        reject(err);
      };

      this.transport.sendControl(payload);
    });
  }

  private async openTransport(
    url: string,
    kind: BridgeTransportKind,
    certHash: Uint8Array | null,
    connId: number
  ): Promise<TransportHandle> {
    if (kind === 'websocket') {
      return this.openWebSocket(url, connId);
    }
    return this.openWebTransport(url, certHash, connId);
  }

  private openWebSocket(url: string, connId: number): Promise<TransportHandle> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      let opened = false;

      const timer = window.setTimeout(() => {
        if (!opened) {
          try {
            ws.close();
          } catch {
            // Ignore
          }
          reject(new Error('Тайм-аут подключения к WebSocket Bridge.'));
        }
      }, 8000);

      ws.onopen = () => {
        opened = true;
        clearTimeout(timer);
        resolve({
          id: connId,
          kind: 'websocket',
          sendControl: (obj) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(obj));
            }
          },
          sendDatagram: (frame) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(frame);
            }
          },
          close: () => {
            try {
              ws.close();
            } catch {
              // Ignore
            }
          },
        });
      };

      ws.onmessage = (ev) => {
        if (connId !== this.activeConnectionId) return;
        if (typeof ev.data === 'string') {
          this.handleIncomingControl(ev.data);
        } else if (ev.data instanceof ArrayBuffer) {
          this.handleIncomingDatagram(new Uint8Array(ev.data));
        }
      };

      ws.onerror = () => {
        if (!opened) {
          clearTimeout(timer);
          reject(new Error(`Не удалось подключиться к Bridge (${url}).`));
        }
      };

      ws.onclose = () => {
        if (!opened) {
          clearTimeout(timer);
          reject(new Error('Bridge закрыл WebSocket до завершения рукопожатия.'));
        } else {
          this.handleTransportClosed(connId, 'Соединение с Bridge-сервером разорвано.');
        }
      };
    });
  }

  private async openWebTransport(
    url: string,
    certHash: Uint8Array | null,
    connId: number
  ): Promise<TransportHandle> {
    if (!isWebTransportSupported()) {
      throw new Error(
        'Ваш браузер не поддерживает HTTP/3 WebTransport. Используйте WebSocket-адрес (wss:// или ws://).'
      );
    }

    const WtCtor = (globalThis as unknown as { WebTransport: WtConstructor }).WebTransport;
    const wt = new WtCtor(
      url,
      certHash
        ? {
            serverCertificateHashes: [
              { algorithm: 'sha-256', value: certHash.buffer as ArrayBuffer },
            ],
          }
        : undefined
    );

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          wt.close();
        } catch {
          // Ignore
        }
        reject(
          new Error(
            'Тайм-аут подключения к HTTP/3 WebTransport Bridge (возможно, заблокирован UDP/QUIC).'
          )
        );
      }, 8000);

      wt.ready.then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      );
    });

    const bi = await wt.createBidirectionalStream();
    const ctrlWriter = bi.writable.getWriter();
    const ctrlReader = bi.readable.getReader();
    const dgWriter = wt.datagrams.writable.getWriter();
    const dgReader = wt.datagrams.readable.getReader();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let warnedMtu = false;
    let warnedWriteErr = false;

    void (async () => {
      let buf = '';
      try {
        while (true) {
          const { value, done } = await ctrlReader.read();
          if (done) break;
          if (connId !== this.activeConnectionId) break;
          if (value) {
            buf += decoder.decode(value, { stream: true });
            let nl = buf.indexOf('\n');
            while (nl !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line) this.handleIncomingControl(line);
              nl = buf.indexOf('\n');
            }
          }
        }
      } catch {
        // Stream closed
      }
    })();

    void (async () => {
      try {
        while (true) {
          const { value, done } = await dgReader.read();
          if (done) break;
          if (connId !== this.activeConnectionId) break;
          if (value) {
            this.handleIncomingDatagram(value);
          }
        }
      } catch {
        // Datagrams closed
      }
    })();

    void wt.closed.then(
      () => this.handleTransportClosed(connId, 'WebTransport-соединение с Bridge закрыто.'),
      () => this.handleTransportClosed(connId, 'WebTransport-соединение с Bridge разорвано.')
    );

    return {
      id: connId,
      kind: 'webtransport',
      sendControl: (obj) => {
        const bytes = encoder.encode(`${JSON.stringify(obj)}\n`);
        void ctrlWriter.write(bytes).catch((err: unknown) => {
          if (connId === this.activeConnectionId) {
            console.warn('[Bridge/WT] control write error:', err);
          }
        });
      },
      sendDatagram: (frame) => {
        const maxDg = wt.datagrams.maxDatagramSize;
        if (typeof maxDg === 'number' && maxDg > 0 && frame.byteLength > maxDg) {
          if (!warnedMtu) {
            warnedMtu = true;
            const msg = `Пакет ENet (${frame.byteLength} Б) превышает лимит QUIC-датаграмм WebTransport (${maxDg} Б); используйте WebSocket (wss://) при потерях пакетов.`;
            console.warn('[Bridge/WT]', msg);
            this.cb.onError?.(msg);
          }
          return;
        }
        void dgWriter.write(frame).catch((err: unknown) => {
          if (connId === this.activeConnectionId && !warnedWriteErr) {
            warnedWriteErr = true;
            const detail = err instanceof Error ? err.message : String(err);
            console.warn('[Bridge/WT] datagram write error:', detail);
            this.cb.onError?.(`Ошибка отправки датаграммы WebTransport: ${detail}`);
          }
        });
      },
      close: () => {
        try {
          wt.close();
        } catch {
          // Ignore
        }
      },
    };
  }
}
