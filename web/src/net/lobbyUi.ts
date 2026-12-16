import { Copy, Link, Network, Play, Plus, Radio, Unplug } from 'lucide';
import { createElement } from 'lucide';
import type { Doom2DFRuntime, NetGameMode } from '../engine/runtime';
import type { UserFileRecord } from '../wasi/idb';
import { DEFAULT_GAME_PORT, VIRTUAL_HOST_IP } from './router';
import { isValidRoomCode, normalizeRoomCode, validateSignalingUrl } from './signaling';
import { parseIceServerUrls, type P2PSnapshot, type SignalingMode } from './webrtc';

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

export interface LobbyUiCallbacks {
  ensureEngineRunning: () => Promise<void>;
  showToast: (msg: string) => void;
  closeDrawer: () => void;
  getUserFiles: () => UserFileRecord[];
}

export class NetworkLobbyController {
  private runtime: Doom2DFRuntime;
  private cb: LobbyUiCallbacks;

  private signalingMode: SignalingMode =
    (localStorage.getItem('d2df_net_mode') as SignalingMode) || 'manual';
  private signalingUrl: string =
    localStorage.getItem('d2df_sig_url') ||
    `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.hostname || 'localhost'}:8787`;
  private iceServersRaw: string =
    localStorage.getItem('d2df_ice_servers') ||
    'stun:stun.l.google.com:19302\nstun:stun1.l.google.com:19302';

  private hostWad = 'doom2d.pk3';
  private hostMap = 'MAP01';
  private hostMode: NetGameMode = 'DM';
  private hostName = 'Doom2DF Web P2P';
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

  constructor(runtime: Doom2DFRuntime, cb: LobbyUiCallbacks) {
    this.runtime = runtime;
    this.cb = cb;
    this.runtime.getP2P().setIceServers(parseIceServerUrls(this.iceServersRaw));
    this.lastSnapshot = this.runtime.getP2P().getSnapshot();

    // Parse optional invite query params (?room=XXXX&sig=wss://...)
    const params = new URLSearchParams(window.location.search);
    const roomParam = normalizeRoomCode(params.get('room') || '');
    if (isValidRoomCode(roomParam)) {
      this.joinRoomInput = roomParam;
      this.signalingMode = 'ws';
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
    const isActive = snap.role !== 'idle';
    const wads = this.getAvailableWads();
    if (!wads.includes(this.hostWad)) {
      this.hostWad = wads[0] || 'doom2d.pk3';
    }

    container.innerHTML = `
      <section class="space-y-2.5">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">Режим сигналинга WebRTC</h3>
          <span class="font-mono-code text-[11px] text-[#8e99a8]">ENet 1.3.18 · UDP/DC</span>
        </div>

        <div class="grid grid-cols-2 bg-[#0d0f12] border border-[#242b35] text-xs">
          <button data-net-mode="manual" type="button" ${isActive ? 'disabled' : ''}
            class="net-mode-btn py-2 px-2 font-medium cursor-pointer disabled:opacity-50 transition-colors ${
              this.signalingMode === 'manual'
                ? 'bg-[#e8482b] text-white'
                : 'text-[#94a3b8] hover:text-white'
            }">
            Без сервера (SDP)
          </button>
          <button data-net-mode="ws" type="button" ${isActive ? 'disabled' : ''}
            class="net-mode-btn py-2 px-2 font-medium border-l border-[#242b35] cursor-pointer disabled:opacity-50 transition-colors ${
              this.signalingMode === 'ws'
                ? 'bg-[#e8482b] text-white'
                : 'text-[#94a3b8] hover:text-white'
            }">
            Код комнаты (WS)
          </button>
        </div>

        ${
          this.signalingMode === 'ws'
            ? `<div class="space-y-1.5">
                 <label for="net-sig-url" class="block text-[11px] text-[#8e99a8]">Адрес WebSocket-сигналинга (scripts/signaling-server.mjs или wss://):</label>
                 <input id="net-sig-url" type="text" value="${escapeHtml(this.signalingUrl)}" ${isActive ? 'disabled' : ''}
                   placeholder="ws://localhost:8787"
                   class="w-full bg-[#0d0f12] border border-[#242b35] px-2.5 py-1.5 font-mono-code text-xs text-white focus:outline-none focus:border-[#e8482b] disabled:opacity-60" />
               </div>`
            : `<p class="text-[11px] text-[#8e99a8] leading-relaxed">
                 Прямое P2P-соединение без какого-либо сервера: хост и клиент обмениваются компактным кодом SDP через любой чат.
               </p>`
        }
      </section>

      ${isActive ? this.renderActiveSessionHtml(snap) : this.renderIdleFormsHtml(wads)}

      <details class="border-t border-[#242b35] pt-3">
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
      </details>
    `;

    this.bindEvents(container);
  }

  private renderIdleFormsHtml(wads: string[]): string {
    return `
      <!-- Host section -->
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

        <button id="btn-start-host" type="button" ${this.busy ? 'disabled' : ''}
          class="w-full h-9 bg-[#e8482b] hover:bg-[#f0563a] disabled:opacity-50 text-white text-xs font-semibold uppercase tracking-wide flex items-center justify-center gap-1.5 cursor-pointer">
          ${iconSvg(Play, 'w-3.5 h-3.5')}
          <span>${this.signalingMode === 'ws' ? 'Создать комнату и запустить сервер' : 'Запустить сервер и создать Offer'}</span>
        </button>
      </section>

      <!-- Client join section -->
      <section class="space-y-2.5 border-t border-[#242b35] pt-3">
        <div class="flex items-center gap-2">
          ${iconSvg(Network, 'w-3.5 h-3.5 text-[#f5a623]')}
          <h3 class="text-xs font-semibold uppercase tracking-wider text-[#f1f5f9]">Подключиться к хосту (Клиент)</h3>
        </div>

        ${
          this.signalingMode === 'ws'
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

  private renderActiveSessionHtml(snap: P2PSnapshot): string {
    const isHost = snap.role === 'host';
    const inviteLink = snap.mode === 'ws' && snap.roomCode ? this.buildInviteLink(snap.roomCode) : '';

    return `
      <section class="space-y-2.5 border-t border-[#242b35] pt-3">
        <div class="bg-[#0d0f12] border border-[#242b35] p-3 space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-semibold uppercase tracking-wide ${isHost ? 'text-[#e8482b]' : 'text-[#f5a623]'}">
              ${isHost ? 'ХОСТ' : 'КЛИЕНТ'} · ${escapeHtml(snap.localIp)}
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
          ${iconSvg(Unplug, 'w-3.5 h-3.5')}<span>Отключиться и остановить P2P</span>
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
        const next = btn.dataset.netMode as SignalingMode;
        if (next === this.signalingMode) return;
        this.signalingMode = next;
        localStorage.setItem('d2df_net_mode', next);
        this.render(container);
      });
    });

    const sigInput = container.querySelector<HTMLInputElement>('#net-sig-url');
    sigInput?.addEventListener('input', () => {
      this.signalingUrl = sigInput.value.trim();
      localStorage.setItem('d2df_sig_url', this.signalingUrl);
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
      this.cb.showToast('P2P-сессия остановлена');
      this.render(container);
    });
  }

  private async handleStartHost(container: HTMLElement): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render(container);
    try {
      await this.cb.ensureEngineRunning();

      if (this.signalingMode === 'ws') {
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
        this.cb.showToast(`Сервер запущен · комната ${room}`);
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
        this.cb.showToast(`Сервер запущен · Offer для ${offer.virtualIp} готов`);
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
