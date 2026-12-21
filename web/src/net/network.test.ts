import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_FRAME_HEADER_LEN,
  decodeBridgeUdpFrame,
  encodeBridgeUdpFrame,
  parseCertHashHex,
  parseServerAddress,
  validateBridgeUrl,
} from './bridge';
import {
  AutoProxyPool,
  normalizeBridgeWsUrl,
  type AutoProxyWebSocketLike,
} from './autoProxy';
import {
  beToIpv4,
  decodeUdpFrame,
  encodeUdpFrame,
  ipv4ToBe,
  isPublicIpv4Be,
  NetRouter,
  VIRTUAL_HOST_IP,
} from './router';
import {
  decodeManualSdp,
  encodeManualSdp,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
  validateSignalingUrl,
} from './signaling';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIGNALING_SCRIPT = path.resolve(__dirname, '../../../scripts/signaling-server.mjs');

describe('NetRouter Virtual IPv4 UDP & ENet Socket Layer', () => {
  it('converts IPv4 dotted-quad <-> ENet network byte order uint32 identically to C', () => {
    expect(ipv4ToBe('0.0.0.0')).toBe(0x00000000);
    expect(ipv4ToBe('127.0.0.1')).toBe(0x0100007f);
    expect(ipv4ToBe('10.200.0.1')).toBe(0x0100c80a);
    expect(ipv4ToBe('10.201.0.42')).toBe(0x2a00c90a);
    expect(ipv4ToBe('255.255.255.255')).toBe(0xffffffff);
    expect(beToIpv4(0x2a00c90a)).toBe('10.201.0.42');
    expect(ipv4ToBe('256.0.0.1')).toBeNull();
    expect(ipv4ToBe('1.2.3')).toBeNull();
  });

  it('routes loopback, 10.200/24 P2P, and 10.201/16 Bridge packets & triggers wake callback', () => {
    const router = new NetRouter();
    const mem = new WebAssembly.Memory({ initial: 1 });
    router.setMemory(mem);
    const imp = router.createImports() as Record<string, (...args: any[]) => any>;

    const p2pTx: Array<{ dst: number; port: number; data: Uint8Array }> = [];
    const bridgeTx: Array<{ dst: number; port: number; data: Uint8Array }> = [];
    const wakeSpy = vi.fn();

    router.setP2PHandler((dst, port, _src, payload) => {
      p2pTx.push({ dst, port, data: payload });
      return true;
    });
    router.setBridgeHandler((dst, port, _src, payload) => {
      bridgeTx.push({ dst, port, data: payload });
      return true;
    });
    router.setOnIncomingWake(wakeSpy);

    const fd1 = imp.net_socket_create(2);
    const fd2 = imp.net_socket_create(2);
    expect(imp.net_socket_bind(fd1, 0, 25666)).toBe(0);
    expect(imp.net_socket_bind(fd2, 0, 25667)).toBe(0);

    const u8 = new Uint8Array(mem.buffer);
    u8.set([1, 2, 3, 4], 100);

    // 1) Loopback delivery fd1 -> fd2
    expect(imp.net_socket_send(fd1, ipv4ToBe('127.0.0.1')!, 25667, 100, 4)).toBe(4);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(imp.net_socket_poll(fd2)).toBe(3); // readable(1) | writable(2)
    expect(imp.net_socket_receive(fd2, 200, 204, 300, 64)).toBe(4);
    expect(Array.from(u8.subarray(300, 304))).toEqual([1, 2, 3, 4]);

    // 2) P2P subnet (10.200.0.1)
    expect(imp.net_socket_send(fd1, ipv4ToBe(VIRTUAL_HOST_IP)!, 25666, 100, 4)).toBe(4);
    expect(p2pTx.length).toBe(1);
    expect(p2pTx[0].dst).toBe(ipv4ToBe('10.200.0.1'));

    // 3) Bridge subnet (10.201.0.1)
    expect(imp.net_socket_send(fd1, ipv4ToBe('10.201.0.1')!, 25666, 100, 4)).toBe(4);
    expect(bridgeTx.length).toBe(1);
    expect(bridgeTx[0].dst).toBe(ipv4ToBe('10.201.0.1'));

    // UDP frame codec roundtrip
    const frame = encodeUdpFrame(49152, 25666, new Uint8Array([9, 8, 7]));
    const dec = decodeUdpFrame(frame);
    expect(dec).not.toBeNull();
    expect(dec!.srcPort).toBe(49152);
    expect(dec!.dstPort).toBe(25666);
    expect(Array.from(dec!.payload)).toEqual([9, 8, 7]);
  });

  it('recycles FDs within POSIX FD_SETSIZE (1..1023) and rejects exhaustion cleanly', () => {
    const router = new NetRouter();
    const imp = router.createImports() as Record<string, (...args: any[]) => any>;
    const fds: number[] = [];

    for (let i = 0; i < 1023; i++) {
      const fd = imp.net_socket_create(2);
      expect(fd).toBeGreaterThanOrEqual(1);
      expect(fd).toBeLessThanOrEqual(1023);
      fds.push(fd);
    }
    // 1024th socket must return -1 (exhausted)
    expect(imp.net_socket_create(2)).toBe(-1);

    // Destroy one FD and verify it is recycled
    expect(imp.net_socket_destroy(fds[42])).toBe(0);
    const recycled = imp.net_socket_create(2);
    expect(recycled).toBe(fds[42]);
  });
});

describe('Bridge Protocol Frame Parity & Validation', () => {
  it('encodes/decodes 10-byte Bridge UDP frames matching Rust bridge/src/protocol.rs', () => {
    const peerIpBe = ipv4ToBe('10.201.0.5')!; // bytes [10, 201, 0, 5]
    const payload = new Uint8Array([0x01, 0x02, 0xde, 0xad, 0xbe, 0xef]);
    const frame = encodeBridgeUdpFrame(peerIpBe, 51234, 25666, payload);

    expect(frame.byteLength).toBe(BRIDGE_FRAME_HEADER_LEN + payload.byteLength);
    // Header layout: [version=1, type=1, ip0, ip1, ip2, ip3, srcHi, srcLo, dstHi, dstLo]
    expect(Array.from(frame.subarray(0, 10))).toEqual([
      1, 1, 10, 201, 0, 5, 0xc8, 0x22, 0x64, 0x42,
    ]);

    const decoded = decodeBridgeUdpFrame(frame);
    expect(decoded).not.toBeNull();
    expect(decoded!.peerIpBe).toBe(peerIpBe);
    expect(decoded!.srcPort).toBe(51234);
    expect(decoded!.dstPort).toBe(25666);
    expect(Array.from(decoded!.payload)).toEqual(Array.from(payload));

    // Reject truncated, wrong-version, and >4096B frames
    expect(decodeBridgeUdpFrame(new Uint8Array(10))).toBeNull();
    const badVer = frame.slice();
    badVer[0] = 2;
    expect(decodeBridgeUdpFrame(badVer)).toBeNull();
    expect(decodeBridgeUdpFrame(new Uint8Array(BRIDGE_FRAME_HEADER_LEN + 4097))).toBeNull();
  });

  it('validates bridge URLs, server addresses, and SHA-256 cert hashes', () => {
    expect(validateBridgeUrl('wss://bridge.example.com/ws').transport).toBe('websocket');
    expect(validateBridgeUrl('https://bridge.example.com:4433/wt').transport).toBe('webtransport');
    expect(() => validateBridgeUrl('http://insecure.example.com')).toThrow();

    expect(parseServerAddress('play.doom2d.org')).toEqual({ host: 'play.doom2d.org', port: 25666 });
    expect(parseServerAddress('198.51.100.10:25700')).toEqual({ host: '198.51.100.10', port: 25700 });
    expect(() => parseServerAddress('http://evil.com:25666')).toThrow();
    expect(() => parseServerAddress('host:99999')).toThrow();

    const hash = parseCertHashHex('aa:bb:'.repeat(16));
    expect(hash).toHaveLength(32);
    expect(() => parseCertHashHex('not-hex')).toThrow();
  });
});

describe('Manual SDP Codec (gzip + zip-bomb defense) & Room Codes', () => {
  it('roundtrips compressed SDP offer/answer and rejects decompressed >64 KiB zip bombs', async () => {
    const sdp = 'v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';
    const token = await encodeManualSdp('offer', sdp);
    expect(token.startsWith('D2DF1:')).toBe(true);
    const decoded = await decodeManualSdp(token);
    expect(decoded).toEqual({ v: 1, t: 'offer', s: sdp });

    // Construct a small gzip bomb (>64 KiB of zeros compressed to ~150 bytes)
    const bombPayload = new Uint8Array(96 * 1024);
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    await writer.write(bombPayload);
    await writer.close();
    const gzBytes = new Uint8Array(await new Response(cs.readable).arrayBuffer());
    const b64url = Buffer.from(gzBytes).toString('base64url');
    await expect(decodeManualSdp(`D2DF1:z:${b64url}`)).rejects.toMatchObject({ code: 'SDP_TOO_LARGE' });
  });

  it('normalizes and validates room codes & signaling URLs', () => {
    const code = generateRoomCode(6);
    expect(isValidRoomCode(code)).toBe(true);
    expect(normalizeRoomCode(' ab-12_cd ')).toBe('AB12CD');
    expect(isValidRoomCode('AB')).toBe(false);
    expect(validateSignalingUrl('wss://sig.doom2d.org')).toBe('wss://sig.doom2d.org/');
    expect(() => validateSignalingUrl('https://sig.doom2d.org')).toThrow();
  });
});

describe('Live scripts/signaling-server.mjs Integration', () => {
  it('enforces star topology, relays host<->client signals, and tears down room on host exit', async () => {
    const proc = spawn(process.execPath, [SIGNALING_SCRIPT], {
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderrBuf = '';
    proc.stderr.on('data', (d) => {
      stderrBuf += String(d);
    });

    const port = await new Promise<number>((resolve, reject) => {
      let stdoutBuf = '';
      const timer = setTimeout(
        () => reject(new Error(`signaling server startup timeout\nstderr: ${stderrBuf}`)),
        5000
      );
      proc.stdout.on('data', (d) => {
        stdoutBuf += String(d);
        const m = stdoutBuf.match(/Listening on ws:\/\/127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      proc.on('exit', (c) => {
        clearTimeout(timer);
        reject(new Error(`signaling server exited early (${c})\nstderr: ${stderrBuf}`));
      });
    });

    const openWs = () =>
      new Promise<{ ws: WebSocket; msgs: any[]; nextMsg: () => Promise<any> }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        const msgs: any[] = [];
        const waiters: Array<(m: any) => void> = [];
        ws.addEventListener('message', (ev) => {
          const parsed = JSON.parse(String(ev.data));
          if (waiters.length > 0) waiters.shift()!(parsed);
          else msgs.push(parsed);
        });
        ws.addEventListener('open', () =>
          resolve({
            ws,
            msgs,
            nextMsg: () =>
              msgs.length > 0
                ? Promise.resolve(msgs.shift()!)
                : new Promise((res, rej) => {
                    const t = setTimeout(() => rej(new Error('ws message timeout')), 4000);
                    waiters.push((m) => {
                      clearTimeout(t);
                      res(m);
                    });
                  }),
          })
        );
        ws.addEventListener('error', (e) => reject(e));
      });

    try {
      const host = await openWs();
      host.ws.send(JSON.stringify({ type: 'create', room: 'TEST42' }));
      const created = await host.nextMsg();
      expect(created.type).toBe('created');
      expect(created.room).toBe('TEST42');

      const c1 = await openWs();
      c1.ws.send(JSON.stringify({ type: 'join', room: 'TEST42' }));
      const j1 = await c1.nextMsg();
      expect(j1.type).toBe('joined');
      expect(j1.hostId).toBe(created.peerId);
      const pj1 = await host.nextMsg();
      expect(pj1).toEqual({ type: 'peer-joined', peerId: j1.peerId });

      const c2 = await openWs();
      c2.ws.send(JSON.stringify({ type: 'join', room: 'TEST42' }));
      const j2 = await c2.nextMsg();
      expect(j2.type).toBe('joined');
      await host.nextMsg(); // peer-joined for c2

      // Star topology: client-to-client signal MUST be dropped (never delivered to c2)
      c1.ws.send(JSON.stringify({ type: 'signal', to: j2.peerId, payload: { kind: 'offer', sdp: 'v=0\r\n' } }));

      // Star topology: client-to-host signal MUST be relayed
      c1.ws.send(JSON.stringify({ type: 'signal', to: created.peerId, payload: { kind: 'offer', sdp: 'v=0\r\n' } }));
      const relayed = await host.nextMsg();
      expect(relayed).toEqual({
        type: 'signal',
        from: j1.peerId,
        payload: { kind: 'offer', sdp: 'v=0\r\n' },
      });

      expect(c2.msgs).toHaveLength(0);

      // Host leaving notifies clients
      host.ws.close();
      const left1 = await c1.nextMsg();
      expect(left1.type).toBe('peer-left');
      expect(left1.peerId).toBe(created.peerId);

      c1.ws.close();
      c2.ws.close();
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) {
        await new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          }, 2000);
          proc.once('exit', () => {
            clearTimeout(killTimer);
            resolve();
          });
          try { proc.kill('SIGTERM'); } catch { clearTimeout(killTimer); resolve(); }
        });
      }
    }
  });
});

describe('AutoProxyPool (master server & public IPv4 bridge routing)', () => {
  class FakeWs implements AutoProxyWebSocketLike {
    binaryType = 'arraybuffer';
    readyState = 1;
    sent: Array<string | Uint8Array> = [];
    closed = false;
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    send(data: string | ArrayBuffer | Uint8Array): void {
      if (typeof data === 'string') {
        this.sent.push(data);
      } else {
        this.sent.push(data instanceof Uint8Array ? data.slice() : new Uint8Array(data));
      }
    }
    close(): void {
      this.closed = true;
    }
    triggerOpen(): void {
      this.onopen?.({});
    }
    triggerJson(obj: Record<string, unknown>): void {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }
    triggerBinary(bytes: Uint8Array): void {
      this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
    }
  }

  it('classifies globally routable IPv4 addresses accurately', () => {
    expect(isPublicIpv4Be(ipv4ToBe('46.30.41.71')!)).toBe(true);
    expect(isPublicIpv4Be(ipv4ToBe('89.179.73.123')!)).toBe(true);
    expect(isPublicIpv4Be(ipv4ToBe('1.1.1.1')!)).toBe(true);

    for (const blocked of [
      '0.0.0.0',
      '10.200.0.1',
      '10.201.0.1',
      '10.202.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.1.1',
      '172.16.0.1',
      '192.168.1.1',
      '224.0.0.1',
      '255.255.255.255',
    ]) {
      expect(isPublicIpv4Be(ipv4ToBe(blocked)!)).toBe(false);
    }
  });

  it('normalizes bridge URLs to ws/wss and rejects invalid schemes', () => {
    expect(normalizeBridgeWsUrl('https://example.com/bridge')).toBe('wss://example.com/bridge');
    expect(normalizeBridgeWsUrl('http://127.0.0.1:8080/bridge')).toBe('ws://127.0.0.1:8080/bridge');
    expect(normalizeBridgeWsUrl('wss://example.com/bridge')).toBe('wss://example.com/bridge');
    expect(normalizeBridgeWsUrl('ftp://example.com/bridge')).toBeNull();
    expect(normalizeBridgeWsUrl('')).toBeNull();
  });

  it('allocates 10.202.0.x VIPs, buffers packets before proxy_opened, and relays framed UDP', () => {
    const sockets: FakeWs[] = [];
    const router = new NetRouter();
    const mem = new WebAssembly.Memory({ initial: 1 });
    router.setMemory(mem);
    const pool = new AutoProxyPool(router, {
      bridgeUrl: 'wss://bridge.example/bridge',
      wsFactory: () => {
        const ws = new FakeWs();
        sockets.push(ws);
        return ws;
      },
      maxSessions: 2,
      masterWaveSize: 1,
      masterMaxLegs: 1,
    });
    router.setHostResolver((h) => pool.resolveHostname(h));
    router.setAutoProxyHandler((dst, port, src, payload) =>
      pool.sendOutbound(dst, port, src, payload)
    );

    const imp = router.createImports() as Record<string, (...args: number[]) => number>;
    const fd = imp.net_socket_create(2);
    expect(imp.net_socket_bind(fd, 0, 50123)).toBe(0);

    // Resolve master hostname synchronously into 10.202.0.0/16
    const dv = new DataView(mem.buffer);
    new Uint8Array(mem.buffer).set(Buffer.from('dfms.doom2d.org\0'), 16);
    expect(imp.net_resolve_host(16, 64)).toBe(0);
    const vipBe = dv.getUint32(64, true);
    expect(beToIpv4(vipBe)).toBe('10.202.0.1');
    // Cached lookup returns identical VIP
    expect(pool.resolveHostname('DFMS.DOOM2D.ORG')).toBe(vipBe);

    // Send first ENet packet before WS finishes opening
    new Uint8Array(mem.buffer).set([0xde, 0xad, 0xbe, 0xef], 128);
    expect(imp.net_socket_send(fd, vipBe, 25665, 128, 4)).toBe(4);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].sent).toHaveLength(0);

    // WS opens -> sends open_proxy control JSON
    sockets[0].triggerOpen();
    expect(JSON.parse(String(sockets[0].sent[0]))).toEqual({
      type: 'open_proxy',
      target_host: 'dfms.doom2d.org',
      target_port: 25665,
    });

    // Bridge responds with proxy_opened -> buffered packet flushes with 10-byte header
    sockets[0].triggerJson({ type: 'proxy_opened', virtual_ip: '10.201.0.7' });
    expect(sockets[0].sent).toHaveLength(2);
    const flushed = decodeBridgeUdpFrame(sockets[0].sent[1] as Uint8Array);
    expect(flushed).not.toBeNull();
    expect(beToIpv4(flushed!.peerIpBe)).toBe('10.201.0.7');
    expect(flushed!.srcPort).toBe(50123);
    expect(flushed!.dstPort).toBe(25665);
    expect(Array.from(flushed!.payload)).toEqual([0xde, 0xad, 0xbe, 0xef]);

    // Inbound response from bridge is mapped back to virtual master IP (10.202.0.1:25665)
    const reply = encodeBridgeUdpFrame(
      ipv4ToBe('10.201.0.7')!,
      25665,
      50123,
      new Uint8Array([1, 2, 3])
    );
    sockets[0].triggerBinary(reply);
    expect(imp.net_socket_poll(fd) & 1).toBe(1);
    const got = imp.net_socket_receive(fd, 80, 84, 256, 64);
    expect(got).toBe(3);
    expect(dv.getUint32(80, true)).toBe(vipBe);
    expect(dv.getUint32(84, true)).toBe(25665);
    expect(Array.from(new Uint8Array(mem.buffer, 256, 3))).toEqual([1, 2, 3]);

    // RFC1918 and loopback addresses are rejected by AutoProxyPool
    expect(pool.sendOutbound(ipv4ToBe('192.168.1.5')!, 25666, 50123, new Uint8Array([1]))).toBe(false);
    expect(pool.sendOutbound(ipv4ToBe('127.0.0.1')!, 25666, 50123, new Uint8Array([1]))).toBe(false);
    expect(sockets).toHaveLength(1);

    // Public IPv4 target routes directly through NetRouter -> AutoProxyPool
    expect(imp.net_socket_send(fd, ipv4ToBe('89.179.73.123')!, 25666, 128, 4)).toBe(4);
    expect(sockets).toHaveLength(2);
    sockets[1].triggerOpen();
    expect(JSON.parse(String(sockets[1].sent[0]))).toEqual({
      type: 'open_proxy',
      target_host: '89.179.73.123',
      target_port: 25666,
    });

    // Session cap (maxSessions=2) evicts oldest session on 3rd distinct target
    expect(pool.sendOutbound(ipv4ToBe('46.30.41.71')!, 25665, 50123, new Uint8Array([9]))).toBe(true);
    expect(sockets).toHaveLength(3);
    expect(sockets[0].closed).toBe(true);
    expect(pool.getStats().activeSessions).toBe(2);

    pool.dispose();
    expect(pool.getStats().activeSessions).toBe(0);
    expect(sockets[1].closed).toBe(true);
    expect(sockets[2].closed).toBe(true);
  });

  it('hedges unanswered sessions across fresh sockets, pins winner, and caches target_blocked', () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWs[] = [];
      const errors: string[] = [];
      const router = new NetRouter();
      const mem = new WebAssembly.Memory({ initial: 1 });
      router.setMemory(mem);
      const pool = new AutoProxyPool(router, {
        bridgeUrl: 'wss://bridge.example/bridge',
        wsFactory: () => {
          const ws = new FakeWs();
          sockets.push(ws);
          return ws;
        },
        onError: (m) => errors.push(m),
        hedgeDelayMs: 200,
        maxHedgeLegs: 4,
        maxConcurrentHedgeLegs: 2,
        masterWaveSize: 1,
        masterWaveDelayMs: 200,
        masterMaxLegs: 4,
        masterMaxConcurrentLegs: 2,
        blockedTargetTtlMs: 5000,
      });
      router.setHostResolver((h) => pool.resolveHostname(h));
      router.setAutoProxyHandler((dst, port, src, payload) =>
        pool.sendOutbound(dst, port, src, payload)
      );

      const imp = router.createImports() as Record<string, (...args: number[]) => number>;
      const fd = imp.net_socket_create(2);
      expect(imp.net_socket_bind(fd, 0, 50200)).toBe(0);
      const dv = new DataView(mem.buffer);
      new Uint8Array(mem.buffer).set(Buffer.from('dfms.doom2d.org\0'), 16);
      expect(imp.net_resolve_host(16, 64)).toBe(0);
      const vipBe = dv.getUint32(64, true);

      // Leg 0 opens and sends initial packet but receives no reply.
      new Uint8Array(mem.buffer).set([0x8f, 0xff, 0x01, 0x02], 128);
      expect(imp.net_socket_send(fd, vipBe, 25665, 128, 4)).toBe(4);
      expect(sockets).toHaveLength(1);
      sockets[0].triggerOpen();
      sockets[0].triggerJson({ type: 'proxy_opened', virtual_ip: '10.201.0.1' });
      expect(sockets[0].sent).toHaveLength(2);

      // After hedgeDelayMs, leg 1 spawns and replays the initial packet once opened.
      vi.advanceTimersByTime(200);
      expect(sockets).toHaveLength(2);
      sockets[1].triggerOpen();
      sockets[1].triggerJson({ type: 'proxy_opened', virtual_ip: '10.201.0.2' });
      expect(sockets[1].sent).toHaveLength(2);

      // After another hedgeDelayMs, leg 2 spawns and rotates leg 0 out (maxConcurrentHedgeLegs=2).
      vi.advanceTimersByTime(200);
      expect(sockets).toHaveLength(3);
      expect(sockets[0].closed).toBe(true);
      expect(sockets[1].closed).toBe(false);
      sockets[2].triggerOpen();
      sockets[2].triggerJson({ type: 'proxy_opened', virtual_ip: '10.201.0.3' });

      // Leg 2 receives the first binary UDP frame -> wins, closes leg 1, cancels further hedges.
      const reply = encodeBridgeUdpFrame(
        ipv4ToBe('10.201.0.3')!,
        25665,
        50200,
        new Uint8Array([7, 8, 9])
      );
      sockets[2].triggerBinary(reply);
      expect(sockets[1].closed).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(sockets).toHaveLength(3);

      // Subsequent outbound packets go strictly to winner leg 2.
      const beforeTx = sockets[2].sent.length;
      expect(imp.net_socket_send(fd, vipBe, 25665, 128, 4)).toBe(4);
      expect(sockets[2].sent.length).toBe(beforeTx + 1);

      // Late frame from losing leg 1 is ignored.
      const rxBefore = pool.getStats().rxPackets;
      sockets[1].triggerBinary(
        encodeBridgeUdpFrame(ipv4ToBe('10.201.0.2')!, 25665, 50200, new Uint8Array([1]))
      );
      expect(pool.getStats().rxPackets).toBe(rxBefore);

      // target_blocked errors are negatively cached until TTL expires.
      expect(pool.sendOutbound(ipv4ToBe('46.30.41.71')!, 1005, 50200, new Uint8Array([1]))).toBe(
        true
      );
      const blockedWs = sockets[sockets.length - 1];
      blockedWs.triggerOpen();
      blockedWs.triggerJson({
        type: 'error',
        code: 'target_blocked',
        message: 'port 1005 blocked',
      });
      expect(blockedWs.closed).toBe(true);
      expect(errors).toHaveLength(1);
      const countAfterBlock = sockets.length;
      expect(pool.sendOutbound(ipv4ToBe('46.30.41.71')!, 1005, 50200, new Uint8Array([1]))).toBe(
        false
      );
      expect(sockets).toHaveLength(countAfterBlock);
      expect(errors).toHaveLength(1);

      // After TTL expires, the target can be tried again.
      vi.advanceTimersByTime(5001);
      expect(pool.sendOutbound(ipv4ToBe('46.30.41.71')!, 1005, 50200, new Uint8Array([1]))).toBe(
        true
      );
      expect(sockets).toHaveLength(countAfterBlock + 1);

      pool.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it('rotates exhausted unanswered session on retry instead of staying pinned to dead sockets', () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWs[] = [];
      const router = new NetRouter();
      const pool = new AutoProxyPool(router, {
        bridgeUrl: 'wss://bridge.example/bridge',
        wsFactory: () => {
          const ws = new FakeWs();
          sockets.push(ws);
          return ws;
        },
        hedgeDelayMs: 200,
        maxHedgeLegs: 2,
        maxConcurrentHedgeLegs: 2,
      });

      const dst = ipv4ToBe('46.30.41.71')!;
      expect(pool.sendOutbound(dst, 25665, 49152, new Uint8Array([1, 2, 3, 4]))).toBe(true);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(200);
      expect(sockets).toHaveLength(2);

      // After exhausting maxHedgeLegs with zero replies, a fresh retry rotates the session.
      vi.advanceTimersByTime(1100);
      expect(pool.sendOutbound(dst, 25665, 49152, new Uint8Array([5, 6, 7, 8]))).toBe(true);
      expect(sockets).toHaveLength(3);
      expect(sockets[0].closed).toBe(true);
      expect(sockets[1].closed).toBe(true);

      pool.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('launches parallel master waves immediately and rotates stale winner on new ENet CONNECT', () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWs[] = [];
      const router = new NetRouter();
      const mem = new WebAssembly.Memory({ initial: 1 });
      router.setMemory(mem);
      const pool = new AutoProxyPool(router, {
        bridgeUrl: 'wss://bridge.example/bridge',
        wsFactory: () => {
          const ws = new FakeWs();
          sockets.push(ws);
          return ws;
        },
        masterWaveSize: 4,
        masterWaveDelayMs: 700,
        masterMaxLegs: 12,
        masterMaxConcurrentLegs: 8,
      });
      router.setHostResolver((h) => pool.resolveHostname(h));
      router.setAutoProxyHandler((dst, port, src, payload) =>
        pool.sendOutbound(dst, port, src, payload)
      );

      const vip = pool.resolveHostname('dfms.doom2d.org')!;
      const connectPkt = new Uint8Array(52);
      connectPkt[0] = 0x8f;
      connectPkt[1] = 0xff; // peerID 0x0fff + sentTime flag
      connectPkt[4] = 0x82; // ENET_PROTOCOL_COMMAND_CONNECT

      // Wave 1 opens 4 parallel legs immediately at t=0.
      expect(pool.sendOutbound(vip, 25665, 49152, connectPkt)).toBe(true);
      expect(sockets).toHaveLength(4);
      for (const ws of sockets) {
        ws.triggerOpen();
        ws.triggerJson({ type: 'proxy_opened', virtual_ip: '10.201.0.1' });
      }

      // If Wave 1 gets no reply, Wave 2 spawns 4 more legs at t=700ms (8 concurrent).
      vi.advanceTimersByTime(700);
      expect(sockets).toHaveLength(8);
      for (let i = 4; i < 8; i++) {
        sockets[i].triggerOpen();
        sockets[i].triggerJson({ type: 'proxy_opened', virtual_ip: '10.201.0.1' });
      }

      // Leg 6 answers -> wins immediately, closes all other 7 legs, stops Wave 3.
      sockets[6].triggerBinary(
        encodeBridgeUdpFrame(ipv4ToBe('10.201.0.1')!, 25665, 49152, new Uint8Array([0x83, 0xff]))
      );
      for (let i = 0; i < 8; i++) {
        expect(sockets[i].closed).toBe(i !== 6);
      }
      vi.advanceTimersByTime(1000);
      expect(sockets).toHaveLength(8);

      // Stale winner rotates on a new ENet CONNECT after >1500ms without RX.
      vi.advanceTimersByTime(1000);
      expect(pool.sendOutbound(vip, 25665, 49152, connectPkt)).toBe(true);
      expect(sockets[6].closed).toBe(true);
      expect(sockets).toHaveLength(12); // fresh 4-socket Wave 1

      pool.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it('uses single-leg hedging for non-master DNS game servers and caches unauthorized bridge-wide with token forwarding', () => {
    const sockets: FakeWs[] = [];
    const router = new NetRouter();
    const pool = new AutoProxyPool(router, {
      bridgeUrl: 'wss://bridge.example.com/bridge',
      bridgeToken: 'tok-123',
      masterWaveSize: 4,
      hedgeDelayMs: 60_000,
      blockedTargetTtlMs: 60_000,
      wsFactory: () => {
        const ws = new FakeWs();
        sockets.push(ws);
        return ws;
      },
    });

    // Regular game server resolved by hostname must NOT trigger a 4-leg master wave
    const gameVip = pool.resolveHostname('play.example.com')!;
    expect(pool.sendOutbound(gameVip, 25666, 40000, new Uint8Array([0x8f, 0xff, 0, 1]))).toBe(true);
    expect(sockets.length).toBe(1);

    sockets[0].triggerOpen();
    expect(JSON.parse(sockets[0].sent[0] as string)).toEqual({
      type: 'open_proxy',
      target_host: 'play.example.com',
      target_port: 25666,
      token: 'tok-123',
    });

    // unauthorized must block all subsequent targets on the same bridge until token changes
    sockets[0].triggerJson({ type: 'error', code: 'unauthorized', message: 'bad token' });
    const otherVip = pool.resolveHostname('dfms.doom2d.org')!;
    expect(pool.sendOutbound(otherVip, 25665, 40001, new Uint8Array([1, 2, 3, 4]))).toBe(false);
    expect(sockets.length).toBe(1);

    // Updating token clears the bridge-wide auth block
    pool.setBridgeToken('tok-456');
    expect(pool.sendOutbound(otherVip, 25665, 40001, new Uint8Array([1, 2, 3, 4]))).toBe(true);
    expect(sockets.length).toBe(5); // 1 prior + 4-leg wave for known master dfms.doom2d.org:25665
    pool.dispose();
  });
});
