// Real WebRTC DataChannel (unordered, unreliable) Star-topology P2P transport over NetRouter
//
// Architecture:
// - Host holds virtual IP 10.200.0.1 and creates an unordered, unreliable RTCDataChannel
//   ({ ordered: false, maxRetransmits: 0, binaryType: 'arraybuffer' }) per joining client.
// - Each Client receives a virtual IP 10.200.0.2..254 on the Host router, and connects its
//   native Doom2DF ENet client to 10.200.0.1:25666.
// - Supports BOTH automatic WebSocket signaling (room codes + invite links) AND 100% zero-server
//   manual compressed SDP offer/answer exchange.

import {
  BROADCAST_IP_BE,
  VIRTUAL_HOST_IP,
  VIRTUAL_HOST_IP_BE,
  beToIpv4,
  decodeUdpFrame,
  encodeUdpFrame,
  ipv4ToBe,
  type NetRouter,
} from './router';
import {
  SignalingClient,
  decodeManualSdp,
  encodeManualSdp,
  generateRoomCode,
  type SignalPayload,
  type SignalingState,
} from './signaling';

export type P2PRole = 'idle' | 'host' | 'client';
export type SignalingMode = 'ws' | 'manual';

export interface PeerSnapshot {
  id: string;
  virtualIp: string;
  iceState: RTCIceConnectionState;
  dcState: RTCDataChannelState | 'pending';
  txPackets: number;
  rxPackets: number;
  txBytes: number;
  rxBytes: number;
}

export interface P2PSnapshot {
  role: P2PRole;
  mode: SignalingMode;
  roomCode: string;
  signalingState: SignalingState;
  statusMessage: string;
  localIp: string;
  peers: PeerSnapshot[];
  hostChannelOpen: boolean;
}

export interface P2PCallbacks {
  onStateChange?: (snapshot: P2PSnapshot) => void;
  onHostChannelOpen?: () => void;
  onHostDisconnected?: (reason: string) => void;
  onPeerConnected?: (peer: PeerSnapshot) => void;
  onPeerDisconnected?: (peerId: string, virtualIp: string) => void;
  onError?: (message: string) => void;
}

interface ManagedPeer {
  id: string;
  virtualIp: string;
  virtualIpBe: number;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  pendingIce: RTCIceCandidateInit[];
  remoteDescSet: boolean;
  txPackets: number;
  rxPackets: number;
  txBytes: number;
  rxBytes: number;
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const ICE_GATHER_TIMEOUT_MS = 2800;

export function parseIceServerUrls(raw: string): RTCIceServer[] {
  const lines = raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const valid: RTCIceServer[] = [];
  for (const line of lines) {
    if (/^(stun|stuns|turn|turns):/i.test(line)) {
      valid.push({ urls: line });
    }
  }
  return valid.length > 0 ? valid : DEFAULT_ICE_SERVERS;
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = ICE_GATHER_TIMEOUT_MS): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

export class P2PNetworkManager {
  private router: NetRouter;
  private callbacks: P2PCallbacks;
  private signaling: SignalingClient;

  private role: P2PRole = 'idle';
  private mode: SignalingMode = 'ws';
  private roomCode = '';
  private statusMessage = 'Networking is idle.';
  private iceServers: RTCIceServer[] = DEFAULT_ICE_SERVERS;

  private peersById = new Map<string, ManagedPeer>();
  private peersByIpBe = new Map<number, ManagedPeer>();
  private nextClientOctet = 2;
  private manualPeerCounter = 1;
  private hostPeerId = '';
  private hostChannelOpenNotified = false;
  private sessionId = 0;

  constructor(router: NetRouter, callbacks: P2PCallbacks = {}) {
    this.router = router;
    this.callbacks = callbacks;
    this.signaling = new SignalingClient({
      onStateChange: (state, detail) => {
        if (detail) this.statusMessage = detail;
        else if (state === 'connected') this.statusMessage = 'Connected to signaling server.';
        this.emitState();
      },
      onCreated: (room) => {
        this.roomCode = room;
        this.statusMessage = `Room ${room} created. Waiting for players...`;
        this.emitState();
      },
      onJoined: (room, _peerId, hostId) => {
        this.roomCode = room;
        this.hostPeerId = hostId;
        this.statusMessage = `Connecting to host of room ${room}...`;
        this.emitState();
      },
      onPeerJoined: (peerId) => {
        if (this.role === 'host') {
          void this.hostInitiateWsPeer(peerId);
        }
      },
      onPeerLeft: (peerId) => {
        this.removePeer(peerId);
      },
      onSignal: (fromPeerId, payload) => {
        void this.handleIncomingSignal(fromPeerId, payload);
      },
      onError: (msg) => {
        this.statusMessage = msg;
        this.callbacks.onError?.(msg);
        this.emitState();
      },
    });
  }

  setIceServers(servers: RTCIceServer[]): void {
    this.iceServers = servers.length > 0 ? servers : DEFAULT_ICE_SERVERS;
  }

  getRole(): P2PRole {
    return this.role;
  }

  getSnapshot(): P2PSnapshot {
    const peers: PeerSnapshot[] = [];
    for (const p of this.peersById.values()) {
      peers.push(this.toPeerSnapshot(p));
    }
    const hostPeer = this.role === 'client' ? peers[0] : null;
    return {
      role: this.role,
      mode: this.mode,
      roomCode: this.roomCode,
      signalingState: this.signaling.getState(),
      statusMessage: this.statusMessage,
      localIp: this.role === 'host' ? VIRTUAL_HOST_IP : this.role === 'client' ? '10.200.0.2' : '127.0.0.1',
      peers,
      hostChannelOpen: Boolean(hostPeer && hostPeer.dcState === 'open'),
    };
  }

  private toPeerSnapshot(p: ManagedPeer): PeerSnapshot {
    return {
      id: p.id,
      virtualIp: p.virtualIp,
      iceState: p.pc.iceConnectionState,
      dcState: p.dc ? p.dc.readyState : 'pending',
      txPackets: p.txPackets,
      rxPackets: p.rxPackets,
      txBytes: p.txBytes,
      rxBytes: p.rxBytes,
    };
  }

  private emitState(): void {
    this.callbacks.onStateChange?.(this.getSnapshot());
  }

  private attachRouterOutbound(): void {
    this.router.setLocalIp(this.role === 'host' ? VIRTUAL_HOST_IP : '10.200.0.2');
    this.router.setP2PHandler((dstHostBe, dstPort, srcPort, payload) => {
      const frame = encodeUdpFrame(srcPort, dstPort, payload);
      if (this.role === 'host') {
        if (dstHostBe === BROADCAST_IP_BE) {
          let sentAny = false;
          for (const peer of this.peersById.values()) {
            if (this.sendFrameToPeer(peer, frame)) sentAny = true;
          }
          return sentAny;
        }
        const target = this.peersByIpBe.get(dstHostBe >>> 0);
        if (!target) return false;
        return this.sendFrameToPeer(target, frame);
      }

      if (this.role === 'client') {
        // Client routes all 10.200.0.1 (host) and broadcast packets through its single host peer
        if (dstHostBe === VIRTUAL_HOST_IP_BE || dstHostBe === BROADCAST_IP_BE) {
          const hostPeer = this.peersByIpBe.get(VIRTUAL_HOST_IP_BE);
          if (!hostPeer) return false;
          return this.sendFrameToPeer(hostPeer, frame);
        }
      }
      return false;
    });
  }

  private sendFrameToPeer(peer: ManagedPeer, frame: Uint8Array): boolean {
    const dc = peer.dc;
    if (!dc || dc.readyState !== 'open') return false;
    try {
      const sendCopy = new Uint8Array(frame.byteLength);
      sendCopy.set(frame);
      dc.send(sendCopy);
      peer.txPackets++;
      peer.txBytes += frame.byteLength;
      return true;
    } catch {
      return false;
    }
  }

  private allocateClientVirtualIp(): { ip: string; ipBe: number } {
    for (let attempt = 0; attempt < 252; attempt++) {
      const oct = this.nextClientOctet++;
      if (this.nextClientOctet > 254) this.nextClientOctet = 2;
      const ip = `10.200.0.${oct}`;
      const ipBe = ipv4ToBe(ip)!;
      if (!this.peersByIpBe.has(ipBe)) {
        return { ip, ipBe };
      }
    }
    throw new Error('Virtual IP address limit reached in room (253 peers).');
  }

  private createManagedPeer(id: string, virtualIp: string, virtualIpBe: number, sendIceViaWs: boolean): ManagedPeer {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const peer: ManagedPeer = {
      id,
      virtualIp,
      virtualIpBe,
      pc,
      dc: null,
      pendingIce: [],
      remoteDescSet: false,
      txPackets: 0,
      rxPackets: 0,
      txBytes: 0,
      rxBytes: 0,
    };

    pc.addEventListener('icecandidate', (ev) => {
      if (sendIceViaWs && ev.candidate) {
        this.signaling.sendSignal(id, {
          kind: 'ice',
          candidate: ev.candidate.toJSON(),
        });
      }
    });

    pc.addEventListener('iceconnectionstatechange', () => {
      const st = pc.iceConnectionState;
      this.emitState();
      if (st === 'failed' || st === 'closed') {
        this.removePeer(id);
      }
    });

    this.peersById.set(id, peer);
    this.peersByIpBe.set(virtualIpBe, peer);
    return peer;
  }

  private bindDataChannel(peer: ManagedPeer, dc: RTCDataChannel): void {
    dc.binaryType = 'arraybuffer';
    peer.dc = dc;

    dc.addEventListener('open', () => {
      if (this.role === 'client') {
        this.statusMessage = `P2P channel to host (${VIRTUAL_HOST_IP}) is open.`;
        if (!this.hostChannelOpenNotified) {
          this.hostChannelOpenNotified = true;
          this.callbacks.onHostChannelOpen?.();
        }
      } else {
        this.statusMessage = `Peer connected (${peer.virtualIp}).`;
        this.callbacks.onPeerConnected?.(this.toPeerSnapshot(peer));
      }
      this.emitState();
    });

    dc.addEventListener('message', (ev) => {
      let bytes: Uint8Array | null = null;
      if (ev.data instanceof ArrayBuffer) {
        bytes = new Uint8Array(ev.data);
      } else if (ArrayBuffer.isView(ev.data)) {
        bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
      }
      if (!bytes) return;

      const decoded = decodeUdpFrame(bytes);
      if (!decoded) return;

      peer.rxPackets++;
      peer.rxBytes += decoded.payload.byteLength;
      this.router.deliverIncoming(peer.virtualIpBe, decoded.srcPort, decoded.dstPort, decoded.payload);
    });

    dc.addEventListener('close', () => {
      this.removePeer(peer.id);
    });

    dc.addEventListener('error', () => {
      this.emitState();
    });
  }

  private removePeer(peerId: string): void {
    const peer = this.peersById.get(peerId);
    if (!peer) return;
    this.peersById.delete(peerId);
    this.peersByIpBe.delete(peer.virtualIpBe);

    try {
      peer.dc?.close();
    } catch {
      // ignore
    }
    try {
      peer.pc.close();
    } catch {
      // ignore
    }

    if (this.role === 'client') {
      this.hostChannelOpenNotified = false;
      this.statusMessage = 'P2P connection to host closed.';
      this.callbacks.onHostDisconnected?.('Connection to host lost.');
    } else {
      this.callbacks.onPeerDisconnected?.(peer.id, peer.virtualIp);
    }
    this.emitState();
  }

  // ---------------------------------------------------------------------------
  // Auto WebSocket Signaling Flow
  // ---------------------------------------------------------------------------

  async startHostWs(signalingUrl: string, requestedRoomCode?: string): Promise<string> {
    this.stop();
    this.role = 'host';
    this.mode = 'ws';
    const room = requestedRoomCode?.trim() ? requestedRoomCode.trim().toUpperCase() : generateRoomCode();
    this.roomCode = room;
    this.attachRouterOutbound();
    this.emitState();

    try {
      await this.signaling.connect(signalingUrl, { mode: 'create', room });
      return room;
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  async joinClientWs(signalingUrl: string, roomCode: string): Promise<void> {
    this.stop();
    this.role = 'client';
    this.mode = 'ws';
    this.roomCode = roomCode.trim().toUpperCase();
    this.hostChannelOpenNotified = false;
    this.attachRouterOutbound();
    this.emitState();

    try {
      await this.signaling.connect(signalingUrl, { mode: 'join', room: this.roomCode });
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  private async hostInitiateWsPeer(peerId: string): Promise<void> {
    if (this.peersById.has(peerId)) return;
    const { ip, ipBe } = this.allocateClientVirtualIp();
    const peer = this.createManagedPeer(peerId, ip, ipBe, true);

    const dc = peer.pc.createDataChannel('enet', {
      ordered: false,
      maxRetransmits: 0,
    });
    this.bindDataChannel(peer, dc);

    try {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      if (peer.pc.localDescription?.sdp) {
        this.signaling.sendSignal(peerId, {
          kind: 'offer',
          sdp: peer.pc.localDescription.sdp,
        });
      }
      this.emitState();
    } catch (err) {
      this.removePeer(peerId);
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onError?.(`Failed to create WebRTC Offer: ${msg}`);
    }
  }

  private async handleIncomingSignal(fromPeerId: string, payload: SignalPayload): Promise<void> {
    const sid = this.sessionId;
    try {
      if (this.role === 'client') {
        // Strict star-topology guard: only accept signals from the room's verified hostPeerId
        if (!this.hostPeerId || fromPeerId !== this.hostPeerId) {
          return;
        }
        const hostId = this.hostPeerId;
        let peer = this.peersById.get(hostId);

        if (payload.kind === 'offer' && payload.sdp) {
          if (peer) this.removePeer(hostId);
          peer = this.createManagedPeer(hostId, VIRTUAL_HOST_IP, VIRTUAL_HOST_IP_BE, true);
          const createdPeer = peer;
          createdPeer.pc.addEventListener('datachannel', (ev) => {
            if (sid !== this.sessionId || this.peersById.get(hostId) !== createdPeer) return;
            this.bindDataChannel(createdPeer, ev.channel);
          });
          await createdPeer.pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp });
          if (sid !== this.sessionId || this.peersById.get(hostId) !== createdPeer) return;
          createdPeer.remoteDescSet = true;
          await this.flushPendingIce(createdPeer);
          if (sid !== this.sessionId || this.peersById.get(hostId) !== createdPeer) return;

          const answer = await createdPeer.pc.createAnswer();
          if (sid !== this.sessionId || this.peersById.get(hostId) !== createdPeer) return;
          await createdPeer.pc.setLocalDescription(answer);
          if (sid !== this.sessionId || this.peersById.get(hostId) !== createdPeer) return;
          if (createdPeer.pc.localDescription?.sdp) {
            this.signaling.sendSignal(hostId, {
              kind: 'answer',
              sdp: createdPeer.pc.localDescription.sdp,
            });
          }
          this.emitState();
        } else if (payload.kind === 'ice' && payload.candidate && peer) {
          if (peer.remoteDescSet) {
            await peer.pc.addIceCandidate(payload.candidate).catch(() => {});
          } else {
            peer.pendingIce.push(payload.candidate);
          }
        }
        return;
      }

      if (this.role === 'host') {
        const peer = this.peersById.get(fromPeerId);
        if (!peer) return;
        if (payload.kind === 'answer' && payload.sdp) {
          await peer.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
          if (sid !== this.sessionId || this.peersById.get(fromPeerId) !== peer) return;
          peer.remoteDescSet = true;
          await this.flushPendingIce(peer);
          if (sid !== this.sessionId || this.peersById.get(fromPeerId) !== peer) return;
          this.emitState();
        } else if (payload.kind === 'ice' && payload.candidate) {
          if (peer.remoteDescSet) {
            await peer.pc.addIceCandidate(payload.candidate).catch(() => {});
          } else {
            peer.pendingIce.push(payload.candidate);
          }
        }
      }
    } catch (err: unknown) {
      if (sid !== this.sessionId) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onError?.(`Failed to process WebRTC signal: ${msg}`);
    }
  }

  private async flushPendingIce(peer: ManagedPeer): Promise<void> {
    while (peer.pendingIce.length > 0) {
      const cand = peer.pendingIce.shift()!;
      await peer.pc.addIceCandidate(cand).catch(() => {});
    }
  }

  // ---------------------------------------------------------------------------
  // Zero-Backend Manual SDP Flow (Works 100% without any server!)
  // ---------------------------------------------------------------------------

  startHostManual(): void {
    if (this.role === 'host' && this.mode === 'manual') return;
    this.stop();
    this.role = 'host';
    this.mode = 'manual';
    this.roomCode = 'MANUAL';
    this.statusMessage = 'Manual P2P host ready. Create an SDP Offer for a player.';
    this.attachRouterOutbound();
    this.emitState();
  }

  async createManualOffer(): Promise<{ peerId: string; virtualIp: string; offerToken: string }> {
    if (this.role !== 'host' || this.mode !== 'manual') {
      this.startHostManual();
    }
    const { ip, ipBe } = this.allocateClientVirtualIp();
    const peerId = `manual-${this.manualPeerCounter++}`;
    const peer = this.createManagedPeer(peerId, ip, ipBe, false);

    const dc = peer.pc.createDataChannel('enet', {
      ordered: false,
      maxRetransmits: 0,
    });
    this.bindDataChannel(peer, dc);

    this.statusMessage = `Gathering ICE candidates for ${ip}...`;
    this.emitState();

    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    await waitForIceGathering(peer.pc);

    const sdp = peer.pc.localDescription?.sdp;
    if (!sdp) {
      this.removePeer(peerId);
      throw new Error('Failed to generate local SDP Offer.');
    }

    const offerToken = await encodeManualSdp('offer', sdp);
    this.statusMessage = `Offer for ${ip} is ready. Send it to the player and paste their Answer.`;
    this.emitState();
    return { peerId, virtualIp: ip, offerToken };
  }

  async acceptManualAnswer(peerId: string, answerToken: string): Promise<void> {
    const peer = this.peersById.get(peerId);
    if (!peer) {
      throw new Error('No pending player slot found. Create a new Offer first.');
    }
    const parsed = await decodeManualSdp(answerToken);
    if (parsed.t !== 'answer') {
      throw new Error('Expected an SDP Answer from the client, but received an Offer.');
    }
    await peer.pc.setRemoteDescription({ type: 'answer', sdp: parsed.s });
    peer.remoteDescSet = true;
    this.statusMessage = `Answer applied for ${peer.virtualIp}. Establishing P2P channel...`;
    this.emitState();
  }

  async joinClientManual(offerToken: string): Promise<{ answerToken: string }> {
    const parsed = await decodeManualSdp(offerToken);
    if (parsed.t !== 'offer') {
      throw new Error('Expected an SDP Offer from the host, but received an Answer.');
    }

    this.stop();
    this.role = 'client';
    this.mode = 'manual';
    this.roomCode = 'MANUAL';
    this.hostChannelOpenNotified = false;
    this.attachRouterOutbound();

    const hostId = 'manual-host';
    const peer = this.createManagedPeer(hostId, VIRTUAL_HOST_IP, VIRTUAL_HOST_IP_BE, false);
    peer.pc.addEventListener('datachannel', (ev) => {
      this.bindDataChannel(peer, ev.channel);
    });

    this.statusMessage = 'Processing Offer and gathering ICE candidates...';
    this.emitState();

    await peer.pc.setRemoteDescription({ type: 'offer', sdp: parsed.s });
    peer.remoteDescSet = true;

    const answer = await peer.pc.createAnswer();
    await peer.pc.setLocalDescription(answer);
    await waitForIceGathering(peer.pc);

    const sdp = peer.pc.localDescription?.sdp;
    if (!sdp) {
      this.stop();
      throw new Error('Failed to generate SDP Answer.');
    }

    const answerToken = await encodeManualSdp('answer', sdp);
    this.statusMessage = 'Answer ready. Send it to the host — the channel will open automatically.';
    this.emitState();
    return { answerToken };
  }

  // ---------------------------------------------------------------------------
  // Teardown
  // ---------------------------------------------------------------------------

  stop(): void {
    this.sessionId++;
    this.signaling.close();
    for (const peer of this.peersById.values()) {
      try {
        peer.dc?.close();
      } catch {
        // ignore
      }
      try {
        peer.pc.close();
      } catch {
        // ignore
      }
    }
    this.peersById.clear();
    this.peersByIpBe.clear();
    this.router.setP2PHandler(null);
    this.router.setLocalIp('127.0.0.1');

    this.role = 'idle';
    this.roomCode = '';
    this.hostPeerId = '';
    this.hostChannelOpenNotified = false;
    this.nextClientOctet = 2;
    this.statusMessage = 'Networking stopped.';
    this.emitState();
  }

  getLocalIp(): string {
    return this.role === 'host' ? VIRTUAL_HOST_IP : this.role === 'client' ? '10.200.0.2' : '127.0.0.1';
  }

  getPeerVirtualIp(peerId: string): string | null {
    const p = this.peersById.get(peerId);
    return p ? beToIpv4(p.virtualIpBe) : null;
  }
}
