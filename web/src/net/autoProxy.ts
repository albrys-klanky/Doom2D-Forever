// Automatic multi-target d2df-bridge proxy pool for:
// - Master server discovery (10.202.0.0/16 allocated synchronously on net_resolve_host)
// - Public IPv4 game servers picked from the in-game Server Browser
//
// Each active (targetHost, targetPort) pair opens one WebSocket session to the configured
// d2df-bridge URL (`open_proxy`), buffers initial outbound ENet packets while opening,
// and relays bidirectional 10-byte framed UDP datagrams back to NetRouter.

import {
  BRIDGE_MAX_UDP_PAYLOAD,
  decodeBridgeUdpFrame,
  encodeBridgeUdpFrame,
} from './bridge';
import { beToIpv4, ipv4ToBe, isPublicIpv4Be, NetRouter } from './router';

export { isPublicIpv4Be };

const MAX_AUTO_SESSIONS = 8;
const MAX_PENDING_PACKETS_PER_SESSION = 8;
const IDLE_TIMEOUT_MS = 30_000;
const MASTER_SUBNET_PREFIX = (10 | (202 << 8)) >>> 0;

export function normalizeBridgeWsUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  } else if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:';
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return null;
  }
  return parsed.toString();
}

export interface AutoProxyWebSocketLike {
  binaryType: string;
  readyState: number;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
}

export interface AutoProxyOptions {
  bridgeUrl?: string;
  bridgeToken?: string;
  wsFactory?: (url: string) => AutoProxyWebSocketLike;
  onError?: (msg: string) => void;
  maxSessions?: number;
  idleTimeoutMs?: number;
}

interface PendingPacket {
  srcPort: number;
  payload: Uint8Array;
}

interface AutoProxySession {
  key: string;
  targetHost: string;
  targetPort: number;
  dstHostBe: number;
  ws: AutoProxyWebSocketLike;
  virtualIpBe: number;
  opened: boolean;
  closed: boolean;
  pending: PendingPacket[];
  lastActivityMs: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  txPackets: number;
  rxPackets: number;
}

export class AutoProxyPool {
  private router: NetRouter;
  private bridgeUrl: string | null;
  private bridgeToken: string;
  private wsFactory: (url: string) => AutoProxyWebSocketLike;
  private onError?: (msg: string) => void;
  private maxSessions: number;
  private idleTimeoutMs: number;

  // Master / external hostname -> allocated virtual IPv4 in 10.202.0.1..254
  private hostToVip = new Map<string, number>();
  private vipToHost = new Map<number, string>();
  private nextHostOctet = 1;
  private nextHostThird = 0;

  private sessions = new Map<string, AutoProxySession>();

  constructor(router: NetRouter, opts: AutoProxyOptions = {}) {
    this.router = router;
    this.bridgeUrl = opts.bridgeUrl ? normalizeBridgeWsUrl(opts.bridgeUrl) : null;
    this.bridgeToken = opts.bridgeToken ? opts.bridgeToken.trim() : '';
    this.wsFactory =
      opts.wsFactory ?? ((url) => new WebSocket(url) as unknown as AutoProxyWebSocketLike);
    this.onError = opts.onError;
    this.maxSessions = Math.max(1, opts.maxSessions ?? MAX_AUTO_SESSIONS);
    this.idleTimeoutMs = Math.max(1000, opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
  }

  setBridgeToken(rawToken: string): void {
    this.bridgeToken = rawToken.trim();
  }

  setBridgeUrl(rawUrl: string): void {
    const normalized = normalizeBridgeWsUrl(rawUrl);
    if (normalized !== this.bridgeUrl) {
      this.closeAllSessions();
      this.bridgeUrl = normalized;
    }
  }

  getBridgeUrl(): string | null {
    return this.bridgeUrl;
  }

  /**
   * Synchronously maps an external DNS hostname (e.g. `dfms.doom2d.org`) to a
   * virtual IPv4 in 10.202.0.0/16 so libenet's synchronous `enet_address_set_host`
   * can initiate a connection that AutoProxyPool tunnels over d2df-bridge.
   */
  resolveHostname(hostname: string): number | null {
    const clean = hostname.trim().toLowerCase();
    if (!clean || !this.bridgeUrl) return null;
    // Do not hijack plain IPv4 strings (handled directly in sendOutbound)
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) {
      return ipv4ToBe(clean);
    }
    if (!/^[a-z0-9.-]+$/.test(clean)) return null;

    const existing = this.hostToVip.get(clean);
    if (existing !== undefined) return existing;

    const vipBe =
      (MASTER_SUBNET_PREFIX |
        ((this.nextHostThird & 0xff) << 16) |
        ((this.nextHostOctet & 0xff) << 24)) >>>
      0;
    this.nextHostOctet++;
    if (this.nextHostOctet > 254) {
      this.nextHostOctet = 1;
      this.nextHostThird = (this.nextHostThird + 1) & 0xff;
    }
    this.hostToVip.set(clean, vipBe);
    this.vipToHost.set(vipBe, clean);
    return vipBe;
  }

  lookupHostnameByVip(vipBe: number): string | null {
    return this.vipToHost.get(vipBe >>> 0) ?? null;
  }

  sendOutbound(dstHostBe: number, dstPort: number, srcPort: number, payload: Uint8Array): boolean {
    if (!this.bridgeUrl) return false;
    const port = dstPort & 0xffff;
    if (port === 0 || payload.byteLength === 0 || payload.byteLength > BRIDGE_MAX_UDP_PAYLOAD) {
      return false;
    }

    const dst = dstHostBe >>> 0;
    let targetHost: string | null = this.vipToHost.get(dst) ?? null;
    if (!targetHost) {
      if (!isPublicIpv4Be(dst)) {
        return false;
      }
      targetHost = beToIpv4(dst);
    }

    const key = `${targetHost}:${port}`;
    let session: AutoProxySession | null = this.sessions.get(key) ?? null;
    if (!session || session.closed) {
      session = this.openSession(key, targetHost, port, dst);
      if (!session) return false;
    }

    this.bumpIdleTimer(session);
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);

    if (session.opened && session.virtualIpBe !== 0) {
      const frame = encodeBridgeUdpFrame(session.virtualIpBe, srcPort & 0xffff, port, copy);
      try {
        session.ws.send(frame);
        session.txPackets++;
        return true;
      } catch {
        this.closeSession(session);
        return false;
      }
    }

    if (session.pending.length >= MAX_PENDING_PACKETS_PER_SESSION) {
      session.pending.shift();
    }
    session.pending.push({ srcPort: srcPort & 0xffff, payload: copy });
    return true;
  }

  private openSession(
    key: string,
    targetHost: string,
    targetPort: number,
    dstHostBe: number
  ): AutoProxySession | null {
    if (!this.bridgeUrl) return null;

    if (this.sessions.size >= this.maxSessions) {
      let oldest: AutoProxySession | null = null;
      for (const s of this.sessions.values()) {
        if (!oldest || s.lastActivityMs < oldest.lastActivityMs) {
          oldest = s;
        }
      }
      if (oldest) this.closeSession(oldest);
    }

    let ws: AutoProxyWebSocketLike;
    try {
      ws = this.wsFactory(this.bridgeUrl);
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      this.onError?.(`Auto-proxy failed to open WebSocket: ${String(err)}`);
      return null;
    }

    const session: AutoProxySession = {
      key,
      targetHost,
      targetPort,
      dstHostBe: dstHostBe >>> 0,
      ws,
      virtualIpBe: 0,
      opened: false,
      closed: false,
      pending: [],
      lastActivityMs: Date.now(),
      idleTimer: null,
      txPackets: 0,
      rxPackets: 0,
    };

    this.sessions.set(key, session);
    this.bumpIdleTimer(session);

    ws.onopen = () => {
      if (session.closed) return;
      try {
        const openMsg: {
          type: 'open_proxy';
          target_host: string;
          target_port: number;
          token?: string;
        } = {
          type: 'open_proxy',
          target_host: targetHost,
          target_port: targetPort,
        };
        if (this.bridgeToken) {
          openMsg.token = this.bridgeToken;
        }
        ws.send(JSON.stringify(openMsg));
      } catch {
        this.closeSession(session);
      }
    };

    ws.onmessage = (ev) => {
      if (session.closed) return;
      this.bumpIdleTimer(session);
      if (typeof ev.data === 'string') {
        let msg: { type?: string; virtual_ip?: string; code?: string; message?: string };
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === 'proxy_opened' && typeof msg.virtual_ip === 'string') {
          const vipBe = ipv4ToBe(msg.virtual_ip);
          if (vipBe === null) {
            this.closeSession(session);
            return;
          }
          session.virtualIpBe = vipBe;
          session.opened = true;
          const queued = session.pending.splice(0, session.pending.length);
          for (const pkt of queued) {
            try {
              ws.send(encodeBridgeUdpFrame(vipBe, pkt.srcPort, session.targetPort, pkt.payload));
              session.txPackets++;
            } catch {
              this.closeSession(session);
              return;
            }
          }
        } else if (msg.type === 'error') {
          this.onError?.(
            `Bridge proxy error for ${targetHost}:${targetPort} (${msg.code ?? 'error'}): ${msg.message ?? ''}`.trim()
          );
          this.closeSession(session);
        }
        return;
      }

      const bytes =
        ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : ArrayBuffer.isView(ev.data)
            ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
            : null;
      if (!bytes) return;
      const frame = decodeBridgeUdpFrame(bytes);
      if (!frame) return;
      session.rxPackets++;
      this.router.deliverIncoming(session.dstHostBe, session.targetPort, frame.dstPort, frame.payload);
    };

    ws.onerror = () => {
      if (!session.closed) {
        this.closeSession(session);
      }
    };

    ws.onclose = () => {
      this.closeSession(session);
    };

    return session;
  }

  private bumpIdleTimer(session: AutoProxySession): void {
    session.lastActivityMs = Date.now();
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
    }
    session.idleTimer = setTimeout(() => this.closeSession(session), this.idleTimeoutMs);
  }

  private closeSession(session: AutoProxySession): void {
    if (session.closed) return;
    session.closed = true;
    session.opened = false;
    session.pending.length = 0;
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (this.sessions.get(session.key) === session) {
      this.sessions.delete(session.key);
    }
    try {
      session.ws.close();
    } catch {
      /* ignore */
    }
  }

  closeAllSessions(): void {
    for (const s of Array.from(this.sessions.values())) {
      this.closeSession(s);
    }
  }

  getStats(): { activeSessions: number; mappedHosts: number; txPackets: number; rxPackets: number } {
    let txPackets = 0;
    let rxPackets = 0;
    for (const s of this.sessions.values()) {
      txPackets += s.txPackets;
      rxPackets += s.rxPackets;
    }
    return {
      activeSessions: this.sessions.size,
      mappedHosts: this.hostToVip.size,
      txPackets,
      rxPackets,
    };
  }

  dispose(): void {
    this.closeAllSessions();
    this.hostToVip.clear();
    this.vipToHost.clear();
  }
}
