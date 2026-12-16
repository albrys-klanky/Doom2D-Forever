import { Copy, Globe, Link, Network, Play, Plus, Radio, Unplug } from 'lucide';
import { createElement } from 'lucide';
import type { Doom2DFRuntime, NetGameMode } from '../engine/runtime';
import type { UserFileRecord } from '../wasi/idb';
import {
  isWebTransportSupported,
  parseServerAddress,
  type BridgeSnapshot,
} from './bridge';
import { DEFAULT_GAME_PORT, VIRTUAL_HOST_IP } from './router';
import { isValidRoomCode, normalizeRoomCode, validateSignalingUrl } from './signaling';
import { parseIceServerUrls, type P2PSnapshot, type SignalingMode } from './webrtc';

type LobbyTabMode = SignalingMode | 'bridge';

function iconSvg(iconNode: Parameters<typeof createElement>[0], cls = 'w-4 h-4'): string {
  const el = createElement(iconNode);
  el.setAttribute('class', cls);
  return el.outerHTML;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function extractHostFromUrl(urlStr: string): string {
  try {
    return new URL(urlStr).hostname || '127.0.0.1';
  } catch {
    return '127.0.0.1';
  }
}

export interface LobbyUiCallbacks {
  ensureEngineRunning: () => Promise<void>;
  showToast: (msg: string) => void;
  closeDrawer: () => void;
  getUserFiles: () => UserFileRecord[];
}

export class NetworkLobbyController {
  private runtime: Doom2DFRuntime;
  private cb: LobbyUiCallbacks;

  private activeMode: LobbyTabMode =
    (localStorage.getItem('d2df_net_mode') as LobbyTabMode) || 'manual';
  private signalingUrl: string =
    localStorage.getItem('d2df_sig_url') ||
    `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.hostname || 'localhost'}:8787`;
  private bridgeUrl: string =
    localStorage.getItem('d2df_bridge_url') ||
    `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.hostname || 'localhost'}:8788`;
  private bridgeTargetInput: string =
    localStorage.getItem('d2df_bridge_target') || '127.0.0.1:25666';
  private bridgePassword = '';
  // Auth token & optional self-signed WT cert hash stay strictly in memory (never written to localStorage)
  private bridgeToken = '';
  private bridgeCertHash = '';
  private hybridHostEnabled = false;

  private iceServersRaw: string =
    localStorage.getItem('d2df_ice_servers') ||
    'stun:stun.l.google.com:19302\nstun:stun1.l.google.com:19302';

  private hostWad = 'doom2d.pk3';
  private hostMap = 'MAP01';
  private hostMode: NetGameMode = 'DM';
  private hostName = 'Doom2DF Web';
  private joinRoomInput = '';

  // Manual SDP scratchpad state
  private pendingManualPeerId = '';
  private pendingManualPeerIp = '';
  private manualOfferOut = '';
  private manualAnswerIn = '';
  private manualOfferIn = '';
  private manualAnswerOut = '';
  private busy = false;
  private autoConnectOnOpen = true;
  private lastSnapshot: P2PSnapshot;
  private lastBridgeSnapshot: BridgeSnapshot;

  constructor(runtime: Doom2DFRuntime, cb: LobbyUiCallbacks) {
    this.runtime = runtime;
    this.cb = cb;
    this.runtime.getP2P().setIceServers(parseIceServerUrls(this.iceServersRaw));
    this.lastSnapshot = this.runtime.getP2P().getSnapshot();
    this.lastBridgeSnapshot = this.runtime.getBridge().getSnapshot();

    const params = new URLSearchParams(window.location.search);
    const roomParam = normalizeRoomCode(params.get('room') || '');
    if (isValidRoomCode(roomParam)) {
      this.joinRoomInput = roomParam;
      this.activeMode = 'ws';
    }
    const sigParam = params.get('sig');
    if (sigParam) {
      try {
        this.signalingUrl = validateSignalingUrl(sigParam);
      } catch {
        // Ignore invalid untrusted URL parameter
      }
    }
  }

  hasInviteRoom(): boolean {
    return isValidRoomCode(this.joinRoomInput);
  }

  onSnapshot(snap: P2PSnapshot): void {
    this.lastSnapshot = snap;
  }

  onBridgeSnapshot(snap: BridgeSnapshot): void {
    this.lastBridgeSnapshot = snap;
  }

  async onHostChannelOpen(): Promise<void> {
    if (!this.autoConnectOnOpen) return;
    this.cb.showToast(`P2P-канал открыт. Подключение к ${VIRTUAL_HOST_IP}:${DEFAULT_GAME_PORT}...`);
    await this.cb.ensureEngineRunning();
    this.runtime.connectToP2PHost(DEFAULT_GAME_PORT);
    this.cb.closeDrawer();
  }

  private getAvailableWads(): string[] {
    const wads = new Set<string>(['doom2d.pk3']);
    for (const f of this.cb.getUserFiles()) {
      if (f.isCustomWad && (f.path.startsWith('/maps/') || f.path.startsWith('/maps/megawads/'))) {
        const name = f.path.split('/').pop();
        if (name) wads.add(name);
      }
    }
    return Array.from(wads);
  }

  private buildInviteLink(roomCode: string): string {
    const url = new URL(window.location.href);
    url.searchParams.set('room', roomCode);
    if (this.signalingUrl) {
      url.searchParams.set('sig', this.signalingUrl);
    }
    return url.toString();
  }

  private async copyText(text: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.cb.showToast(label);
    } catch {
      this.cb.showToast('Скопируйте текст вручную (доступ к буферу ограничен).');
    }
  }

  render(container: HTMLElement): void {
    const snap = this.lastSnapshot;
    const bsnap = this.lastBridgeSnapshot;
    const isP2PActive = snap.role !== 'idle';
    const isProxyActive = bsnap.mode === 'proxy';
    const isAnySessionActive = isP2PActive || isProxyActive;

    const wads = this.getAvailableWads();
    if (!wads.includes(this.hostWad)) {
      this.hostWad = wads[0] || 'doom2d.pk3';
    }

    container.innerHTML = `
      <section class="space-y-2.5">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">Режим сети</h3>
          <span class="font-mono-code text-[11px] text-[#8e99a8]">ENet 1.3.18</span>
        </div>

        <div class="grid grid-cols-3 bg-[#0d0f12] border border-[#242b35] text-[11px]">
          <button data-net-mode="manual" type="button" ${isAnySessionActive ? 'disabled' : ''}
            class="net-mode-btn py-2 px-1.5 font-medium cursor-pointer disabled:opacity-50 transition-colors ${
              this.activeMode === 'manual'
                ? 'bg-[#e8482b] text-white'
                : 'text-[#94a3b8] hover:text-white'
            }">
            P2P (SDP)
          </button>
          <button data-net-mode="ws" type="button" ${isAnySessionActive ? 'disabled' : ''}
            class="net-mode-btn py-2 px-1.5 font-medium border-l border-[#242b35] cursor-pointer disabled:opacity-50 transition-colors ${
              this.activeMode === 'ws'
                ? 'bg-[#e8482b] text-white'
                : 'text-[#94a3b8] hover:text-white'
            }">
            P2P (WS)
          </button>
          <button data-net-mode="bridge" type="button" ${isAnySessionActive ? 'disabled' : ''}
            class="net-mode-btn py-2 px-1.5 font-medium border-l border-[#242b35] cursor-pointer disabled:opacity-50 transition-colors ${
              this.activeMode === 'bridge'
                ? 'bg-[#e8482b] text-white'
                : 'text-[#94a3b8] hover:text-white'
            }">
            Нативный мост
          </button>
        </div>

        ${
          this.activeMode === 'ws'
            ? `<div class="space-y-1.5">
                 <label for="net-sig-url" class="block text-[11px] text-[#8e99a8]">Адрес WebSocket-сигналинга (scripts/signaling-server.mjs):</label>
                 <input id="net-sig-url" type="text" value="${escapeHtml(this.signalingUrl)}" ${isAnySessionActive ? 'disabled' : ''}
                   placeholder="ws://localhost:8787"
                   class="w-full bg-[#0d0f12] border border-[#242b35] px-2.5 py-1.5 font-mono-code text-xs text-white focus:outline-none focus:border-[#e8482b] disabled:opacity-60" />
               </div>`
            : this.activeMode === 'manual'
              ? `<p class="text-[11px] text-[#8e99a8] leading-relaxed">
                   Прямое P2P-соединение между браузерами без сервера: обмен кодом SDP через любой чат. При желании можно подключить Bridge для десктопных игроков.
                 </p>`
              : `<p class="text-[11px] text-[#8e99a8] leading-relaxed">
                   Подключение к нативным UDP-серверам Doom 2D Forever через Rust-мост <span class="font-mono-code text-[#cbd5e1]">d2df-bridge</span> (WebSocket или HTTP/3 WebTransport).
                 </p>`
        }
      </section>

      ${
        isProxyActive
          ? this.renderActiveBridgeProxyHtml(bsnap)
          : isP2PActive
            ? this.renderActiveSessionHtml(snap, bsnap)
            : this.activeMode === 'bridge'
              ? this.renderBridgeProxyFormHtml()
              : this.renderIdleFormsHtml(wads)
      }

      ${
        this.activeMode !== 'bridge'
          ? `<details class="border-t border-[#242b35] pt-3">
               <summary class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8] cursor-pointer select-none">
                 Настройки STUN / ICE-серверов
               </summary>
               <div class="mt-2 space-y-2">
                 <textarea id="net-ice-input" rows="2"
                   class="w-full bg-[#0d0f12] border border-[#242b35] p-2 font-mono-code text-[11px] text-[#e2e8f0] focus:outline-none focus:border-[#e8482b]"
                   placeholder="stun:stun.l.google.com:19302">${escapeHtml(this.iceServersRaw)}</textarea>
                 <button id="btn-save-ice" type="button"
                   class="h-8 px-3 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs text-[#e2e8f0] cursor-pointer">
                   Сохранить ICE-серверы
                 </button>
               </div>
             </details>`
          : ''
      }
    `;

    this.bindEvents(container);
  }

  private renderBridgeProxyFormHtml(): string {
    const wtOk = isWebTransportSupported();
    return `
      <section class="space-y-2.5 border-t border-[#242b35] pt-3">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2">
            ${iconSvg(Globe, 'w-3.5 h-3.5 text-[#e8482b]')}
            <h3 class="text-xs font-semibold uppercase tracking-wider text-[#f1f5f9]">Нативный сервер (Кроссплей)</h3>
          </div>
          <span class="font-mono-code text-[10px] ${wtOk ? 'text-[#22c55e]' : 'text-[#8e99a8]'}">
            ${wtOk ? 'WT/WS готов' : 'WS готов'}
          </span>
        </div>

        <div class="space-y-1.5">
          <label for="net-bridge-url" class="block text-[11px] text-[#8e99a8]">Адрес Bridge (ws://, wss:// или https:// для WebTransport):</label>
          <input id="net-bridge-url" type="text" value="${escapeHtml(this.bridgeUrl)}"
            placeholder="ws://localhost:8788"
            class="w-full bg-[#0d0f12] border border-[#242b35] px-2.5 py-1.5 font-mono-code text-xs text-white focus:outline-none focus:border-[#e8482b]" />
        </div>

        <div class="grid grid-cols-3 gap-2 text-xs">
          <div class="col-span-2">
            <label for="net-bridge-target" class="block text-[11px] text-[#8e99a8] mb-1">Нативный сервер (host:port)</label>
            <input id="net-bridge-target" type="text" value="${escapeHtml(this.bridgeTargetInput)}"
              placeholder="play.doom2d.org:25666"
              class="w-full bg-[#0d0f12] border border-[#242b35] px-2.5 py-1.5 font-mono-code text-xs text-white focus:outline-none focus:border-[#e8482b]" />
          </div>
          <div>
            <label for="net-bridge-pw" class="block text-[11px] text-[#8e99a8] mb-1">Пароль игры</label>
            <input id="net-bridge-pw" type="password" value="${escapeHtml(this.bridgePassword)}"
              placeholder="(опц.)"
              class="w-full bg-[#0d0f12] border border-[#242b35] px-2.5 py-1.5 font-mono-code text-xs text-white focus:outline-none focus:border-[#e8482b]" />
          </div>
        </div>

        <details class="bg-[#0d0f12] border border-[#242b35] p-2.5">
          <summary class="text-[11px] font-medium text-[#94a3b8] cursor-pointer select-none">
            Дополнительно: токен моста и сертификат WebTransport
          </summary>
          <div class="mt-2 space-y-2">
            <div>
              <label for="net-bridge-token" class="block text-[11px] text-[#8e99a8] mb-1">Токен доступа Bridge (только в памяти вкладки)</label>
              <input id="net-bridge-token" type="password" value="${escapeHtml(this.bridgeToken)}"
                placeholder="D2DF_BRIDGE_TOKEN (если задан на сервере)"
                class="w-full bg-[#08090b] border border-[#242b35] px-2 py-1.5 font-mono-code text-[11px] text-white focus:outline-none focus:border-[#e8482b]" />
            </div>
            <div>
              <label for="net-bridge-certhash" class="block text-[11px] text-[#8e99a8] mb-1">SHA-256 отпечаток сертификата (для локального WebTransport)</label>
              <input id="net-bridge-certhash" type="text" value="${escapeHtml(this.bridgeCertHash)}"
                placeholder="64 hex-символа из лога d2df-bridge"
                class="w-full bg-[#08090b] border border-[#242b35] px-2 py-1.5 font-mono-code text-[11px] text-white focus:outline-none focus:border-[#e8482b]" />
            </div>
          </div>
        </details>

        <button id="btn-connect-bridge" type="button" ${this.busy ? 'disabled' : ''}
          class="w-full h-9 bg-[#e8482b] hover:bg-[#f0563a] disabled:opacity-50 text-white text-xs font-semibold uppercase tracking-wide flex items-center justify-center gap-1.5 cursor-pointer">
          ${iconSvg(Play, 'w-3.5 h-3.5')}
          <span>Подключиться через Bridge</span>
        </button>
      </section>
    `;
  }

  private renderActiveBridgeProxyHtml(bsnap: BridgeSnapshot): string {
    const trLabel = bsnap.transport === 'webtransport' ? 'HTTP/3 WebTransport' : 'WebSocket Binary';
    return `
      <section class="space-y-2.5 border-t border-[#242b35] pt-3">
        <div class="bg-[#0d0f12] border border-[#242b35] p-3 space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-semibold uppercase tracking-wide text-[#22c55e]">
              BRIDGE ПРОКСИ · ${escapeHtml(bsnap.virtualIp || '10.201.0.1')}
            </span>
            <span class="font-mono-code text-[11px] text-[#94a3b8]">${escapeHtml(trLabel)}</span>
          </div>
          <p class="text-[11px] text-[#cbd5e1] font-mono-code">${escapeHtml(bsnap.resolvedTarget || bsnap.targetDisplay)}</p>
          <p class="text-[11px] text-[#8e99a8]">${escapeHtml(bsnap.statusMessage)}</p>
          <div class="flex items-center justify-between text-[11px] font-mono-code text-[#64748b] pt-1 border-t border-[#1e242d]">
            <span>TX: ${bsnap.txPackets} пкт</span>
            <span>RX: ${bsnap.rxPackets} пкт</span>
          </div>
        </div>

        <button id="btn-bridge-reconnect-game" type="button"
          class="w-full h-9 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer">
          ${iconSvg(Play, 'w-3.5 h-3.5')}<span>Повторить connect ${escapeHtml(bsnap.virtualIp)}</span>
        </button>

        <button id="btn-stop-net" type="button"
          class="w-full h-9 bg-[#1b212a] hover:bg-[#2a1c1e] border border-[#3b292c] text-xs font-medium text-[#f87171] flex items-center justify-center gap-1.5 cursor-pointer">
          ${iconSvg(Unplug, 'w-3.5 h-3.5')}<span>Отключиться от Bridge</span>
        </button>
      </section>
    `;
  }

  private renderIdleFormsHtml(wads: string[]): string {
    return `
      <section class="space-y-2.5 border-t border-[#242b35] pt-3">
        <div class="flex items-center gap-2">
          ${iconSvg(Radio, 'w-3.5 h-3.5 text-[#e8482b]')}
          <h3 class="text-xs font-semibold uppercase tracking-wider text-[#f1f5f9]">Создать сервер (Хост · ${VIRTUAL_HOST_IP})</h3>
        </div>

        <div class="grid grid-cols-2 gap-2 text-xs">
          <div>
            <label for="net-host-wad" class="block text-[11px] text-[#8e99a8] mb-1">WAD / Мегавад</label>
            <select id="net-host-wad" class="w-full bg-[#0d0f12] border border-[#242b35] px-2 py-1.5 font-mono-code text-xs text-white focus:outline-none focus:border-[#e8482b]">
              ${wads
                .map(
                  (w) =>
                    `<option value="${escapeHtml(w)}" ${w === this.hostWad ? 'selected' : ''}>${escapeHtml(w)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div>
            <label for="net-host-map" class="block text-[11px] text-[#8e99a8] mb-1">Карта</label>
            <input id="net-host-map" type="text" value="${escapeHtml(this.hostMap)}" maxlength="16"
              class="w-full bg-[#0d0f12] border border-[#242b35] px-2 py-1.5 font-mono-code text-xs text-white uppercase focus:outline-none focus:border-[#e8482b]" />
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2 text-xs">
          <div>
            <label for="net-host-mode" class="block text-[11px] text-[#8e99a8] mb-1">Режим игры</label>
            <select id="net-host-mode" class="w-full bg-[#0d0f12] border border-[#242b35] px-2 py-1.5 text-xs text-white focus:outline-none focus:border-[#e8482b]">
              <option value="DM" ${this.hostMode === 'DM' ? 'selected' : ''}>Deathmatch (DM)</option>
              <option value="TDM" ${this.hostMode === 'TDM' ? 'selected' : ''}>Team DM (TDM)</option>
              <option value="CTF" ${this.hostMode === 'CTF' ? 'selected' : ''}>Capture The Flag (CTF)</option>
              <option value="COOP" ${this.hostMode === 'COOP' ? 'selected' : ''}>Кооператив (COOP)</option>
            </select>
          </div>
          <div>
            <label for="net-host-name" class="block text-[11px] text-[#8e99a8] mb-1">Имя сервера</label>
            <input id="net-host-name" type="text" value="${escapeHtml(this.hostName)}" maxlength="32"
              class="w-full bg-[#0d0f12] border border-[#242b35] px-2 py-1.5 text-xs text-white focus:outline-none focus:border-[#e8482b]" />
          </div>
        </div>

        <label class="flex items-start gap-2 bg-[#0d0f12] border border-[#242b35] p-2.5 cursor-pointer select-none">
          <input id="net-hybrid-toggle" type="checkbox" ${this.hybridHostEnabled ? 'checked' : ''}
            class="mt-0.5 accent-[#e8482b] cursor-pointer" />
          <span class="text-[11px] text-[#cbd5e1] leading-snug">
            <strong class="text-white">Гибридный хост (+ Нативные игроки)</strong><br />
            <span class="text-[#8e99a8]">Открыть обратный UDP-туннель через Bridge, чтобы к браузерному хосту могли подключаться игроки с ПК.</span>
          </span>
        </label>

        ${
          this.hybridHostEnabled
            ? `<div class="space-y-1.5 bg-[#0d0f12] border border-[#242b35] p-2.5">
                 <label for="net-bridge-url" class="block text-[11px] text-[#8e99a8]">Адрес Bridge для обратного туннеля:</label>
                 <input id="net-bridge-url" type="text" value="${escapeHtml(this.bridgeUrl)}"
                   placeholder="ws://localhost:8788"
                   class="w-full bg-[#08090b] border border-[#242b35] px-2 py-1.5 font-mono-code text-xs text-white focus:outline-none focus:border-[#e8482b]" />
                 <input id="net-bridge-token" type="password" value="${escapeHtml(this.bridgeToken)}"
                   placeholder="Токен Bridge (опц., хранится в памяти)"
                   class="w-full bg-[#08090b] border border-[#242b35] px-2 py-1.5 font-mono-code text-[11px] text-white focus:outline-none focus:border-[#e8482b]" />
               </div>`
            : ''
        }

        <button id="btn-start-host" type="button" ${this.busy ? 'disabled' : ''}
          class="w-full h-9 bg-[#e8482b] hover:bg-[#f0563a] disabled:opacity-50 text-white text-xs font-semibold uppercase tracking-wide flex items-center justify-center gap-1.5 cursor-pointer">
          ${iconSvg(Play, 'w-3.5 h-3.5')}
          <span>${this.activeMode === 'ws' ? 'Создать комнату и запустить сервер' : 'Запустить сервер и создать Offer'}</span>
        </button>
      </section>

      <section class="space-y-2.5 border-t border-[#242b35] pt-3">
        <div class="flex items-center gap-2">
          ${iconSvg(Network, 'w-3.5 h-3.5 text-[#f5a623]')}
          <h3 class="text-xs font-semibold uppercase tracking-wider text-[#f1f5f9]">Подключиться к хосту (Клиент)</h3>
        </div>

        ${
          this.activeMode === 'ws'
            ? `<div class="flex gap-2">
                 <input id="net-join-room" type="text" value="${escapeHtml(this.joinRoomInput)}" maxlength="12"
                   placeholder="Код комнаты (напр. 7K4P9Q)"
                   class="flex-1 bg-[#0d0f12] border border-[#242b35] px-2.5 py-1.5 font-mono-code text-xs text-white uppercase focus:outline-none focus:border-[#e8482b]" />
                 <button id="btn-join-ws" type="button" ${this.busy ? 'disabled' : ''}
                   class="h-9 px-3.5 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] disabled:opacity-50 text-xs font-semibold text-white cursor-pointer">
                   Войти
                 </button>
               </div>`
            : `<div class="space-y-2">
                 <textarea id="net-client-offer-in" rows="3"
                   placeholder="Вставьте код D2DF1:... (SDP Offer от хоста)"
                   class="w-full bg-[#0d0f12] border border-[#242b35] p-2 font-mono-code text-[11px] text-[#e2e8f0] focus:outline-none focus:border-[#e8482b]">${escapeHtml(this.manualOfferIn)}</textarea>
                 <button id="btn-join-manual" type="button" ${this.busy ? 'disabled' : ''}
                   class="w-full h-9 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] disabled:opacity-50 text-xs font-semibold text-white cursor-pointer">
                   Принять Offer и создать Answer
                 </button>
               </div>`
        }
      </section>
    `;
  }

  private renderActiveSessionHtml(snap: P2PSnapshot, bsnap: BridgeSnapshot): string {
    const isHost = snap.role === 'host';
    const inviteLink = snap.mode === 'ws' && snap.roomCode ? this.buildInviteLink(snap.roomCode) : '';
    const hasTunnel = bsnap.mode === 'tunnel' && bsnap.connected;
    const desktopCmd = hasTunnel
      ? `connect ${extractHostFromUrl(bsnap.bridgeUrl)} ${bsnap.publicPort}`
      : '';

    return `
      <section class="space-y-2.5 border-t border-[#242b35] pt-3">
        <div class="bg-[#0d0f12] border border-[#242b35] p-3 space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-semibold uppercase tracking-wide ${isHost ? 'text-[#e8482b]' : 'text-[#f5a623]'}">
              ${isHost ? (hasTunnel ? 'ГИБРИДНЫЙ ХОСТ' : 'ХОСТ') : 'КЛИЕНТ'} · ${escapeHtml(snap.localIp)}
            </span>
            ${
              snap.mode === 'ws' && snap.roomCode
                ? `<span class="font-mono-code text-white font-semibold">${escapeHtml(snap.roomCode)}</span>`
                : `<span class="font-mono-code text-[#8e99a8]">Ручной SDP</span>`
            }
          </div>
          <p class="text-[11px] text-[#94a3b8]">${escapeHtml(snap.statusMessage)}</p>
          ${
            isHost
              ? `<p class="text-[11px] text-[#64748b]">Фоновый тик Web Worker активен (~36 Гц при свёрнутой вкладке).</p>`
              : ''
          }
          ${
            inviteLink
              ? `<div class="flex items-center gap-1.5 pt-1">
                   <button id="btn-copy-room" type="button"
                     class="flex-1 h-8 px-2.5 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs text-[#e2e8f0] flex items-center justify-center gap-1.5 cursor-pointer">
                     ${iconSvg(Copy, 'w-3.5 h-3.5')}<span>Код: ${escapeHtml(snap.roomCode)}</span>
                   </button>
                   <button id="btn-copy-invite" type="button"
                     class="flex-1 h-8 px-2.5 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs text-[#e2e8f0] flex items-center justify-center gap-1.5 cursor-pointer">
                     ${iconSvg(Link, 'w-3.5 h-3.5')}<span>Ссылка</span>
                   </button>
                 </div>`
              : ''
          }
        </div>

        ${
          isHost
            ? hasTunnel
              ? `<div class="bg-[#0d0f12] border border-[#242b35] p-3 space-y-2">
                   <div class="flex items-center justify-between text-xs">
                     <span class="font-semibold text-[#22c55e]">UDP-туннель для ПК (${escapeHtml(bsnap.tunnelId)})</span>
                     <span class="font-mono-code text-[11px] text-white">UDP :${bsnap.publicPort}</span>
                   </div>
                   <div class="flex items-center gap-1.5">
                     <code class="flex-1 bg-[#08090b] border border-[#242b35] px-2 py-1 font-mono-code text-[11px] text-[#e2e8f0] truncate">${escapeHtml(desktopCmd)}</code>
                     <button id="btn-copy-desktop-cmd" type="button"
                       class="h-7 px-2 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-[11px] text-white flex items-center gap-1 cursor-pointer">
                       ${iconSvg(Copy, 'w-3 h-3')}<span>Коп.</span>
                     </button>
                   </div>
                   <div class="flex items-center justify-between text-[11px] font-mono-code text-[#64748b]">
                     <span>Нативных клиентов: ${bsnap.nativePeers.length}</span>
                     <span>TX ${bsnap.txPackets} / RX ${bsnap.rxPackets}</span>
                   </div>
                   ${
                     bsnap.nativePeers.length > 0
                       ? `<ul class="divide-y divide-[#1e242d] border border-[#1e242d] bg-[#08090b]">
                            ${bsnap.nativePeers
                              .map(
                                (p) => `
                              <li class="px-2.5 py-1.5 flex items-center justify-between text-[11px] font-mono-code">
                                <span class="text-[#22c55e]">${escapeHtml(p.virtualIp)} (ПК)</span>
                                <span class="text-[#8e99a8]">TX:${p.txPackets} RX:${p.rxPackets}</span>
                              </li>`
                              )
                              .join('')}
                          </ul>`
                       : ''
                   }
                 </div>`
              : `<details class="bg-[#0d0f12] border border-[#242b35] p-2.5">
                   <summary class="text-[11px] font-medium text-[#cbd5e1] cursor-pointer select-none">
                     + Открыть вход для нативных игроков (Bridge Reverse Tunnel)
                   </summary>
                   <div class="mt-2 space-y-2">
                     <input id="net-bridge-url" type="text" value="${escapeHtml(this.bridgeUrl)}"
                       placeholder="ws://localhost:8788"
                       class="w-full bg-[#08090b] border border-[#242b35] px-2 py-1.5 font-mono-code text-xs text-white focus:outline-none focus:border-[#e8482b]" />
                     <input id="net-bridge-token" type="password" value="${escapeHtml(this.bridgeToken)}"
                       placeholder="Токен Bridge (опц.)"
                       class="w-full bg-[#08090b] border border-[#242b35] px-2 py-1.5 font-mono-code text-[11px] text-white focus:outline-none focus:border-[#e8482b]" />
                     <button id="btn-attach-tunnel" type="button" ${this.busy ? 'disabled' : ''}
                       class="w-full h-8 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] disabled:opacity-50 text-xs font-semibold text-white cursor-pointer">
                       Открыть UDP-порт на Bridge
                     </button>
                   </div>
                 </details>`
            : ''
        }

        ${isHost && snap.mode === 'manual' ? this.renderManualHostHandshakeHtml() : ''}
        ${!isHost && snap.mode === 'manual' ? this.renderManualClientHandshakeHtml(snap) : ''}

        ${
          !isHost && snap.hostChannelOpen
            ? `<button id="btn-connect-now" type="button"
                 class="w-full h-9 bg-[#e8482b] hover:bg-[#f0563a] text-white text-xs font-semibold uppercase tracking-wide flex items-center justify-center gap-1.5 cursor-pointer">
                 ${iconSvg(Play, 'w-3.5 h-3.5')}<span>Подключиться к ${VIRTUAL_HOST_IP}:${DEFAULT_GAME_PORT}</span>
               </button>`
            : ''
        }

        <div class="space-y-1.5">
          <div class="flex items-center justify-between text-xs">
            <h4 class="font-semibold uppercase tracking-wider text-[#94a3b8]">Пиры WebRTC (${snap.peers.length})</h4>
            <span class="font-mono-code text-[11px] text-[#64748b]">UDP DataChannel</span>
          </div>
          ${
            snap.peers.length === 0
              ? `<p class="text-xs text-[#64748b] bg-[#0d0f12] border border-[#1e242d] px-3 py-2">Ожидание подключения пиров...</p>`
              : `<ul class="divide-y divide-[#1e242d] border border-[#242b35] bg-[#0d0f12]">
                  ${snap.peers
                    .map(
                      (p) => `
                    <li class="px-3 py-2 text-xs space-y-1">
                      <div class="flex items-center justify-between">
                        <span class="font-mono-code text-white">${escapeHtml(p.virtualIp)}</span>
                        <span class="font-mono-code text-[11px] ${
                          p.dcState === 'open' ? 'text-[#22c55e]' : 'text-[#f5a623]'
                        }">${escapeHtml(p.dcState)} / ${escapeHtml(p.iceState)}</span>
                      </div>
                      <div class="flex items-center justify-between text-[11px] font-mono-code text-[#64748b]">
                        <span>TX: ${p.txPackets} пкт</span>
                        <span>RX: ${p.rxPackets} пкт</span>
                      </div>
                    </li>`
                    )
                    .join('')}
                </ul>`
          }
        </div>

        <button id="btn-stop-net" type="button"
          class="w-full h-9 bg-[#1b212a] hover:bg-[#2a1c1e] border border-[#3b292c] text-xs font-medium text-[#f87171] flex items-center justify-center gap-1.5 cursor-pointer">
          ${iconSvg(Unplug, 'w-3.5 h-3.5')}<span>Отключиться и остановить сеть</span>
        </button>
      </section>
    `;
  }

  private renderManualHostHandshakeHtml(): string {
    return `
      <div class="space-y-2 bg-[#0d0f12] border border-[#242b35] p-3">
        <div class="flex items-center justify-between">
          <span class="text-xs font-semibold text-[#e2e8f0]">
            ${this.pendingManualPeerIp ? `Слот игрока ${escapeHtml(this.pendingManualPeerIp)}` : 'Пригласить игрока (SDP)'}
          </span>
          <button id="btn-new-manual-offer" type="button" ${this.busy ? 'disabled' : ''}
            class="text-xs text-[#f5a623] hover:underline flex items-center gap-1 cursor-pointer disabled:opacity-50">
            ${iconSvg(Plus, 'w-3 h-3')}<span>Новый Offer</span>
          </button>
        </div>

        ${
          this.manualOfferOut
            ? `<div class="space-y-1.5">
                 <div class="flex items-center justify-between text-[11px] text-[#8e99a8]">
                   <span>1. Отправьте Offer игроку:</span>
                   <button id="btn-copy-offer" type="button" class="text-[#e2e8f0] hover:text-white flex items-center gap-1 cursor-pointer">
                     ${iconSvg(Copy, 'w-3 h-3')}<span>Копировать</span>
                   </button>
                 </div>
                 <textarea readonly rows="2" class="w-full bg-[#08090b] border border-[#242b35] p-1.5 font-mono-code text-[10px] text-[#94a3b8]">${escapeHtml(this.manualOfferOut)}</textarea>
               </div>
               <div class="space-y-1.5">
                 <span class="block text-[11px] text-[#8e99a8]">2. Вставьте Answer от игрока:</span>
                 <textarea id="net-host-answer-in" rows="2" placeholder="D2DF1:..."
                   class="w-full bg-[#08090b] border border-[#242b35] p-1.5 font-mono-code text-[10px] text-white focus:outline-none focus:border-[#e8482b]">${escapeHtml(this.manualAnswerIn)}</textarea>
                 <button id="btn-apply-answer" type="button" ${this.busy ? 'disabled' : ''}
                   class="w-full h-8 bg-[#e8482b] hover:bg-[#f0563a] disabled:opacity-50 text-xs font-semibold text-white cursor-pointer">
                   Применить Answer
                 </button>
               </div>`
            : `<p class="text-[11px] text-[#64748b]">Нажмите «Новый Offer», чтобы сгенерировать приглашение для следующего игрока.</p>`
        }
      </div>
    `;
  }

  private renderManualClientHandshakeHtml(snap: P2PSnapshot): string {
    if (!this.manualAnswerOut) return '';
    return `
      <div class="space-y-1.5 bg-[#0d0f12] border border-[#242b35] p-3">
        <div class="flex items-center justify-between text-[11px] text-[#8e99a8]">
          <span>Отправьте этот Answer хосту:</span>
          <button id="btn-copy-answer" type="button" class="text-[#e2e8f0] hover:text-white flex items-center gap-1 cursor-pointer">
            ${iconSvg(Copy, 'w-3 h-3')}<span>Копировать Answer</span>
          </button>
        </div>
        <textarea readonly rows="3" class="w-full bg-[#08090b] border border-[#242b35] p-1.5 font-mono-code text-[10px] text-[#94a3b8]">${escapeHtml(this.manualAnswerOut)}</textarea>
        ${
          !snap.hostChannelOpen
            ? `<p class="text-[11px] text-[#64748b]">После того как хост применит Answer, игра подключится автоматически.</p>`
            : ''
        }
      </div>
    `;
  }

  private bindEvents(container: HTMLElement): void {
    container.querySelectorAll<HTMLButtonElement>('.net-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.netMode as LobbyTabMode;
        if (next === this.activeMode) return;
        this.activeMode = next;
        localStorage.setItem('d2df_net_mode', next);
        this.render(container);
      });
    });

    const sigInput = container.querySelector<HTMLInputElement>('#net-sig-url');
    sigInput?.addEventListener('input', () => {
      this.signalingUrl = sigInput.value.trim();
      localStorage.setItem('d2df_sig_url', this.signalingUrl);
    });

    const bridgeUrlIn = container.querySelector<HTMLInputElement>('#net-bridge-url');
    bridgeUrlIn?.addEventListener('input', () => {
      this.bridgeUrl = bridgeUrlIn.value.trim();
      localStorage.setItem('d2df_bridge_url', this.bridgeUrl);
    });

    const bridgeTargetIn = container.querySelector<HTMLInputElement>('#net-bridge-target');
    bridgeTargetIn?.addEventListener('input', () => {
      this.bridgeTargetInput = bridgeTargetIn.value.trim();
      localStorage.setItem('d2df_bridge_target', this.bridgeTargetInput);
    });

    const bridgePwIn = container.querySelector<HTMLInputElement>('#net-bridge-pw');
    bridgePwIn?.addEventListener('input', () => {
      this.bridgePassword = bridgePwIn.value;
    });

    const bridgeTokenIn = container.querySelector<HTMLInputElement>('#net-bridge-token');
    bridgeTokenIn?.addEventListener('input', () => {
      this.bridgeToken = bridgeTokenIn.value.trim();
    });

    const bridgeCertIn = container.querySelector<HTMLInputElement>('#net-bridge-certhash');
    bridgeCertIn?.addEventListener('input', () => {
      this.bridgeCertHash = bridgeCertIn.value.trim();
    });

    const hybridChk = container.querySelector<HTMLInputElement>('#net-hybrid-toggle');
    hybridChk?.addEventListener('change', () => {
      this.hybridHostEnabled = hybridChk.checked;
      this.render(container);
    });

    const wadSel = container.querySelector<HTMLSelectElement>('#net-host-wad');
    wadSel?.addEventListener('change', () => {
      this.hostWad = wadSel.value;
    });

    const mapIn = container.querySelector<HTMLInputElement>('#net-host-map');
    mapIn?.addEventListener('input', () => {
      this.hostMap = mapIn.value.toUpperCase();
    });

    const modeSel = container.querySelector<HTMLSelectElement>('#net-host-mode');
    modeSel?.addEventListener('change', () => {
      this.hostMode = modeSel.value as NetGameMode;
    });

    const nameIn = container.querySelector<HTMLInputElement>('#net-host-name');
    nameIn?.addEventListener('input', () => {
      this.hostName = nameIn.value;
    });

    const joinRoomEl = container.querySelector<HTMLInputElement>('#net-join-room');
    joinRoomEl?.addEventListener('input', () => {
      this.joinRoomInput = normalizeRoomCode(joinRoomEl.value);
    });

    const offerInEl = container.querySelector<HTMLTextAreaElement>('#net-client-offer-in');
    offerInEl?.addEventListener('input', () => {
      this.manualOfferIn = offerInEl.value;
    });

    const answerInEl = container.querySelector<HTMLTextAreaElement>('#net-host-answer-in');
    answerInEl?.addEventListener('input', () => {
      this.manualAnswerIn = answerInEl.value;
    });

    container.querySelector('#btn-save-ice')?.addEventListener('click', () => {
      const el = container.querySelector<HTMLTextAreaElement>('#net-ice-input');
      if (!el) return;
      this.iceServersRaw = el.value.trim();
      localStorage.setItem('d2df_ice_servers', this.iceServersRaw);
      const parsed = parseIceServerUrls(this.iceServersRaw);
      this.runtime.getP2P().setIceServers(parsed);
      this.cb.showToast(`Сохранено ICE-серверов: ${parsed.length}`);
    });

    container.querySelector('#btn-connect-bridge')?.addEventListener('click', () => {
      void this.handleConnectBridgeProxy(container);
    });

    container.querySelector('#btn-bridge-reconnect-game')?.addEventListener('click', () => {
      const bsnap = this.lastBridgeSnapshot;
      if (!bsnap.connected || !bsnap.virtualIp) return;
      const targetPort = parseServerAddress(bsnap.targetDisplay || '127.0.0.1:25666').port;
      void this.cb.ensureEngineRunning().then(() => {
        this.runtime.connectToBridgeServer(bsnap.virtualIp, targetPort, this.bridgePassword);
        this.cb.closeDrawer();
      });
    });

    container.querySelector('#btn-attach-tunnel')?.addEventListener('click', () => {
      void this.handleAttachReverseTunnel(container);
    });

    container.querySelector('#btn-copy-desktop-cmd')?.addEventListener('click', () => {
      const bsnap = this.lastBridgeSnapshot;
      const cmd = `connect ${extractHostFromUrl(bsnap.bridgeUrl)} ${bsnap.publicPort}`;
      void this.copyText(cmd, 'Команда подключения для ПК скопирована');
    });

    container.querySelector('#btn-start-host')?.addEventListener('click', () => {
      void this.handleStartHost(container);
    });

    container.querySelector('#btn-join-ws')?.addEventListener('click', () => {
      void this.handleJoinWs(container);
    });

    container.querySelector('#btn-join-manual')?.addEventListener('click', () => {
      void this.handleJoinManual(container);
    });

    container.querySelector('#btn-new-manual-offer')?.addEventListener('click', () => {
      void this.handleCreateManualOffer(container);
    });

    container.querySelector('#btn-apply-answer')?.addEventListener('click', () => {
      void this.handleApplyManualAnswer(container);
    });

    container.querySelector('#btn-copy-offer')?.addEventListener('click', () => {
      void this.copyText(this.manualOfferOut, 'SDP Offer скопирован');
    });

    container.querySelector('#btn-copy-answer')?.addEventListener('click', () => {
      void this.copyText(this.manualAnswerOut, 'SDP Answer скопирован');
    });

    container.querySelector('#btn-copy-room')?.addEventListener('click', () => {
      void this.copyText(this.lastSnapshot.roomCode, 'Код комнаты скопирован');
    });

    container.querySelector('#btn-copy-invite')?.addEventListener('click', () => {
      void this.copyText(this.buildInviteLink(this.lastSnapshot.roomCode), 'Ссылка-приглашение скопирована');
    });

    container.querySelector('#btn-connect-now')?.addEventListener('click', () => {
      void this.cb.ensureEngineRunning().then(() => {
        this.runtime.connectToP2PHost(DEFAULT_GAME_PORT);
        this.cb.closeDrawer();
      });
    });

    container.querySelector('#btn-stop-net')?.addEventListener('click', () => {
      this.pendingManualPeerId = '';
      this.pendingManualPeerIp = '';
      this.manualOfferOut = '';
      this.manualAnswerIn = '';
      this.manualAnswerOut = '';
      this.runtime.leaveNetGame();
      this.cb.showToast('Сетевая сессия остановлена');
      this.render(container);
    });
  }

  private async handleConnectBridgeProxy(container: HTMLElement): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render(container);
    try {
      const { host, port } = parseServerAddress(this.bridgeTargetInput);
      const res = await this.runtime.getBridge().connectProxy({
        bridgeUrl: this.bridgeUrl,
        targetHost: host,
        targetPort: port,
        token: this.bridgeToken || undefined,
        certHashHex: this.bridgeCertHash || undefined,
      });
      await this.cb.ensureEngineRunning();
      this.runtime.connectToBridgeServer(res.virtualIp, res.targetPort, this.bridgePassword);
      this.cb.showToast(`Bridge подключён → ${res.resolvedTarget}`);
      this.cb.closeDrawer();
    } catch (err: unknown) {
      this.cb.showToast(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.render(container);
    }
  }

  private async handleAttachReverseTunnel(container: HTMLElement): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render(container);
    try {
      const res = await this.runtime.getBridge().openReverseTunnel({
        bridgeUrl: this.bridgeUrl,
        gamePort: DEFAULT_GAME_PORT,
        token: this.bridgeToken || undefined,
        certHashHex: this.bridgeCertHash || undefined,
      });
      this.cb.showToast(`UDP-туннель открыт на порту ${res.publicPort}`);
    } catch (err: unknown) {
      this.cb.showToast(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.render(container);
    }
  }

  private async handleStartHost(container: HTMLElement): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render(container);
    try {
      await this.cb.ensureEngineRunning();

      if (this.activeMode === 'ws') {
        const validUrl = validateSignalingUrl(this.signalingUrl);
        const room = await this.runtime.getP2P().startHostWs(validUrl);
        this.runtime.startHostGame({
          wad: this.hostWad,
          map: this.hostMap,
          mode: this.hostMode,
          port: DEFAULT_GAME_PORT,
          localPlayers: 1,
          serverName: this.hostName,
        });
        if (this.hybridHostEnabled) {
          const tun = await this.runtime.getBridge().openReverseTunnel({
            bridgeUrl: this.bridgeUrl,
            gamePort: DEFAULT_GAME_PORT,
            token: this.bridgeToken || undefined,
            certHashHex: this.bridgeCertHash || undefined,
          });
          this.cb.showToast(`Гибридный сервер: комната ${room} + UDP :${tun.publicPort}`);
        } else {
          this.cb.showToast(`Сервер запущен · комната ${room}`);
        }
      } else {
        this.runtime.getP2P().startHostManual();
        this.runtime.startHostGame({
          wad: this.hostWad,
          map: this.hostMap,
          mode: this.hostMode,
          port: DEFAULT_GAME_PORT,
          localPlayers: 1,
          serverName: this.hostName,
        });
        const offer = await this.runtime.getP2P().createManualOffer();
        this.pendingManualPeerId = offer.peerId;
        this.pendingManualPeerIp = offer.virtualIp;
        this.manualOfferOut = offer.offerToken;
        this.manualAnswerIn = '';
        if (this.hybridHostEnabled) {
          const tun = await this.runtime.getBridge().openReverseTunnel({
            bridgeUrl: this.bridgeUrl,
            gamePort: DEFAULT_GAME_PORT,
            token: this.bridgeToken || undefined,
            certHashHex: this.bridgeCertHash || undefined,
          });
          this.cb.showToast(`Гибридный сервер запущен · UDP :${tun.publicPort}`);
        } else {
          this.cb.showToast(`Сервер запущен · Offer для ${offer.virtualIp} готов`);
        }
      }
    } catch (err: unknown) {
      this.cb.showToast(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.render(container);
    }
  }

  private async handleCreateManualOffer(container: HTMLElement): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render(container);
    try {
      const offer = await this.runtime.getP2P().createManualOffer();
      this.pendingManualPeerId = offer.peerId;
      this.pendingManualPeerIp = offer.virtualIp;
      this.manualOfferOut = offer.offerToken;
      this.manualAnswerIn = '';
      this.cb.showToast(`Offer для ${offer.virtualIp} создан`);
    } catch (err: unknown) {
      this.cb.showToast(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.render(container);
    }
  }

  private async handleApplyManualAnswer(container: HTMLElement): Promise<void> {
    if (this.busy || !this.pendingManualPeerId) return;
    this.busy = true;
    this.render(container);
    try {
      await this.runtime.getP2P().acceptManualAnswer(this.pendingManualPeerId, this.manualAnswerIn);
      this.cb.showToast(`Answer принят для ${this.pendingManualPeerIp}`);
      this.manualOfferOut = '';
      this.manualAnswerIn = '';
      this.pendingManualPeerId = '';
      this.pendingManualPeerIp = '';
    } catch (err: unknown) {
      this.cb.showToast(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.render(container);
    }
  }

  private async handleJoinWs(container: HTMLElement): Promise<void> {
    if (this.busy) return;
    const code = normalizeRoomCode(this.joinRoomInput);
    if (!isValidRoomCode(code)) {
      this.cb.showToast('Введите корректный код комнаты (4–12 символов A–Z, 0–9).');
      return;
    }
    this.busy = true;
    this.render(container);
    try {
      const validUrl = validateSignalingUrl(this.signalingUrl);
      await this.runtime.getP2P().joinClientWs(validUrl, code);
      this.cb.showToast(`Подключение к комнате ${code}...`);
    } catch (err: unknown) {
      this.cb.showToast(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.render(container);
    }
  }

  private async handleJoinManual(container: HTMLElement): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render(container);
    try {
      const { answerToken } = await this.runtime.getP2P().joinClientManual(this.manualOfferIn);
      this.manualAnswerOut = answerToken;
      this.cb.showToast('Answer создан — отправьте его хосту.');
    } catch (err: unknown) {
      this.cb.showToast(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.render(container);
    }
  }
}
