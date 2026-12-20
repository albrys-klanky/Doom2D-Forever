// Virtual IPv4 UDP Router and d2df_web.net_* WASM import provider for real libenet 1.3.18
//
// Virtual IPv4 address space:
// - 10.200.0.1        : Browser P2P Host
// - 10.200.0.2..254   : Connected WebRTC P2P Browser Clients
// - 10.201.0.0/16     : Reserved for Stage 3 Bridge (native game servers)
// - 10.202.0.0/16     : Reserved for Stage 3 Bridge (master server proxy)
// - 127.0.0.1         : Local loopback

export const VIRTUAL_HOST_IP = '10.200.0.1';
export const DEFAULT_GAME_PORT = 25666;
export const MAX_UDP_PAYLOAD = 65535;
const MAX_RX_QUEUE_PER_SOCKET = 512;
const UDP_FRAME_HEADER_BYTES = 4;

const utf8Decoder = new TextDecoder('utf-8');

/**
 * Parses dotted-quad IPv4 string into network-byte-order uint32 matching ENetAddress.host:
 * memory bytes [a, b, c, d] -> little-endian uint32 (a | b<<8 | c<<16 | d<<24).
 */
export function ipv4ToBe(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    result |= (n & 0xff) << (i * 8);
  }
  return result >>> 0;
}

export function beToIpv4(hostBe: number): string {
  const h = hostBe >>> 0;
  return `${h & 0xff}.${(h >>> 8) & 0xff}.${(h >>> 16) & 0xff}.${(h >>> 24) & 0xff}`;
}

export const VIRTUAL_HOST_IP_BE = ipv4ToBe(VIRTUAL_HOST_IP)!;
export const LOOPBACK_IP_BE = ipv4ToBe('127.0.0.1')!;
export const BROADCAST_IP_BE = 0xffffffff;

/** Returns true only for globally routable unicast IPv4 addresses (blocks loopback/RFC1918/multicast). */
export function isPublicIpv4Be(hostBe: number): boolean {
  const h = hostBe >>> 0;
  const a = h & 0xff;
  const b = (h >>> 8) & 0xff;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}

/**
 * Encapsulates a raw ENet UDP datagram with a 4-byte port header [srcPort_be16, dstPort_be16]
 * for transport over an unordered, unreliable RTCDataChannel.
 */
export function encodeUdpFrame(srcPort: number, dstPort: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(UDP_FRAME_HEADER_BYTES + payload.byteLength);
  out[0] = (srcPort >>> 8) & 0xff;
  out[1] = srcPort & 0xff;
  out[2] = (dstPort >>> 8) & 0xff;
  out[3] = dstPort & 0xff;
  out.set(payload, UDP_FRAME_HEADER_BYTES);
  return out;
}

export interface DecodedUdpFrame {
  srcPort: number;
  dstPort: number;
  payload: Uint8Array;
}

export function decodeUdpFrame(frame: Uint8Array): DecodedUdpFrame | null {
  if (frame.byteLength < UDP_FRAME_HEADER_BYTES) return null;
  const srcPort = ((frame[0] << 8) | frame[1]) >>> 0;
  const dstPort = ((frame[2] << 8) | frame[3]) >>> 0;
  const payload = frame.subarray(UDP_FRAME_HEADER_BYTES);
  return { srcPort, dstPort, payload };
}

export type OutboundRouteHandler = (
  dstHostBe: number,
  dstPort: number,
  srcPort: number,
  payload: Uint8Array
) => boolean;

export type HostResolverHandler = (hostname: string) => number | null;

interface QueuedDatagram {
  srcHostBe: number;
  srcPort: number;
  data: Uint8Array;
}

interface VirtualSocket {
  fd: number;
  type: number;
  boundHostBe: number;
  boundPort: number;
  rxQueue: QueuedDatagram[];
}

export interface NetRouterStats {
  openSockets: number;
  txPackets: number;
  rxPackets: number;
  txBytes: number;
  rxBytes: number;
  droppedRx: number;
}

export class NetRouter {
  private memory: WebAssembly.Memory | null = null;
  private sockets = new Map<number, VirtualSocket>();
  private nextFd = 1;
  private nextEphemeralPort = 49152;
  private localIpBe: number = LOOPBACK_IP_BE;

  private p2pHandler: OutboundRouteHandler | null = null;
  private bridgeHandler: OutboundRouteHandler | null = null; // Explicit BridgeClient (10.201.0.0/16)
  private autoProxyHandler: OutboundRouteHandler | null = null; // Automatic bridge pool (10.202.0.0/16 & public IPv4)
  private externalResolver: HostResolverHandler | null = null;
  private onIncomingWake: (() => void) | null = null;

  private stats: NetRouterStats = {
    openSockets: 0,
    txPackets: 0,
    rxPackets: 0,
    txBytes: 0,
    rxBytes: 0,
    droppedRx: 0,
  };

  setMemory(memory: WebAssembly.Memory): void {
    this.memory = memory;
  }

  setLocalIp(ip: string): void {
    const be = ipv4ToBe(ip);
    if (be !== null) {
      this.localIpBe = be;
    }
  }

  setP2PHandler(handler: OutboundRouteHandler | null): void {
    this.p2pHandler = handler;
  }

  /**
   * Extension point for Stage 3 Bridge (10.201.0.0/16 & 10.202.0.0/16).
   */
  setBridgeHandler(handler: OutboundRouteHandler | null): void {
    this.bridgeHandler = handler;
  }

  /**
   * Automatic multi-target d2df-bridge proxy pool handler for master server
   * discovery (10.202.0.0/16) and public IPv4 game servers picked in-game.
   */
  setAutoProxyHandler(handler: OutboundRouteHandler | null): void {
    this.autoProxyHandler = handler;
  }

  setHostResolver(resolver: HostResolverHandler | null): void {
    this.externalResolver = resolver;
  }

  setOnIncomingWake(cb: (() => void) | null): void {
    this.onIncomingWake = cb;
  }

  getStats(): NetRouterStats {
    return { ...this.stats, openSockets: this.sockets.size };
  }

  resetStats(): void {
    this.stats = {
      openSockets: this.sockets.size,
      txPackets: 0,
      rxPackets: 0,
      txBytes: 0,
      rxBytes: 0,
      droppedRx: 0,
    };
  }

  clearSockets(): void {
    this.sockets.clear();
    this.nextFd = 1;
    this.stats.openSockets = 0;
  }

  private allocateEphemeralPort(): number {
    for (let attempt = 0; attempt < 16384; attempt++) {
      const port = this.nextEphemeralPort++;
      if (this.nextEphemeralPort >= 65535) {
        this.nextEphemeralPort = 49152;
      }
      let used = false;
      for (const s of this.sockets.values()) {
        if (s.boundPort === port) {
          used = true;
          break;
        }
      }
      if (!used) return port;
    }
    return 49152;
  }

  private findSocketByPort(port: number): VirtualSocket | null {
    for (const sock of this.sockets.values()) {
      if (sock.boundPort === port) return sock;
    }
    return null;
  }

  /**
   * Delivers an inbound datagram from a remote WebRTC peer (or loopback) to the local virtual socket.
   */
  deliverIncoming(srcHostBe: number, srcPort: number, dstPort: number, payload: Uint8Array): boolean {
    if (payload.byteLength > MAX_UDP_PAYLOAD) return false;
    const target = this.findSocketByPort(dstPort);
    if (!target) return false;

    if (target.rxQueue.length >= MAX_RX_QUEUE_PER_SOCKET) {
      target.rxQueue.shift();
      this.stats.droppedRx++;
    }

    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    target.rxQueue.push({
      srcHostBe: srcHostBe >>> 0,
      srcPort: srcPort & 0xffff,
      data: copy,
    });

    this.stats.rxPackets++;
    this.stats.rxBytes += copy.byteLength;
    this.onIncomingWake?.();
    return true;
  }

  private isManualBridgeSubnet(hostBe: number): boolean {
    const a = hostBe & 0xff;
    const b = (hostBe >>> 8) & 0xff;
    return a === 10 && b === 201;
  }

  private isMasterProxySubnet(hostBe: number): boolean {
    const a = hostBe & 0xff;
    const b = (hostBe >>> 8) & 0xff;
    return a === 10 && b === 202;
  }

  private isP2PSubnet(hostBe: number): boolean {
    const a = hostBe & 0xff;
    const b = (hostBe >>> 8) & 0xff;
    return a === 10 && b === 200;
  }

  private routeOutbound(sock: VirtualSocket, dstHostBe: number, dstPort: number, payload: Uint8Array): number {
    if (sock.boundPort === 0) {
      sock.boundPort = this.allocateEphemeralPort();
    }

    const srcPort = sock.boundPort;
    const dst = dstHostBe >>> 0;
    const port = dstPort & 0xffff;

    this.stats.txPackets++;
    this.stats.txBytes += payload.byteLength;

    // 1. Loopback or local self-address
    if (dst === LOOPBACK_IP_BE || dst === this.localIpBe) {
      this.deliverIncoming(dst === LOOPBACK_IP_BE ? LOOPBACK_IP_BE : this.localIpBe, srcPort, port, payload);
      return payload.byteLength;
    }

    // 2a. Master / external hostname auto-proxy subnet (10.202.0.0/16)
    if (this.isMasterProxySubnet(dst)) {
      if (this.autoProxyHandler?.(dst, port, srcPort, payload)) {
        return payload.byteLength;
      }
      if (this.bridgeHandler) {
        this.bridgeHandler(dst, port, srcPort, payload);
      }
      return payload.byteLength;
    }

    // 2b. Explicit Stage 3 Bridge subnet (10.201.0.0/16)
    if (this.isManualBridgeSubnet(dst)) {
      if (this.bridgeHandler?.(dst, port, srcPort, payload)) {
        return payload.byteLength;
      }
      if (this.autoProxyHandler) {
        this.autoProxyHandler(dst, port, srcPort, payload);
      }
      return payload.byteLength;
    }

    // 3. Stage 2 WebRTC P2P subnet (10.200.0.0/24) or broadcast (255.255.255.255)
    if (this.isP2PSubnet(dst) || dst === BROADCAST_IP_BE) {
      if (this.p2pHandler) {
        this.p2pHandler(dst, port, srcPort, payload);
      }
      return payload.byteLength;
    }

    // 4. Globally routable IPv4 game servers (e.g. selected from in-game Server Browser)
    if (isPublicIpv4Be(dst) && this.autoProxyHandler) {
      this.autoProxyHandler(dst, port, srcPort, payload);
      return payload.byteLength;
    }

    // Unroutable destination in browser sandbox: drop silently like UDP blackhole (avoid ENet fatal socket error)
    return payload.byteLength;
  }

  private readCString(ptr: number): string {
    if (!this.memory || ptr === 0) return '';
    const mem = new Uint8Array(this.memory.buffer);
    let end = ptr;
    const limit = Math.min(mem.length, ptr + 256);
    while (end < limit && mem[end] !== 0) end++;
    return utf8Decoder.decode(mem.subarray(ptr, end));
  }

  createImports(): Record<string, WebAssembly.ImportValue> {
    return {
      net_socket_create: (sockType: number): number => {
        // ENET_SOCKET_TYPE_DATAGRAM = 2
        if (sockType !== 2 && sockType !== 1) return -1;
        // Keep FDs within POSIX FD_SETSIZE (1..1023) by recycling closed descriptors
        let fd = -1;
        for (let attempt = 0; attempt < 1023; attempt++) {
          const candidate = ((this.nextFd - 1 + attempt) % 1023) + 1;
          if (!this.sockets.has(candidate)) {
            fd = candidate;
            this.nextFd = (candidate % 1023) + 1;
            break;
          }
        }
        if (fd < 0) return -1;
        this.sockets.set(fd, {
          fd,
          type: sockType,
          boundHostBe: 0,
          boundPort: 0,
          rxQueue: [],
        });
        this.stats.openSockets = this.sockets.size;
        return fd;
      },

      net_socket_bind: (fd: number, hostBe: number, port: number): number => {
        const sock = this.sockets.get(fd);
        if (!sock) return -1;

        const targetPort = (port & 0xffff) === 0 ? this.allocateEphemeralPort() : port & 0xffff;
        for (const other of this.sockets.values()) {
          if (other.fd !== fd && other.boundPort === targetPort) {
            return -1;
          }
        }
        sock.boundHostBe = hostBe >>> 0;
        sock.boundPort = targetPort;
        return 0;
      },

      net_socket_get_address: (fd: number, hostOutPtr: number, portOutPtr: number): number => {
        const sock = this.sockets.get(fd);
        if (!sock || !this.memory) return -1;
        const dv = new DataView(this.memory.buffer);
        if (hostOutPtr) dv.setUint32(hostOutPtr, sock.boundHostBe, true);
        if (portOutPtr) dv.setUint32(portOutPtr, sock.boundPort, true);
        return 0;
      },

      net_socket_destroy: (fd: number): number => {
        const existed = this.sockets.delete(fd);
        this.stats.openSockets = this.sockets.size;
        return existed ? 0 : -1;
      },

      net_socket_send: (
        fd: number,
        dstHostBe: number,
        dstPort: number,
        dataPtr: number,
        len: number
      ): number => {
        const sock = this.sockets.get(fd);
        if (!sock || !this.memory) return -1;
        const n = len >>> 0;
        if (n > MAX_UDP_PAYLOAD) return -1;
        const mem = new Uint8Array(this.memory.buffer);
        if (dataPtr < 0 || dataPtr + n > mem.byteLength) return -1;
        const payload = mem.slice(dataPtr, dataPtr + n);
        return this.routeOutbound(sock, dstHostBe >>> 0, dstPort & 0xffff, payload);
      },

      net_socket_receive: (
        fd: number,
        srcHostOutPtr: number,
        srcPortOutPtr: number,
        bufPtr: number,
        maxLen: number
      ): number => {
        const sock = this.sockets.get(fd);
        if (!sock || !this.memory) return -1;
        const pkt = sock.rxQueue.shift();
        if (!pkt) return 0; // EWOULDBLOCK -> ENet expects 0

        const cap = maxLen >>> 0;
        const copyLen = Math.min(pkt.data.byteLength, cap);
        const mem = new Uint8Array(this.memory.buffer);
        if (bufPtr < 0 || bufPtr + copyLen > mem.byteLength) return -1;
        mem.set(pkt.data.subarray(0, copyLen), bufPtr);

        const dv = new DataView(this.memory.buffer);
        if (srcHostOutPtr) dv.setUint32(srcHostOutPtr, pkt.srcHostBe, true);
        if (srcPortOutPtr) dv.setUint32(srcPortOutPtr, pkt.srcPort, true);
        return copyLen;
      },

      net_socket_poll: (fd: number): number => {
        const sock = this.sockets.get(fd);
        if (!sock) return -1;
        // bit 0 = readable, bit 1 = writable
        return (sock.rxQueue.length > 0 ? 1 : 0) | 2;
      },

      net_resolve_host: (namePtr: number, hostOutPtr: number): number => {
        if (!this.memory || !hostOutPtr) return -1;
        const name = this.readCString(namePtr).trim().toLowerCase();
        if (!name) return -1;

        let resolved: number | null = null;
        if (name === 'localhost') {
          resolved = LOOPBACK_IP_BE;
        } else if (name === 'host' || name === 'p2p-host') {
          resolved = VIRTUAL_HOST_IP_BE;
        } else if (this.externalResolver) {
          resolved = this.externalResolver(name);
        }

        if (resolved === null) return -1;
        const dv = new DataView(this.memory.buffer);
        dv.setUint32(hostOutPtr, resolved >>> 0, true);
        return 0;
      },
    };
  }
}
