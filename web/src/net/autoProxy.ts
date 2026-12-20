// Automatic multi-target d2df-bridge proxy pool for:
// - Master server discovery (10.202.0.0/16 allocated synchronously on net_resolve_host)
// - Public IPv4 game servers picked from the in-game Server Browser
//
// Each active (targetHost, targetPort) pair opens a WebSocket session to the configured
// d2df-bridge URL (`open_proxy`), buffers initial outbound ENet packets while opening,
// and relays bidirectional 10-byte framed UDP datagrams back to NetRouter.
//
// To stay reliable through shared/WARP egress where individual UDP 5-tuples can be
// rate-limited or blackholed (while fresh ephemeral ports succeed in <100ms), sessions
// that have received zero replies stagger fresh hedged bridge legs (rotating old
// unanswered legs to keep concurrency bounded). The instant the first reply arrives on
// any leg, that leg is pinned as the winner and all other legs are closed immediately.
// Targets rejected with `target_blocked` / `unauthorized` are negatively cached briefly
// so ENet retries do not spam open_proxy requests.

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
const HEDGE_DELAY_MS = 350;
const MAX_HEDGE_LEGS = 8;
const MAX_CONCURRENT_HEDGE_LEGS = 3;
const BLOCKED_TARGET_TTL_MS = 60_000;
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
  wsFactory?: (url: string) => AutoProxyWebSocketLike;
  onError?: (msg: string) => void;
  maxSessions?: number;
  idleTimeoutMs?: number;
  hedgeDelayMs?: number;
  maxHedgeLegs?: number;
  maxConcurrentHedgeLegs?: number;
  blockedTargetTtlMs?: number;
}

interface PendingPacket {
  srcPort: number;
  payload: Uint8Array;
}

interface ProxyLeg {
  ws: AutoProxyWebSocketLike;
  virtualIpBe: number;
  opened: boolean;
  closed: boolean;
  pending: PendingPacket[];
}

interface AutoProxySession {
  key: string;
  targetHost: string;
  targetPort: number;
  dstHostBe: number;
  closed: boolean;
  legs: ProxyLeg[];
  winnerLeg: ProxyLeg | null;
  totalLegsSpawned: number;
  lastLegSpawnMs: number;
  lastInitialPacket: PendingPacket | null;
  hedgeTimer: ReturnType<typeof setTimeout> | null;
  lastActivityMs: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  txPackets: number;
  rxPackets: number;
}

export class AutoProxyPool {
  private router: NetRouter;
  private bridgeUrl: string | null;
  private wsFactory: (url: string) => AutoProxyWebSocketLike;
  private onError?: (msg: string) => void;
  private maxSessions: number;
  private idleTimeoutMs: number;
  private hedgeDelayMs: number;
  private maxHedgeLegs: number;
  private maxConcurrentHedgeLegs: number;
  private blockedTargetTtlMs: number;

  // Master / external hostname -> allocated virtual IPv4 in 10.202.0.1..254
  private hostToVip = new Map<string, number>();
  private vipToHost = new Map<number, string>();
  private nextHostOctet = 1;
  private nextHostThird = 0;

  private sessions = new Map<string, AutoProxySession>();
  private blockedUntil = new Map<string, number>();

  constructor(router: NetRouter, opts: AutoProxyOptions = {}) {
    this.router = router;
    this.bridgeUrl = opts.bridgeUrl ? normalizeBridgeWsUrl(opts.bridgeUrl) : null;
    this.wsFactory =
      opts.wsFactory ?? ((url) => new WebSocket(url) as unknown as AutoProxyWebSocketLike);
    this.onError = opts.onError;
    this.maxSessions = Math.max(1, opts.maxSessions ?? MAX_AUTO_SESSIONS);
    this.idleTimeoutMs = Math.max(1000, opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
    this.hedgeDelayMs = Math.max(0, opts.hedgeDelayMs ?? HEDGE_DELAY_MS);
    this.maxHedgeLegs = Math.max(1, opts.maxHedgeLegs ?? MAX_HEDGE_LEGS);
    this.maxConcurrentHedgeLegs = Math.max(
      1,
      opts.maxConcurrentHedgeLegs ?? MAX_CONCURRENT_HEDGE_LEGS
    );
    this.blockedTargetTtlMs = Math.max(0, opts.blockedTargetTtlMs ?? BLOCKED_TARGET_TTL_MS);
  }

  setBridgeUrl(rawUrl: string): void {
    const normalized = normalizeBridgeWsUrl(rawUrl);
    if (normalized !== this.bridgeUrl) {
      this.closeAllSessions();
      this.blockedUntil.clear();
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
    const blockedExpiry = this.blockedUntil.get(key);
    if (blockedExpiry !== undefined) {
      if (Date.now() < blockedExpiry) {
        return false;
      }
      this.blockedUntil.delete(key);
    }

    let session: AutoProxySession | null = this.sessions.get(key) ?? null;
    if (
      session &&
      !session.closed &&
      session.winnerLeg === null &&
      session.totalLegsSpawned >= this.maxHedgeLegs &&
      session.hedgeTimer === null &&
      Date.now() - session.lastLegSpawnMs >= Math.max(1000, this.hedgeDelayMs * 2)
    ) {
      this.closeSession(session);
      session = null;
    }
    if (!session || session.closed) {
      session = this.openSession(key, targetHost, port, dst);
      if (!session) return false;
    }

    this.bumpIdleTimer(session);
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    const pkt: PendingPacket = { srcPort: srcPort & 0xffff, payload: copy };

    // Once a leg has answered, pin all subsequent traffic strictly to it.
    if (session.winnerLeg) {
      return this.sendOnLeg(session, session.winnerLeg, pkt);
    }

    session.lastInitialPacket = pkt;
    const activeLegs = session.legs.filter((l) => !l.closed);
    if (activeLegs.length === 0) {
      const leg = this.spawnLeg(session);
      if (!leg) {
        this.closeSession(session);
        return false;
      }
      this.enqueueOnLeg(leg, pkt);
      this.scheduleHedge(session);
      return true;
    }

    let sentAny = false;
    for (const leg of activeLegs) {
      if (leg.opened && leg.virtualIpBe !== 0) {
        if (this.sendOnLeg(session, leg, pkt)) sentAny = true;
      } else {
        this.enqueueOnLeg(leg, pkt);
        sentAny = true;
      }
    }
    this.scheduleHedge(session);
    return sentAny;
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

    const session: AutoProxySession = {
      key,
      targetHost,
      targetPort,
      dstHostBe: dstHostBe >>> 0,
      closed: false,
      legs: [],
      winnerLeg: null,
      totalLegsSpawned: 0,
      lastLegSpawnMs: 0,
      lastInitialPacket: null,
      hedgeTimer: null,
      lastActivityMs: Date.now(),
      idleTimer: null,
      txPackets: 0,
      rxPackets: 0,
    };

    this.sessions.set(key, session);
    const firstLeg = this.spawnLeg(session);
    if (!firstLeg) {
      this.sessions.delete(key);
      return null;
    }
    this.bumpIdleTimer(session);
    return session;
  }

  private spawnLeg(session: AutoProxySession): ProxyLeg | null {
    if (!this.bridgeUrl || session.closed) return null;

    // Rotate oldest unanswered leg to keep concurrent sockets per target bounded.
    while (!session.winnerLeg && session.legs.filter((l) => !l.closed).length >= this.maxConcurrentHedgeLegs) {
      const oldestOpen = session.legs.find((l) => !l.closed);
      if (!oldestOpen) break;
      this.closeLeg(session, oldestOpen);
    }

    let ws: AutoProxyWebSocketLike;
    try {
      ws = this.wsFactory(this.bridgeUrl);
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      this.onError?.(`Auto-proxy failed to open WebSocket: ${String(err)}`);
      return null;
    }

    const leg: ProxyLeg = {
      ws,
      virtualIpBe: 0,
      opened: false,
      closed: false,
      pending: [],
    };
    session.legs.push(leg);
    session.totalLegsSpawned++;
    session.lastLegSpawnMs = Date.now();

    ws.onopen = () => {
      if (session.closed || leg.closed) return;
      try {
        ws.send(
          JSON.stringify({
            type: 'open_proxy',
            target_host: session.targetHost,
            target_port: session.targetPort,
          })
        );
      } catch {
        this.handleLegFailure(session, leg);
      }
    };

    ws.onmessage = (ev) => {
      if (session.closed || leg.closed) return;
      if (session.winnerLeg !== null && session.winnerLeg !== leg) return;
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
            this.handleLegFailure(session, leg);
            return;
          }
          leg.virtualIpBe = vipBe;
          leg.opened = true;
          const queued = leg.pending.splice(0, leg.pending.length);
          for (const pkt of queued) {
            if (!this.sendOnLeg(session, leg, pkt)) {
              return;
            }
          }
        } else if (msg.type === 'error') {
          const code = msg.code ?? 'error';
          this.onError?.(
            `Bridge proxy error for ${session.targetHost}:${session.targetPort} (${code}): ${msg.message ?? ''}`.trim()
          );
          if (code === 'target_blocked' || code === 'unauthorized') {
            if (this.blockedTargetTtlMs > 0) {
              this.blockedUntil.set(session.key, Date.now() + this.blockedTargetTtlMs);
            }
            this.closeSession(session);
          } else {
            this.handleLegFailure(session, leg);
          }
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

      // Pin the first leg that returns real UDP data and tear down all losing hedges.
      if (session.winnerLeg === null) {
        session.winnerLeg = leg;
        this.clearHedgeTimer(session);
        for (const other of session.legs) {
          if (other !== leg && !other.closed) {
            this.closeLeg(session, other);
          }
        }
      }

      session.rxPackets++;
      this.router.deliverIncoming(session.dstHostBe, session.targetPort, frame.dstPort, frame.payload);
    };

    ws.onerror = () => {
      this.handleLegFailure(session, leg);
    };

    ws.onclose = () => {
      this.handleLegFailure(session, leg);
    };

    return leg;
  }

  private enqueueOnLeg(leg: ProxyLeg, pkt: PendingPacket): void {
    if (leg.pending.length >= MAX_PENDING_PACKETS_PER_SESSION) {
      leg.pending.shift();
    }
    leg.pending.push(pkt);
  }

  private sendOnLeg(session: AutoProxySession, leg: ProxyLeg, pkt: PendingPacket): boolean {
    if (leg.closed || !leg.opened || leg.virtualIpBe === 0) {
      return false;
    }
    const frame = encodeBridgeUdpFrame(leg.virtualIpBe, pkt.srcPort, session.targetPort, pkt.payload);
    try {
      leg.ws.send(frame);
      session.txPackets++;
      return true;
    } catch {
      this.handleLegFailure(session, leg);
      return false;
    }
  }

  private scheduleHedge(session: AutoProxySession): void {
    if (
      session.closed ||
      session.winnerLeg !== null ||
      session.hedgeTimer !== null ||
      this.hedgeDelayMs <= 0 ||
      session.totalLegsSpawned >= this.maxHedgeLegs
    ) {
      return;
    }
    session.hedgeTimer = setTimeout(() => {
      session.hedgeTimer = null;
      if (
        session.closed ||
        session.winnerLeg !== null ||
        session.totalLegsSpawned >= this.maxHedgeLegs ||
        !session.lastInitialPacket
      ) {
        return;
      }
      const nextLeg = this.spawnLeg(session);
      if (nextLeg) {
        this.enqueueOnLeg(nextLeg, {
          srcPort: session.lastInitialPacket.srcPort,
          payload: session.lastInitialPacket.payload,
        });
      }
      if (session.totalLegsSpawned < this.maxHedgeLegs) {
        this.scheduleHedge(session);
      }
    }, this.hedgeDelayMs);
  }

  private clearHedgeTimer(session: AutoProxySession): void {
    if (session.hedgeTimer !== null) {
      clearTimeout(session.hedgeTimer);
      session.hedgeTimer = null;
    }
  }

  private handleLegFailure(session: AutoProxySession, leg: ProxyLeg): void {
    if (leg.closed) return;
    this.closeLeg(session, leg);
    if (session.closed) return;
    if (session.winnerLeg === leg) {
      this.closeSession(session);
      return;
    }
    const hasOpenLeg = session.legs.some((l) => !l.closed);
    if (!hasOpenLeg && session.hedgeTimer === null) {
      this.closeSession(session);
    }
  }

  private closeLeg(session: AutoProxySession, leg: ProxyLeg): void {
    if (leg.closed) return;
    leg.closed = true;
    leg.opened = false;
    leg.pending.length = 0;
    try {
      leg.ws.close();
    } catch {
      /* ignore */
    }
    // Keep only active/winner legs referenced so long retry cycles do not grow the array.
    if (session.legs.length > this.maxConcurrentHedgeLegs * 2) {
      session.legs = session.legs.filter((l) => !l.closed || l === session.winnerLeg);
    }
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
    session.winnerLeg = null;
    session.lastInitialPacket = null;
    this.clearHedgeTimer(session);
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (this.sessions.get(session.key) === session) {
      this.sessions.delete(session.key);
    }
    for (const leg of session.legs) {
      this.closeLeg(session, leg);
    }
    session.legs.length = 0;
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
    this.blockedUntil.clear();
    this.hostToVip.clear();
    this.vipToHost.clear();
  }
}
