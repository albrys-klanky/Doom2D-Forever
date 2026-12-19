// Zero-backend compressed SDP codec + optional real WebSocket room signaling client

const MANUAL_SDP_PREFIX = 'D2DF1:';
const MAX_MANUAL_TOKEN_LEN = 32768;
const MAX_WS_PAYLOAD_BYTES = 65536;
const ROOM_CODE_REGEX = /^[A-Z0-9]{4,12}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

export interface ManualSdpPacket {
  v: 1;
  t: 'offer' | 'answer';
  s: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64: string): Uint8Array {
  const norm = b64.replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function gzipBytes(input: Uint8Array): Promise<{ compressed: boolean; bytes: Uint8Array }> {
  if (typeof CompressionStream === 'undefined') {
    return { compressed: false, bytes: input };
  }
  try {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    await writer.write(copy);
    await writer.close();
    const buf = await new Response(cs.readable).arrayBuffer();
    return { compressed: true, bytes: new Uint8Array(buf) };
  } catch {
    return { compressed: false, bytes: input };
  }
}

const MAX_DECOMPRESSED_SDP_BYTES = 64 * 1024;

async function gunzipBytes(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Браузер не поддерживает DecompressionStream');
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);

  // Write concurrently with bounded read to prevent deadlocks and gzip bombs
  const writePromise = writer.write(copy).then(() => writer.close()).catch(() => {});

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_DECOMPRESSED_SDP_BYTES) {
          await reader.cancel();
          const err = new Error('Превышен допустимый размер распакованного SDP-кода.') as Error & { code: string };
          err.code = 'SDP_TOO_LARGE';
          throw err;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
    await writePromise;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Encodes an SDP offer or answer into a compact copy/pasteable string (`D2DF1:z:...` or `D2DF1:r:...`).
 * Works 100% offline / zero-backend.
 */
export async function encodeManualSdp(type: 'offer' | 'answer', sdp: string): Promise<string> {
  const payload: ManualSdpPacket = { v: 1, t: type, s: sdp };
  const raw = textEncoder.encode(JSON.stringify(payload));
  const { compressed, bytes } = await gzipBytes(raw);
  const flag = compressed ? 'z:' : 'r:';
  return `${MANUAL_SDP_PREFIX}${flag}${bytesToBase64Url(bytes)}`;
}

/**
 * Decodes and strictly validates a manual SDP token.
 */
export async function decodeManualSdp(token: string): Promise<ManualSdpPacket> {
  const trimmed = token.trim().replace(/\s+/g, '');
  if (!trimmed || trimmed.length > MAX_MANUAL_TOKEN_LEN) {
    throw new Error('Некорректный размер кода SDP.');
  }
  if (!trimmed.startsWith(MANUAL_SDP_PREFIX)) {
    throw new Error('Неверный формат кода (ожидается префикс D2DF1:).');
  }

  const body = trimmed.slice(MANUAL_SDP_PREFIX.length);
  let rawBytes: Uint8Array;
  if (body.startsWith('z:')) {
    rawBytes = await gunzipBytes(base64UrlToBytes(body.slice(2)));
  } else if (body.startsWith('r:')) {
    rawBytes = base64UrlToBytes(body.slice(2));
  } else {
    throw new Error('Неизвестный формат сжатия SDP.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(rawBytes));
  } catch {
    throw new Error('Повреждённый JSON внутри SDP-кода.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Некорректная структура SDP-кода.');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1 || (obj.t !== 'offer' && obj.t !== 'answer') || typeof obj.s !== 'string') {
    throw new Error('Неподдерживаемая версия или тип SDP-кода.');
  }
  if (!obj.s.startsWith('v=0') || obj.s.length > MAX_MANUAL_TOKEN_LEN) {
    throw new Error('Содержимое SDP не прошло валидацию.');
  }

  return { v: 1, t: obj.t, s: obj.s };
}

export function normalizeRoomCode(input: string): string {
  return input.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isValidRoomCode(code: string): boolean {
  return ROOM_CODE_REGEX.test(code);
}

export function generateRoomCode(length = 6): string {
  // Unambiguous Crockford-like alphabet (no 0/O/1/I)
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const rand = new Uint8Array(length);
  crypto.getRandomValues(rand);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[rand[i] % alphabet.length];
  }
  return out;
}

export function validateSignalingUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Укажите адрес WebSocket-сервера сигналинга (ws:// или wss://).');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Некорректный URL сервера сигналинга.');
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('Разрешены только схемы ws:// и wss://.');
  }
  return parsed.toString();
}

export interface SignalPayload {
  kind: 'offer' | 'answer' | 'ice';
  sdp?: string;
  candidate?: RTCIceCandidateInit;
}

export type SignalingState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface SignalingEvents {
  onStateChange?: (state: SignalingState, detail?: string) => void;
  onCreated?: (room: string, peerId: string) => void;
  onJoined?: (room: string, peerId: string, hostId: string) => void;
  onPeerJoined?: (peerId: string) => void;
  onPeerLeft?: (peerId: string) => void;
  onSignal?: (fromPeerId: string, payload: SignalPayload) => void;
  onError?: (message: string) => void;
}

function isValidSignalPayload(val: unknown): val is SignalPayload {
  if (!val || typeof val !== 'object') return false;
  const obj = val as Record<string, unknown>;
  if (obj.kind === 'offer' || obj.kind === 'answer') {
    return typeof obj.sdp === 'string' && obj.sdp.startsWith('v=0') && obj.sdp.length <= 32768;
  }
  if (obj.kind === 'ice') {
    return typeof obj.candidate === 'object' && obj.candidate !== null;
  }
  return false;
}

/**
 * Real WebSocket room signaling client (works with scripts/signaling-server.mjs or any compatible wss:// relay).
 */
export class SignalingClient {
  private ws: WebSocket | null = null;
  private events: SignalingEvents;
  private state: SignalingState = 'disconnected';
  private closedByUser = false;

  constructor(events: SignalingEvents = {}) {
    this.events = events;
  }

  getState(): SignalingState {
    return this.state;
  }

  private setState(next: SignalingState, detail?: string): void {
    this.state = next;
    this.events.onStateChange?.(next, detail);
  }

  async connect(url: string, action: { mode: 'create' | 'join'; room: string }): Promise<void> {
    const validUrl = validateSignalingUrl(url);
    const room = normalizeRoomCode(action.room);
    if (!isValidRoomCode(room)) {
      throw new Error('Код комнаты должен содержать 4–12 латинских букв или цифр.');
    }

    this.close();
    this.closedByUser = false;
    this.setState('connecting', 'Подключение к серверу сигналинга...');

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(validUrl);
      this.ws = ws;

      const timeoutId = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.close();
          const msg = 'Превышено время ожидания ответа от сервера сигналинга.';
          this.setState('error', msg);
          reject(new Error(msg));
        }
      }, 8000);

      ws.addEventListener('open', () => {
        clearTimeout(timeoutId);
        if (settled) return;
        settled = true;
        this.setState('connected');
        this.sendRaw({ type: action.mode, room });
        resolve();
      });

      ws.addEventListener('error', () => {
        clearTimeout(timeoutId);
        const msg = 'Не удалось подключиться к серверу сигналинга WebSocket.';
        this.setState('error', msg);
        if (!settled) {
          settled = true;
          reject(new Error(msg));
        } else if (!this.closedByUser) {
          this.events.onError?.(msg);
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(timeoutId);
        if (this.ws === ws) {
          this.ws = null;
        }
        if (!this.closedByUser && this.state !== 'error') {
          this.setState('disconnected', 'Соединение с сервером сигналинга закрыто.');
        }
      });

      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string' || ev.data.length > MAX_WS_PAYLOAD_BYTES) return;
        this.handleMessage(ev.data);
      });
    });
  }

  sendSignal(toPeerId: string, payload: SignalPayload): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.sendRaw({ type: 'signal', to: toPeerId, payload });
  }

  close(): void {
    this.closedByUser = true;
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.sendRaw({ type: 'leave' });
        }
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.state !== 'disconnected') {
      this.setState('disconnected');
    }
  }

  private sendRaw(obj: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(obj));
  }

  private handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const msg = parsed as Record<string, unknown>;
    const type = msg.type;

    if (type === 'created' && typeof msg.room === 'string' && typeof msg.peerId === 'string') {
      this.events.onCreated?.(msg.room, msg.peerId);
    } else if (
      type === 'joined' &&
      typeof msg.room === 'string' &&
      typeof msg.peerId === 'string' &&
      typeof msg.hostId === 'string'
    ) {
      this.events.onJoined?.(msg.room, msg.peerId, msg.hostId);
    } else if (type === 'peer-joined' && typeof msg.peerId === 'string') {
      this.events.onPeerJoined?.(msg.peerId);
    } else if (type === 'peer-left' && typeof msg.peerId === 'string') {
      this.events.onPeerLeft?.(msg.peerId);
    } else if (
      type === 'signal' &&
      typeof msg.from === 'string' &&
      isValidSignalPayload(msg.payload)
    ) {
      this.events.onSignal?.(msg.from, msg.payload);
    } else if (type === 'error' && typeof msg.message === 'string') {
      this.events.onError?.(msg.message);
    }
  }
}
