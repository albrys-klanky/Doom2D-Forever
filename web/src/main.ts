import './style.css';
import {
  createElement,
  Download,
  ExternalLink,
  FolderArchive,
  Gamepad2,
  HardDrive,
  Maximize2,
  Minimize2,
  Network,
  Play,
  RotateCcw,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide';
import {
  clearAllSavedData,
  exportSavesJson,
  extractConfigLanguage,
  importSavesJson,
  isSaveArchiveFile,
  removePersistedFile,
  saveCustomWadFile,
  updatePersistedConfigLanguage,
  type AssetLoadProgress,
  type AssetManifest,
  type WadTargetDir,
} from './assets/dfAssets';
declare const __D2DF_ENABLE_TEST_HOOK__: boolean;
import { Doom2DFRuntime, type EngineStatus } from './engine/runtime';
import {
  LiveTouchKeyboardController,
  TouchGamepadOverlay,
  type TouchMode,
  type TouchSize,
} from './engine/touch';
import { NetworkLobbyController } from './net/lobbyUi';
import { resolveBuildAndBackendInfo } from './ui/buildInfo';
import { PwaController } from './ui/pwa';
import { getAllUserFiles, type UserFileRecord } from './wasi/idb';
import { isDownloadedResourcePath } from './wasi/vfs';

type DrawerTab = 'network' | 'wads' | 'saves' | 'controls';
type PixelScale = 'auto' | '1x' | '2x';
type GameLang = 'Russian' | 'English';

function iconSvg(iconNode: Parameters<typeof createElement>[0], cls = 'w-4 h-4'): string {
  const el = createElement(iconNode);
  el.setAttribute('class', cls);
  return el.outerHTML;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

class Doom2DFApp {
  private root: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private runtime!: Doom2DFRuntime;
  private lobby!: NetworkLobbyController;
  private pwa!: PwaController;
  private touchOverlay!: TouchGamepadOverlay;
  private touchKeyboard!: LiveTouchKeyboardController;
  private engineStatus: EngineStatus = 'idle';
  private netRefreshTimer = 0;

  private langExplicit = localStorage.getItem('d2df_lang') !== null;
  private lang: GameLang = (() => {
    const stored = localStorage.getItem('d2df_lang');
    return stored === 'Russian' || stored === 'English' ? stored : 'English';
  })();
  private pixelScale: PixelScale = (localStorage.getItem('d2df_scale') as PixelScale) || 'auto';
  private touchMode: TouchMode = (localStorage.getItem('d2df_touch') as TouchMode) || 'auto';
  private touchSize: TouchSize = (() => {
    const raw = localStorage.getItem('d2df_touch_size');
    return raw === 'sm' || raw === 'md' || raw === 'lg' ? raw : 'md';
  })();
  private volume = Number(localStorage.getItem('d2df_vol') ?? '0.85');
  private muted = localStorage.getItem('d2df_muted') === '1';

  private drawerOpen = false;
  private drawerTab: DrawerTab = 'wads';
  private wadTargetDir: WadTargetDir = '/maps';
  private manifest: AssetManifest | null = null;
  private userFiles: UserFileRecord[] = [];
  private gamepadCount = 0;
  private logs: Array<{ stream: 'stdout' | 'stderr'; line: string }> = [];
  private toastMsg = '';
  private toastTimer = 0;
  private resetConfirmPending = false;

  // DOM refs
  private overlayEl!: HTMLElement;
  private overlayTitleEl!: HTMLElement;
  private overlaySubEl!: HTMLElement;
  private progressWrapEl!: HTMLElement;
  private progressBarEl!: HTMLElement;
  private progressTextEl!: HTMLElement;
  private playBtnEl!: HTMLButtonElement;
  private drawerEl!: HTMLElement;
  private drawerBodyEl!: HTMLElement;
  private toastEl!: HTMLElement;
  private muteBtnEl!: HTMLButtonElement;
  private fsBtnEl!: HTMLButtonElement;
  private mobileInputWrapEl!: HTMLElement;
  private mobileInputEl!: HTMLInputElement;
  private launchBuildInfoEl!: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    this.renderShell();
    this.initRuntime();
    this.initPwaAndTouch();
    void this.refreshUserFiles();
    if (this.lobby.hasInviteRoom()) {
      this.openDrawer('network');
    }
    void this.pwa.cacheReady
      .then(() => this.runtime.preloadAssets())
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.updateStatus('error', msg);
      });
  }

  private renderShell(): void {
    const buildInfo = resolveBuildAndBackendInfo();
    this.root.innerHTML = `
      <header class="h-11 sm:h-[52px] shrink-0 bg-[#14181e] border-b border-[#242b35] px-2 sm:px-4 flex items-center justify-between gap-1.5 sm:gap-4 select-none z-20 overflow-hidden">
        <a id="repo-brand-link"
          href="https://github.com/albrys-klanky/Web-Doom2D-Forever"
          target="_blank"
          rel="noopener noreferrer"
          title="${escapeHtml(`Web Doom 2D Forever ${buildInfo.version} (${buildInfo.shortSha}) · ${buildInfo.compactSummary}`)}"
          class="flex items-center gap-2 sm:gap-3 min-w-0 group cursor-pointer">
          <div class="w-6 h-6 sm:w-7 sm:h-7 bg-[#e8482b] group-hover:bg-[#f0563a] transition-colors flex items-center justify-center shrink-0">
            <span class="font-display font-extrabold text-xs sm:text-sm tracking-tight text-[#0d0f12]">2D</span>
          </div>
          <div class="flex items-baseline gap-2 min-w-0">
            <h1 class="font-display font-bold text-xs sm:text-lg tracking-wide sm:tracking-wider uppercase text-[#f1f5f9] group-hover:text-white leading-none truncate transition-colors">
              WEB DOOM 2D FOREVER
            </h1>
            <span id="header-build-badge" class="hidden sm:inline-flex items-center gap-1 text-xs text-[#8e99a8] group-hover:text-[#cbd5e1] font-mono-code shrink-0 transition-colors">
              <span>${escapeHtml(buildInfo.version)} · ${escapeHtml(buildInfo.shortSha)}</span>
              ${iconSvg(ExternalLink, 'w-3 h-3')}
            </span>
          </div>
        </a>

        <div class="flex items-center gap-1 sm:gap-3 shrink-0">
          <div class="flex items-center gap-1.5 bg-[#0d0f12] border border-[#242b35] px-1.5 sm:px-2 h-7 sm:h-8">
            <button id="btn-mute" type="button" title="Audio" class="text-[#cbd5e1] hover:text-white cursor-pointer flex items-center">
              ${iconSvg(this.muted ? VolumeX : Volume2, 'w-3.5 h-3.5 sm:w-4 sm:h-4')}
            </button>
            <input id="vol-slider" type="range" min="0" max="100" value="${Math.round(this.volume * 100)}"
              class="hidden sm:block w-16 md:w-20 accent-[#e8482b] cursor-pointer h-1" aria-label="Volume" />
          </div>

          <div class="hidden md:flex items-center bg-[#0d0f12] border border-[#242b35] h-8 text-xs font-mono-code" title="Canvas render resolution scaling">
            <button data-scale="auto" title="AUTO: smooth viewport fit / native DPI" class="scale-btn px-2 h-full cursor-pointer transition-colors">AUTO</button>
            <button data-scale="1x" title="1X: 1:1 native pixel resolution (sharpest)" class="scale-btn px-2 h-full cursor-pointer border-l border-[#242b35] transition-colors">1X</button>
            <button data-scale="2x" title="2X: half internal resolution (2x chunky retro pixels)" class="scale-btn px-2 h-full cursor-pointer border-l border-[#242b35] transition-colors">2X</button>
          </div>

          <div class="flex items-center bg-[#0d0f12] border border-[#242b35] h-7 sm:h-8 text-[11px] sm:text-xs font-mono-code" title="Game UI language">
            <button data-lang="Russian" title="Russian language" class="lang-btn px-1.5 sm:px-2 h-full cursor-pointer transition-colors">RU</button>
            <button data-lang="English" title="English language" class="lang-btn px-1.5 sm:px-2 h-full cursor-pointer border-l border-[#242b35] transition-colors">EN</button>
          </div>

          <button id="btn-fullscreen" type="button" title="Fullscreen"
            class="h-7 w-7 sm:h-8 sm:w-8 flex items-center justify-center bg-[#0d0f12] border border-[#242b35] text-[#cbd5e1] hover:text-white hover:border-[#3b4656] cursor-pointer">
            ${iconSvg(Maximize2, 'w-3.5 h-3.5 sm:w-4 sm:h-4')}
          </button>
        </div>

        <div class="flex items-center gap-1 sm:gap-1.5 shrink-0">
          <button id="btn-pwa-install" type="button" title="Install as App"
            class="hidden h-7 sm:h-8 px-2 sm:px-2.5 flex items-center gap-1.5 bg-[#e8482b] hover:bg-[#f0563a] text-xs font-semibold text-white cursor-pointer">
            ${iconSvg(Download, 'w-3.5 h-3.5')}
            <span class="hidden sm:inline">Install</span>
          </button>
          <button data-drawer="network" type="button" title="Network"
            class="drawer-open-btn h-7 sm:h-8 px-1.5 sm:px-2.5 flex items-center gap-1.5 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs font-medium text-[#e2e8f0] cursor-pointer">
            ${iconSvg(Network, 'w-3.5 h-3.5 text-[#e8482b]')}
            <span class="hidden sm:inline">Network</span>
          </button>
          <button data-drawer="wads" type="button" title="WADs"
            class="drawer-open-btn h-7 sm:h-8 px-1.5 sm:px-2.5 flex items-center gap-1.5 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs font-medium text-[#e2e8f0] cursor-pointer">
            ${iconSvg(FolderArchive, 'w-3.5 h-3.5 text-[#f5a623]')}
            <span class="hidden md:inline">WAD</span>
          </button>
          <button data-drawer="saves" type="button" title="Saves"
            class="drawer-open-btn h-7 sm:h-8 px-1.5 sm:px-2.5 flex items-center gap-1.5 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs font-medium text-[#e2e8f0] cursor-pointer">
            ${iconSvg(HardDrive, 'w-3.5 h-3.5 text-[#cbd5e1]')}
            <span class="hidden lg:inline">Saves</span>
          </button>
          <button data-drawer="controls" type="button" title="Controls"
            class="drawer-open-btn h-7 sm:h-8 px-1.5 sm:px-2.5 flex items-center gap-1.5 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs font-medium text-[#e2e8f0] cursor-pointer">
            ${iconSvg(Gamepad2, 'w-3.5 h-3.5 text-[#cbd5e1]')}
            <span class="hidden xl:inline">Controls</span>
          </button>
        </div>
      </header>

      <main id="viewport-stage" class="relative flex-1 bg-[#08090b] overflow-hidden flex items-center justify-center">
        <canvas id="d2df-canvas" tabindex="0" class="pixel-canvas w-full h-full block focus:outline-none"></canvas>

        <!-- Clean launch & asset loading overlay -->
        <div id="launch-overlay" class="absolute inset-0 bg-[#08090b]/92 flex items-center justify-center p-3 sm:p-6 z-10">
          <div class="w-full max-w-md bg-[#14181e] border border-[#242b35] p-4 sm:p-6">
            <div class="flex items-center gap-3 mb-4">
              <div class="w-10 h-10 bg-[#e8482b] flex items-center justify-center shrink-0">
                <span class="font-display font-extrabold text-xl text-[#0d0f12]">2D</span>
              </div>
              <div>
                <h2 id="overlay-title" class="font-display font-bold text-2xl tracking-wide uppercase text-white leading-tight">
                  WEB DOOM 2D FOREVER
                </h2>
                <p id="overlay-sub" class="text-xs text-[#8e99a8]">
                  Free Pascal engine port to WebAssembly + WebGL2 + Web Audio + WebRTC P2P
                </p>
              </div>
            </div>

            <div id="progress-wrap" class="mb-5 hidden">
              <div class="flex items-center justify-between text-xs text-[#94a3b8] mb-1.5 font-mono-code">
                <span id="progress-text" class="truncate pr-2">Preparing assets...</span>
              </div>
              <div class="w-full h-1.5 bg-[#0d0f12] overflow-hidden">
                <div id="progress-bar" class="h-full bg-[#e8482b] transition-all duration-150" style="width: 0%"></div>
              </div>
            </div>

            <div class="flex items-center gap-2">
              <button id="btn-play" type="button"
                class="flex-1 h-11 bg-[#e8482b] hover:bg-[#f0563a] disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold text-sm tracking-wide uppercase flex items-center justify-center gap-2 cursor-pointer transition-colors">
                ${iconSvg(Play, 'w-4 h-4')}
                <span>Play</span>
              </button>
              <button id="btn-open-net-cta" type="button"
                class="h-11 px-3.5 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-[#e2e8f0] text-sm font-medium flex items-center gap-1.5 cursor-pointer transition-colors">
                ${iconSvg(Network, 'w-4 h-4 text-[#e8482b]')}
                <span>Network</span>
              </button>
              <button id="btn-open-wads-cta" type="button"
                class="h-11 px-3.5 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-[#e2e8f0] text-sm font-medium cursor-pointer transition-colors">
                WAD
              </button>
            </div>

            <div id="launch-build-info" class="mt-4 border border-[#242b35] bg-[#0d0f12] p-3 space-y-2 text-[11px]"></div>

            <div class="mt-3 pt-3 border-t border-[#242b35] flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] sm:text-xs text-[#8e99a8]">
              <span>Assets: open DF-Assets</span>
              <span class="font-mono-code">WASD / Arrows · Enter · Esc</span>
            </div>
          </div>
        </div>

        <!-- Multi-touch virtual gamepad overlay -->
        <div id="touch-overlay" class="hidden pointer-events-none absolute inset-0 z-15"></div>

        <!-- Direct live touch keyboard & console helper bar (streams keystrokes directly; no buffered OK submit) -->
        <div id="mobile-input-wrap"
          class="hidden absolute bottom-2 left-1/2 -translate-x-1/2 max-w-[calc(100vw-1rem)] bg-[#14181e]/95 border border-[#2c3543] px-2 py-1.5 flex items-center gap-1.5 z-20 select-none"
          style="touch-action: none;">
          <input id="mobile-text-input" type="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
            aria-label="Direct live game text input"
            class="w-1 h-7 opacity-0 pointer-events-none shrink-0" />
          <span class="hidden sm:inline text-[11px] font-mono-code text-[#8e99a8] pr-1">LIVE</span>
          <button data-kbd-key="Tab" type="button" aria-label="Autocomplete (Tab)"
            class="h-9 min-w-[44px] px-2.5 bg-[#1b212a] active:bg-[#334155] border border-[#334155] text-xs font-mono-code font-semibold text-[#e2e8f0] cursor-pointer">TAB</button>
          <button data-kbd-key="ArrowUp" type="button" aria-label="History Previous"
            class="h-9 min-w-[38px] px-2 bg-[#1b212a] active:bg-[#334155] border border-[#334155] text-sm font-mono-code font-semibold text-[#e2e8f0] cursor-pointer">▲</button>
          <button data-kbd-key="ArrowDown" type="button" aria-label="History Next"
            class="h-9 min-w-[38px] px-2 bg-[#1b212a] active:bg-[#334155] border border-[#334155] text-sm font-mono-code font-semibold text-[#e2e8f0] cursor-pointer">▼</button>
          <button data-kbd-key="Backspace" type="button" aria-label="Backspace"
            class="h-9 min-w-[40px] px-2 bg-[#1b212a] active:bg-[#334155] border border-[#334155] text-sm font-mono-code font-semibold text-[#e2e8f0] cursor-pointer">⌫</button>
          <button data-kbd-key="Enter" type="button" aria-label="Enter"
            class="h-9 min-w-[44px] px-2.5 bg-[#e8482b] active:bg-[#f0563a] text-sm font-mono-code font-semibold text-white cursor-pointer">↵</button>
          <button data-kbd-key="Backquote" type="button" aria-label="Toggle Console"
            class="h-9 min-w-[38px] px-2 bg-[#1b212a] active:bg-[#334155] border border-[#334155] text-sm font-mono-code font-semibold text-[#e2e8f0] cursor-pointer">~</button>
          <button id="mobile-text-close" type="button" aria-label="Hide Keyboard"
            class="h-9 min-w-[36px] px-2 text-[#8e99a8] hover:text-white cursor-pointer flex items-center justify-center">${iconSvg(X, 'w-4 h-4')}</button>
        </div>

        <!-- Subtle offline indicator -->
        <div id="offline-banner"
          class="hidden absolute bottom-4 left-4 bg-[#14181e]/95 border border-[#f5a623]/60 px-3 py-1.5 text-xs text-[#fde68a] flex items-center gap-2 z-30">
          <span class="w-2 h-2 bg-[#f5a623] shrink-0"></span>
          <span>Offline mode — using local files and cache</span>
        </div>

        <!-- Toast notification -->
        <div id="toast" class="hidden absolute bottom-4 right-4 bg-[#14181e] border border-[#323c4c] px-3.5 py-2 text-xs text-[#f1f5f9] z-30"></div>

        <!-- iOS Safari PWA install guide modal -->
        <div id="ios-install-modal" class="hidden fixed inset-0 bg-[#08090b]/80 flex items-center justify-center p-4 z-50">
          <div class="w-full max-w-sm bg-[#14181e] border border-[#2c3543] p-5 space-y-3">
            <h3 class="font-display font-bold text-lg uppercase tracking-wide text-white">Install on iPhone / iPad</h3>
            <p class="text-xs text-[#cbd5e1] leading-relaxed">
              1. Tap the <strong class="text-white">Share</strong> button in the Safari toolbar.<br />
              2. Choose <strong class="text-white">Add to Home Screen</strong> and confirm.
            </p>
            <button id="ios-install-close" type="button"
              class="w-full h-9 bg-[#e8482b] hover:bg-[#f0563a] text-xs font-semibold uppercase tracking-wide text-white cursor-pointer">
              Got it
            </button>
          </div>
        </div>
      </main>

      <!-- Slide-over side drawer -->
      <aside id="side-drawer"
        class="fixed top-11 sm:top-[52px] right-0 bottom-0 w-full max-w-[430px] bg-[#14181e] border-l border-[#242b35] z-30 transform translate-x-full transition-transform duration-200 flex flex-col">
        <div class="h-11 px-3 border-b border-[#242b35] flex items-center justify-between shrink-0">
          <div class="flex items-center gap-1">
            <button data-tab="network" class="tab-btn px-2 py-1.5 text-xs font-semibold cursor-pointer">Network</button>
            <button data-tab="wads" class="tab-btn px-2 py-1.5 text-xs font-semibold cursor-pointer">WAD</button>
            <button data-tab="saves" class="tab-btn px-2 py-1.5 text-xs font-semibold cursor-pointer">Saves</button>
            <button data-tab="controls" class="tab-btn px-2 py-1.5 text-xs font-semibold cursor-pointer">Controls</button>
          </div>
          <button id="btn-close-drawer" type="button" class="p-1.5 text-[#8e99a8] hover:text-white cursor-pointer" title="Close">
            ${iconSvg(X, 'w-4 h-4')}
          </button>
        </div>
        <div id="drawer-body" class="flex-1 overflow-y-auto p-4 space-y-4"></div>
      </aside>
    `;

    this.canvas = this.root.querySelector<HTMLCanvasElement>('#d2df-canvas')!;
    this.overlayEl = this.root.querySelector<HTMLElement>('#launch-overlay')!;
    this.overlayTitleEl = this.root.querySelector<HTMLElement>('#overlay-title')!;
    this.overlaySubEl = this.root.querySelector<HTMLElement>('#overlay-sub')!;
    this.progressWrapEl = this.root.querySelector<HTMLElement>('#progress-wrap')!;
    this.progressBarEl = this.root.querySelector<HTMLElement>('#progress-bar')!;
    this.progressTextEl = this.root.querySelector<HTMLElement>('#progress-text')!;
    this.playBtnEl = this.root.querySelector<HTMLButtonElement>('#btn-play')!;
    this.drawerEl = this.root.querySelector<HTMLElement>('#side-drawer')!;
    this.drawerBodyEl = this.root.querySelector<HTMLElement>('#drawer-body')!;
    this.toastEl = this.root.querySelector<HTMLElement>('#toast')!;
    this.muteBtnEl = this.root.querySelector<HTMLButtonElement>('#btn-mute')!;
    this.fsBtnEl = this.root.querySelector<HTMLButtonElement>('#btn-fullscreen')!;
    this.mobileInputWrapEl = this.root.querySelector<HTMLElement>('#mobile-input-wrap')!;
    this.mobileInputEl = this.root.querySelector<HTMLInputElement>('#mobile-text-input')!;
    this.launchBuildInfoEl = this.root.querySelector<HTMLElement>('#launch-build-info')!;

    this.renderLaunchBuildInfo();
    this.bindHeaderEvents();
    this.syncToggleButtons();
  }

  private renderLaunchBuildInfo(): void {
    const info = resolveBuildAndBackendInfo();
    const shaHtml = info.commitUrl
      ? `<a href="${escapeHtml(info.commitUrl)}" target="_blank" rel="noopener noreferrer"
           title="${escapeHtml(`Commit ${info.gitSha}`)}"
           class="inline-flex items-center gap-1 font-mono-code text-[#e2e8f0] hover:text-white underline decoration-[#475569] underline-offset-2">
           <span>${escapeHtml(info.shortSha)}</span>
           ${iconSvg(ExternalLink, 'w-3 h-3 text-[#8e99a8]')}
         </a>`
      : `<span class="font-mono-code text-[#e2e8f0]" title="${escapeHtml(info.gitSha)}">${escapeHtml(info.shortSha)}</span>`;

    const overrideTag = info.isCustomBridge
      ? `<span class="ml-1.5 px-1 py-0.5 bg-[#f5a623]/15 border border-[#f5a623]/40 text-[#fde68a] font-mono-code text-[10px]">CUSTOM</span>`
      : '';

    this.launchBuildInfoEl.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
          <span class="text-[#8e99a8] uppercase tracking-wider text-[10px] font-semibold">Build</span>
          <span class="font-mono-code text-white font-semibold">${escapeHtml(info.version)}</span>
          <span class="text-[#475569]">·</span>
          ${shaHtml}
        </div>
        <button id="btn-open-build-details" type="button"
          class="shrink-0 text-[11px] font-medium text-[#cbd5e1] hover:text-white underline decoration-[#475569] underline-offset-2 cursor-pointer">
          Details
        </button>
      </div>
      <div class="border-t border-[#1e242d] pt-2 space-y-1.5 text-[11px] leading-snug">
        <div class="flex items-baseline justify-between gap-3">
          <span class="text-[#8e99a8] shrink-0">Backend</span>
          <span class="text-[#f1f5f9] font-medium text-right break-words min-w-0">${escapeHtml(info.backendStack)}${overrideTag}</span>
        </div>
        <div class="flex items-baseline justify-between gap-3">
          <span class="text-[#8e99a8] shrink-0">Proxy</span>
          <span class="font-mono-code text-[#cbd5e1] text-right break-all min-w-0" title="${escapeHtml(info.bridgeUrl || 'Not configured')}">${escapeHtml(info.bridgeUrl || 'Not configured')}</span>
        </div>
        <div class="flex items-baseline justify-between gap-3">
          <span class="text-[#8e99a8] shrink-0">Hybrid</span>
          <span class="text-[#94a3b8] text-right break-words min-w-0">${escapeHtml(info.hybridServerDetails)}</span>
        </div>
      </div>
    `;

    this.launchBuildInfoEl
      .querySelector('#btn-open-build-details')
      ?.addEventListener('click', () => {
        this.openDrawer('controls', 'build-backend-info');
      });
  }

  private initRuntime(): void {
    this.runtime = new Doom2DFRuntime(this.canvas, {
      onStatus: (status, detail) => this.updateStatus(status, detail),
      onAssetProgress: (p) => this.updateAssetProgress(p),
      onManifestLoaded: (m) => {
        this.manifest = m;
        if (this.drawerOpen && this.drawerTab === 'wads') this.renderDrawerContent();
      },
      onLog: (stream, line) => {
        this.logs.push({ stream, line });
        if (this.logs.length > 400) this.logs.shift();
        if (this.drawerOpen && this.drawerTab === 'controls') {
          this.appendLogLineToDom(stream, line);
        }
      },
      onUserDataChanged: () => {
        void this.refreshUserFiles();
      },
      onContextRestored: () => {
        void this.launchGame();
      },
      onGamepadChange: (count) => {
        if (count !== this.gamepadCount) {
          this.gamepadCount = count;
          if (this.drawerOpen && this.drawerTab === 'controls') this.renderDrawerContent();
        }
      },
      onShowKeyboard: (show) => {
        if (show) {
          if (!this.touchOverlay?.shouldAutoOpenVirtualKeyboard()) {
            return;
          }
          this.touchKeyboard?.open();
        } else {
          this.touchKeyboard?.close();
        }
      },
      onP2PStateChange: (snap) => {
        this.lobby?.onSnapshot(snap);
        if (this.drawerOpen && this.drawerTab === 'network') {
          this.renderDrawerContent();
        }
      },
      onP2PHostChannelOpen: () => {
        void this.lobby?.onHostChannelOpen();
      },
      onP2PError: (msg) => {
        this.showToast(msg);
      },
      onBridgeStateChange: (snap) => {
        this.lobby?.onBridgeSnapshot(snap);
        if (this.drawerOpen && this.drawerTab === 'network') {
          const activeTag = document.activeElement?.tagName;
          if (activeTag !== 'TEXTAREA' && activeTag !== 'INPUT') {
            this.renderDrawerContent();
          }
        }
      },
      onBridgeError: (msg) => {
        this.showToast(msg);
      },
    });

    this.lobby = new NetworkLobbyController(this.runtime, {
      ensureEngineRunning: async () => {
        if (!this.runtime.isRunning()) {
          this.logs = [];
          await this.runtime.start({ lang: this.langExplicit ? this.lang : undefined });
        }
      },
      showToast: (msg) => this.showToast(msg),
      closeDrawer: () => this.closeDrawer(),
      getUserFiles: () => this.userFiles,
    });

    this.runtime.setPixelScaleMode(this.pixelScale);
    this.runtime.getAudio().setUserVolume(this.volume);
    this.runtime.getAudio().setUserMuted(this.muted);
  }

  private initPwaAndTouch(): void {
    this.pwa = new PwaController({
      installBtn: this.root.querySelector<HTMLButtonElement>('#btn-pwa-install')!,
      offlineBanner: this.root.querySelector<HTMLElement>('#offline-banner')!,
      iosModal: this.root.querySelector<HTMLElement>('#ios-install-modal')!,
      iosModalClose: this.root.querySelector<HTMLButtonElement>('#ios-install-close')!,
      onNotify: (msg) => this.showToast(msg),
      isGameActive: () => this.engineStatus === 'running' || this.engineStatus === 'loading-wasm',
    });

    this.touchKeyboard = new LiveTouchKeyboardController(
      this.mobileInputWrapEl,
      this.mobileInputEl,
      {
        sendKey: (code, down) => {
          this.runtime.getInput().sendSyntheticKey(code, down);
        },
        sendText: (text) => {
          this.runtime.getInput().sendTextString(text);
        },
        onVisibilityChange: (visible) => {
          if (visible) {
            this.runtime.setCaptured(false);
          } else {
            this.runtime.setCaptured(!this.drawerOpen);
            this.canvas.focus();
          }
        },
      }
    );

    this.touchOverlay = new TouchGamepadOverlay(
      this.root.querySelector<HTMLElement>('#touch-overlay')!,
      this.touchMode,
      {
        sendKey: (code, down) => {
          this.runtime.getInput().sendSyntheticKey(code, down);
        },
        toggleTextInput: () => {
          this.touchKeyboard.toggle();
        },
      },
      this.touchSize
    );
  }

  private bindHeaderEvents(): void {
    this.playBtnEl.addEventListener('click', () => {
      void this.launchGame();
    });

    this.root.querySelector('#btn-open-net-cta')?.addEventListener('click', () => {
      this.openDrawer('network');
    });

    this.root.querySelector('#btn-open-wads-cta')?.addEventListener('click', () => {
      this.openDrawer('wads');
    });

    this.canvas.addEventListener('pointerdown', () => {
      this.runtime.getAudio().unlock();
      if (!this.drawerOpen) {
        this.canvas.focus();
      }
    });

    this.muteBtnEl.addEventListener('click', () => {
      this.muted = !this.muted;
      localStorage.setItem('d2df_muted', this.muted ? '1' : '0');
      this.runtime.getAudio().setUserMuted(this.muted);
      this.muteBtnEl.innerHTML = iconSvg(this.muted ? VolumeX : Volume2, 'w-4 h-4');
    });

    const volSlider = this.root.querySelector<HTMLInputElement>('#vol-slider')!;
    volSlider.addEventListener('input', () => {
      this.volume = Number(volSlider.value) / 100;
      localStorage.setItem('d2df_vol', String(this.volume));
      if (this.muted && this.volume > 0) {
        this.muted = false;
        localStorage.setItem('d2df_muted', '0');
        this.muteBtnEl.innerHTML = iconSvg(Volume2, 'w-4 h-4');
        this.runtime.getAudio().setUserMuted(false);
      }
      this.runtime.getAudio().setUserVolume(this.volume);
    });

    this.root.querySelectorAll<HTMLButtonElement>('.scale-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.scale as PixelScale;
        this.pixelScale = mode;
        localStorage.setItem('d2df_scale', mode);
        this.runtime.setPixelScaleMode(mode);
        this.syncToggleButtons();
        this.canvas.focus();
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>('.lang-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextLang = btn.dataset.lang as GameLang;
        if (nextLang === this.lang && this.langExplicit) return;
        this.lang = nextLang;
        this.langExplicit = true;
        localStorage.setItem('d2df_lang', nextLang);
        this.syncToggleButtons();
        if (this.runtime.isRunning()) {
          this.runtime.queueConsoleCommand(`g_language ${nextLang}`);
          this.showToast(`Language: ${nextLang}`);
        } else {
          void updatePersistedConfigLanguage(nextLang, this.runtime.getVfs()).then(() => {
            void this.refreshUserFiles();
          });
        }
        this.canvas.focus();
      });
    });

    this.fsBtnEl.addEventListener('click', () => {
      const stage = this.root.querySelector<HTMLElement>('#viewport-stage')!;
      if (!document.fullscreenElement) {
        void stage.requestFullscreen?.().catch(() => {});
      } else {
        void document.exitFullscreen?.().catch(() => {});
      }
    });

    document.addEventListener('fullscreenchange', () => {
      const isFs = Boolean(document.fullscreenElement);
      this.fsBtnEl.innerHTML = iconSvg(isFs ? Minimize2 : Maximize2, 'w-4 h-4');
    });

    this.root.querySelectorAll<HTMLButtonElement>('.drawer-open-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.drawer as DrawerTab;
        if (this.drawerOpen && this.drawerTab === tab) {
          this.closeDrawer();
        } else {
          this.openDrawer(tab);
        }
      });
    });

    this.root.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.drawerTab = btn.dataset.tab as DrawerTab;
        this.syncDrawerTabs();
        this.renderDrawerContent();
      });
    });

    this.root.querySelector('#btn-close-drawer')?.addEventListener('click', () => {
      this.closeDrawer();
    });

  }

  private syncToggleButtons(): void {
    this.root.querySelectorAll<HTMLButtonElement>('.scale-btn').forEach((btn) => {
      const active = btn.dataset.scale === this.pixelScale;
      btn.className = `scale-btn px-2 h-full cursor-pointer transition-colors ${
        btn.dataset.scale !== 'auto' ? 'border-l border-[#242b35]' : ''
      } ${active ? 'bg-[#e8482b] text-white font-semibold' : 'text-[#8e99a8] hover:text-white'}`;
    });

    this.root.querySelectorAll<HTMLButtonElement>('.lang-btn').forEach((btn) => {
      const active = btn.dataset.lang === this.lang;
      btn.className = `lang-btn px-2 h-full cursor-pointer transition-colors ${
        btn.dataset.lang === 'English' ? 'border-l border-[#242b35]' : ''
      } ${active ? 'bg-[#e8482b] text-white font-semibold' : 'text-[#8e99a8] hover:text-white'}`;
    });
  }

  private syncDrawerTabs(): void {
    this.root.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
      const active = btn.dataset.tab === this.drawerTab;
      btn.className = `tab-btn px-2.5 py-1.5 text-xs font-semibold cursor-pointer border-b-2 transition-colors ${
        active
          ? 'border-[#e8482b] text-white'
          : 'border-transparent text-[#8e99a8] hover:text-[#e2e8f0]'
      }`;
    });
  }

  private openDrawer(tab: DrawerTab, focusSectionId?: string): void {
    this.drawerTab = tab;
    this.drawerOpen = true;
    this.runtime.setCaptured(false);
    this.touchOverlay?.setDrawerOpen(true);
    this.drawerEl.classList.remove('translate-x-full');
    this.syncDrawerTabs();
    void this.refreshUserFiles().then(() => {
      this.renderDrawerContent();
      if (focusSectionId) {
        this.drawerBodyEl
          .querySelector<HTMLElement>(`#${focusSectionId}`)
          ?.scrollIntoView({ block: 'start' });
      }
    });
    this.syncNetRefreshTimer();
  }

  private closeDrawer(): void {
    this.drawerOpen = false;
    this.drawerEl.classList.add('translate-x-full');
    this.runtime.setCaptured(true);
    this.touchOverlay?.setDrawerOpen(false);
    this.renderLaunchBuildInfo();
    this.canvas.focus();
    this.syncNetRefreshTimer();
  }

  private syncNetRefreshTimer(): void {
    clearInterval(this.netRefreshTimer);
    if (this.drawerOpen && this.drawerTab === 'network') {
      this.netRefreshTimer = window.setInterval(() => {
        if (
          this.drawerOpen &&
          this.drawerTab === 'network' &&
          (this.runtime.getP2P().getRole() !== 'idle' || this.runtime.getBridge().getMode() !== 'idle')
        ) {
          this.lobby.onSnapshot(this.runtime.getP2P().getSnapshot());
          this.lobby.onBridgeSnapshot(this.runtime.getBridge().getSnapshot());
          const activeTag = document.activeElement?.tagName;
          if (activeTag !== 'TEXTAREA' && activeTag !== 'INPUT') {
            this.renderDrawerContent();
          }
        }
      }, 1500);
    }
  }

  private showToast(msg: string): void {
    this.toastMsg = msg;
    this.toastEl.textContent = this.toastMsg;
    this.toastEl.classList.remove('hidden');
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add('hidden');
    }, 3200);
  }

  private async refreshUserFiles(): Promise<void> {
    try {
      this.userFiles = await getAllUserFiles();
      this.userFiles.sort((a, b) => a.path.localeCompare(b.path));
      const cfg = this.userFiles.find((f) => f.path.toLowerCase() === '/dfconfig.cfg');
      if (cfg) {
        const cfgLang = extractConfigLanguage(cfg.bytes);
        if (cfgLang) {
          this.lang = cfgLang;
          this.langExplicit = true;
          localStorage.setItem('d2df_lang', cfgLang);
          this.syncToggleButtons();
        }
      }
      if (this.drawerOpen && (this.drawerTab === 'wads' || this.drawerTab === 'saves')) {
        this.renderDrawerContent();
      }
    } catch {
      // IndexedDB unavailable in private sandbox
    }
  }

  private updateAssetProgress(p: AssetLoadProgress): void {
    const pct = p.totalBytes > 0 ? Math.min(100, Math.round((p.loadedBytes / p.totalBytes) * 100)) : 0;
    this.progressWrapEl.classList.remove('hidden');
    this.progressBarEl.style.width = `${pct}%`;
    const tag = p.fromCache ? 'cached' : 'fetching';
    this.progressTextEl.textContent = `${tag}: ${p.currentFile} (${formatBytes(p.loadedBytes)} / ${formatBytes(p.totalBytes)})`;
  }

  private updateStatus(status: EngineStatus, detail?: string): void {
    this.engineStatus = status;
    this.touchOverlay?.setEngineRunning(status === 'running');
    if (status === 'running') {
      this.overlayEl.classList.add('hidden');
      this.runtime.setCaptured(!this.drawerOpen);
      this.canvas.focus();
      return;
    }

    this.touchKeyboard?.close();
    this.runtime.setCaptured(false);
    this.overlayEl.classList.remove('hidden');
    const busy = status === 'loading-assets' || status === 'loading-wasm';
    this.playBtnEl.disabled = busy;

    if (status === 'idle') {
      this.overlayTitleEl.textContent = 'WEB DOOM 2D FOREVER';
      this.overlaySubEl.textContent = this.manifest
        ? `Official DF-Assets ready (${formatBytes(this.manifest.totalBytes)})`
        : 'Free Pascal engine port to WebAssembly + WebGL2 + Web Audio';
      this.progressWrapEl.classList.add('hidden');
      this.playBtnEl.innerHTML = `${iconSvg(Play, 'w-4 h-4')}<span>Play</span>`;
    } else if (status === 'loading-assets') {
      this.overlayTitleEl.textContent = 'LOADING ASSETS';
      this.overlaySubEl.textContent = detail || 'Loading official DF-Assets...';
      this.progressWrapEl.classList.remove('hidden');
      this.playBtnEl.innerHTML = `<span>Preparing...</span>`;
    } else if (status === 'loading-wasm') {
      this.overlayTitleEl.textContent = 'STARTING ENGINE';
      this.overlaySubEl.textContent = detail || 'Initializing Doom2DF.wasm...';
      this.progressWrapEl.classList.remove('hidden');
      this.progressBarEl.style.width = '100%';
      this.progressTextEl.textContent = 'Compiling WebAssembly module...';
      this.playBtnEl.innerHTML = `<span>Starting...</span>`;
    } else if (status === 'stopped') {
      this.overlayTitleEl.textContent = 'SESSION ENDED';
      this.overlaySubEl.textContent = detail || 'Click Play to start a new session.';
      this.progressWrapEl.classList.add('hidden');
      this.playBtnEl.innerHTML = `${iconSvg(RotateCcw, 'w-4 h-4')}<span>Play Again</span>`;
    } else if (status === 'error') {
      this.overlayTitleEl.textContent = 'LAUNCH ERROR';
      this.overlaySubEl.textContent = detail || 'Failed to start engine. Check the console log for details.';
      this.progressWrapEl.classList.add('hidden');
      this.playBtnEl.innerHTML = `${iconSvg(RotateCcw, 'w-4 h-4')}<span>Retry</span>`;
    }

    if (status === 'idle' || status === 'stopped' || status === 'error') {
      this.pwa?.onEngineIdle();
    }
  }

  private async launchGame(): Promise<void> {
    this.logs = [];
    this.closeDrawer();
    await this.pwa.cacheReady;
    await this.runtime.start({ lang: this.langExplicit ? this.lang : undefined });
  }

  private renderDrawerContent(): void {
    this.syncNetRefreshTimer();
    if (this.drawerTab === 'network') {
      this.lobby.onSnapshot(this.runtime.getP2P().getSnapshot());
      this.lobby.onBridgeSnapshot(this.runtime.getBridge().getSnapshot());
      this.lobby.render(this.drawerBodyEl);
    } else if (this.drawerTab === 'wads') {
      this.renderWadsTab();
    } else if (this.drawerTab === 'saves') {
      this.renderSavesTab();
    } else {
      this.renderControlsTab();
    }
  }

  private renderWadsTab(): void {
    const customWads = this.userFiles.filter((f) => f.isCustomWad);
    const downloadedWads = this.userFiles.filter(
      (f) => !f.isCustomWad && isDownloadedResourcePath(f.path)
    );
    const officialFiles = this.manifest?.files ?? [];

    this.drawerBodyEl.innerHTML = `
      <section class="space-y-2.5">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">Add Custom WAD / PK3 / DFZ</h3>
        </div>

        <div class="flex items-center gap-2 text-xs">
          <label for="wad-target-dir" class="text-[#8e99a8] shrink-0">Folder:</label>
          <select id="wad-target-dir" class="flex-1 bg-[#0d0f12] border border-[#242b35] px-2 py-1.5 text-[#f1f5f9] font-mono-code text-xs focus:outline-none focus:border-[#e8482b]">
            <option value="/maps" ${this.wadTargetDir === '/maps' ? 'selected' : ''}>/maps (single maps)</option>
            <option value="/maps/megawads" ${this.wadTargetDir === '/maps/megawads' ? 'selected' : ''}>/maps/megawads (megawads)</option>
            <option value="/data/models" ${this.wadTargetDir === '/data/models' ? 'selected' : ''}>/data/models (player models)</option>
            <option value="/wads" ${this.wadTargetDir === '/wads' ? 'selected' : ''}>/wads (resources / textures)</option>
            <option value="/data" ${this.wadTargetDir === '/data' ? 'selected' : ''}>/data (core archives)</option>
          </select>
        </div>

        <label id="wad-dropzone"
          class="block border border-dashed border-[#344052] hover:border-[#e8482b] bg-[#0d0f12] p-4 text-center cursor-pointer transition-colors">
          <input id="wad-file-input" type="file" multiple accept=".wad,.dfz,.pk3,.zip" class="hidden" />
          <div class="flex flex-col items-center gap-1.5 text-[#cbd5e1]">
            ${iconSvg(Upload, 'w-5 h-5 text-[#e8482b]')}
            <span class="text-xs font-medium">Select or drag & drop .wad / .dfz / .pk3 / .zip</span>
            <span class="text-[11px] text-[#64748b]">Files are stored locally in browser IndexedDB</span>
          </div>
        </label>
      </section>

      <section class="space-y-2">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">Your Files (${customWads.length})</h3>
          ${
            this.runtime.isRunning()
              ? `<button id="btn-restart-wads" type="button" class="text-xs text-[#f5a623] hover:underline flex items-center gap-1 cursor-pointer">
                  ${iconSvg(RotateCcw, 'w-3 h-3')}<span>Restart Game</span>
                 </button>`
              : ''
          }
        </div>
        ${
          customWads.length === 0
            ? `<p class="text-xs text-[#64748b] bg-[#0d0f12] border border-[#1e242d] px-3 py-2.5">No custom WADs uploaded yet.</p>`
            : `<ul class="divide-y divide-[#1e242d] border border-[#242b35] bg-[#0d0f12]">
                ${customWads
                  .map(
                    (f) => `
                  <li class="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <div class="min-w-0">
                      <div class="font-mono-code text-[#f1f5f9] truncate">${escapeHtml(f.path)}</div>
                      <div class="text-[11px] text-[#64748b]">${formatBytes(f.bytes.byteLength)}</div>
                    </div>
                    <button data-del-path="${escapeHtml(f.path)}" type="button" title="Delete"
                      class="del-user-file p-1.5 text-[#8e99a8] hover:text-[#ef4444] cursor-pointer shrink-0">
                      ${iconSvg(Trash2, 'w-3.5 h-3.5')}
                    </button>
                  </li>`
                  )
                  .join('')}
              </ul>`
        }
      </section>

      <section class="space-y-2 pt-2 border-t border-[#242b35]">
        <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">
          Server Downloads (${downloadedWads.length})
        </h3>
        ${
          downloadedWads.length === 0
            ? `<p class="text-xs text-[#64748b] bg-[#0d0f12] border border-[#1e242d] px-3 py-2.5">Maps/WADs downloaded when joining multiplayer servers will be cached here.</p>`
            : `<ul class="divide-y divide-[#1e242d] border border-[#242b35] bg-[#0d0f12]">
                ${downloadedWads
                  .map(
                    (f) => `
                  <li class="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <div class="min-w-0">
                      <div class="font-mono-code text-[#f1f5f9] truncate">${escapeHtml(f.path)}</div>
                      <div class="text-[11px] text-[#64748b]">${formatBytes(f.bytes.byteLength)}</div>
                    </div>
                    <button data-del-path="${escapeHtml(f.path)}" type="button" title="Delete"
                      class="del-user-file p-1.5 text-[#8e99a8] hover:text-[#ef4444] cursor-pointer shrink-0">
                      ${iconSvg(Trash2, 'w-3.5 h-3.5')}
                    </button>
                  </li>`
                  )
                  .join('')}
              </ul>`
        }
      </section>

      <section class="space-y-2 pt-2 border-t border-[#242b35]">
        <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">
          Official DF-Assets (${officialFiles.length})
        </h3>
        <ul class="divide-y divide-[#1e242d] border border-[#242b35] bg-[#0d0f12]">
          ${officialFiles
            .map(
              (f) => `
            <li class="px-3 py-1.5 flex items-center justify-between text-xs">
              <span class="font-mono-code text-[#cbd5e1] truncate">${escapeHtml(f.vfsPath)}</span>
              <span class="text-[11px] text-[#64748b] font-mono-code shrink-0 ml-2">${formatBytes(f.size)}</span>
            </li>`
            )
            .join('')}
        </ul>
      </section>
    `;

    const dirSel = this.drawerBodyEl.querySelector<HTMLSelectElement>('#wad-target-dir');
    dirSel?.addEventListener('change', () => {
      this.wadTargetDir = dirSel.value as WadTargetDir;
    });

    const handleFiles = async (files: FileList | null) => {
      if (!files || files.length === 0) return;
      for (const file of Array.from(files)) {
        await saveCustomWadFile(file, this.wadTargetDir, this.runtime.getVfs());
      }
      await this.refreshUserFiles();
      this.showToast(`Uploaded ${files.length} file(s) -> ${this.wadTargetDir}`);
    };

    const fileInput = this.drawerBodyEl.querySelector<HTMLInputElement>('#wad-file-input');
    fileInput?.addEventListener('change', () => {
      void handleFiles(fileInput.files);
      fileInput.value = '';
    });

    const dropzone = this.drawerBodyEl.querySelector<HTMLElement>('#wad-dropzone');
    dropzone?.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('border-[#e8482b]');
    });
    dropzone?.addEventListener('dragleave', () => {
      dropzone.classList.remove('border-[#e8482b]');
    });
    dropzone?.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('border-[#e8482b]');
      void handleFiles(e.dataTransfer?.files ?? null);
    });

    this.drawerBodyEl.querySelectorAll<HTMLButtonElement>('.del-user-file').forEach((btn) => {
      btn.addEventListener('click', () => {
        const path = btn.dataset.delPath!;
        void removePersistedFile(path, this.runtime.getVfs()).then(() => this.refreshUserFiles());
      });
    });

    this.drawerBodyEl.querySelector('#btn-restart-wads')?.addEventListener('click', () => {
      void this.launchGame();
    });
  }

  private renderSavesTab(): void {
    const saveFiles = this.userFiles.filter((f) => isSaveArchiveFile(f));

    this.drawerBodyEl.innerHTML = `
      <section class="space-y-2.5">
        <p class="text-xs text-[#94a3b8] leading-relaxed">
          Configuration <span class="font-mono-code text-[#e2e8f0]">/dfconfig.cfg</span>, saves
          (<span class="font-mono-code text-[#e2e8f0]">/data/saves/</span>), server downloads, and hash caches are automatically persisted to IndexedDB.
          Delete <span class="font-mono-code text-[#e2e8f0]">/dfconfig.cfg</span> alone to reset game settings, or use Full Reset below.
        </p>

        <div class="flex items-center gap-2">
          <button id="btn-export-saves" type="button"
            class="flex-1 h-9 px-3 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs font-medium text-[#f1f5f9] flex items-center justify-center gap-1.5 cursor-pointer">
            ${iconSvg(Download, 'w-3.5 h-3.5')}<span>Export (.json)</span>
          </button>
          <label class="flex-1 h-9 px-3 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs font-medium text-[#f1f5f9] flex items-center justify-center gap-1.5 cursor-pointer">
            <input id="saves-import-input" type="file" accept=".json,application/json" class="hidden" />
            ${iconSvg(Upload, 'w-3.5 h-3.5')}<span>Import (.json)</span>
          </label>
        </div>
      </section>

      <section class="space-y-2">
        <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">
          Saved Files (${saveFiles.length})
        </h3>
        ${
          saveFiles.length === 0
            ? `<p class="text-xs text-[#64748b] bg-[#0d0f12] border border-[#1e242d] px-3 py-2.5">No saved data yet. Start the game and save your progress.</p>`
            : `<ul class="divide-y divide-[#1e242d] border border-[#242b35] bg-[#0d0f12]">
                ${saveFiles
                  .map(
                    (f) => `
                  <li class="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <div class="min-w-0">
                      <div class="font-mono-code text-[#f1f5f9] truncate">${escapeHtml(f.path)}</div>
                      <div class="text-[11px] text-[#64748b]">${formatBytes(f.bytes.byteLength)}</div>
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                      <button data-dl-path="${escapeHtml(f.path)}" type="button" title="Download file"
                        class="dl-save-file p-1.5 text-[#8e99a8] hover:text-white cursor-pointer">
                        ${iconSvg(Download, 'w-3.5 h-3.5')}
                      </button>
                      <button data-del-save="${escapeHtml(f.path)}" type="button" title="Delete"
                        class="del-save-file p-1.5 text-[#8e99a8] hover:text-[#ef4444] cursor-pointer">
                        ${iconSvg(Trash2, 'w-3.5 h-3.5')}
                      </button>
                    </div>
                  </li>`
                  )
                  .join('')}
              </ul>`
        }
      </section>

      <section class="space-y-2 pt-3 border-t border-[#242b35]">
        <h3 class="text-xs font-semibold uppercase tracking-wider text-[#f87171]">Reset Storage</h3>
        ${
          this.resetConfirmPending
            ? `<div class="border border-[#ef4444]/60 bg-[#0d0f12] p-3 space-y-2.5">
                <p class="text-xs text-[#fecaca] leading-relaxed">
                  Erase <span class="font-mono-code">/dfconfig.cfg</span>, all saves, custom WADs, downloaded server resources, and browser preferences to return to first-launch state?
                </p>
                <div class="flex items-center gap-2">
                  <button id="btn-confirm-reset-all" type="button"
                    class="flex-1 h-8 px-3 bg-[#dc2626] hover:bg-[#ef4444] text-xs font-semibold text-white cursor-pointer">
                    Confirm Reset
                  </button>
                  <button id="btn-cancel-reset-all" type="button"
                    class="h-8 px-3 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs font-medium text-[#e2e8f0] cursor-pointer">
                    Cancel
                  </button>
                </div>
              </div>`
            : `<button id="btn-reset-all-data" type="button"
                class="w-full h-9 px-3 bg-[#1b212a] hover:bg-[#2b171b] border border-[#7f1d1d] text-xs font-semibold text-[#fca5a5] flex items-center justify-center gap-1.5 cursor-pointer transition-colors">
                ${iconSvg(Trash2, 'w-3.5 h-3.5')}<span>Reset All Saved Data (First Launch)</span>
              </button>`
        }
      </section>
    `;

    this.drawerBodyEl.querySelector('#btn-export-saves')?.addEventListener('click', () => {
      void exportSavesJson().then((bundle) => {
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `doom2df-saves-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
        this.showToast(`Exported ${bundle.files.length} file(s)`);
      });
    });

    const importInput = this.drawerBodyEl.querySelector<HTMLInputElement>('#saves-import-input');
    importInput?.addEventListener('change', () => {
      const file = importInput.files?.[0];
      if (!file) return;
      void file.text().then(async (txt) => {
        try {
          const count = await importSavesJson(txt, this.runtime.getVfs());
          await this.refreshUserFiles();
          this.showToast(`Imported ${count} file(s)`);
        } catch (err: unknown) {
          this.showToast(err instanceof Error ? err.message : 'Import failed');
        }
      });
      importInput.value = '';
    });

    this.drawerBodyEl.querySelectorAll<HTMLButtonElement>('.dl-save-file').forEach((btn) => {
      btn.addEventListener('click', () => {
        const path = btn.dataset.dlPath!;
        const rec = this.userFiles.find((f) => f.path === path);
        if (!rec) return;
        const copy = new Uint8Array(rec.bytes.byteLength);
        copy.set(rec.bytes);
        const blob = new Blob([copy], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = path.split('/').pop() || 'file.dat';
        a.click();
        URL.revokeObjectURL(url);
      });
    });

    this.drawerBodyEl.querySelectorAll<HTMLButtonElement>('.del-save-file').forEach((btn) => {
      btn.addEventListener('click', () => {
        const path = btn.dataset.delSave!;
        void removePersistedFile(path, this.runtime.getVfs()).then(() => this.refreshUserFiles());
      });
    });

    this.drawerBodyEl.querySelector('#btn-reset-all-data')?.addEventListener('click', () => {
      this.resetConfirmPending = true;
      this.renderSavesTab();
    });

    this.drawerBodyEl.querySelector('#btn-cancel-reset-all')?.addEventListener('click', () => {
      this.resetConfirmPending = false;
      this.renderSavesTab();
    });

    this.drawerBodyEl.querySelector('#btn-confirm-reset-all')?.addEventListener('click', () => {
      const btn = this.drawerBodyEl.querySelector<HTMLButtonElement>('#btn-confirm-reset-all');
      if (btn) btn.disabled = true;
      void this.performFullReset();
    });
  }

  private async performFullReset(): Promise<void> {
    if (this.runtime.isRunning()) {
      await this.runtime.stop();
    }
    await clearAllSavedData({ includeAssetsCache: false, vfs: this.runtime.getVfs() });
    this.lang = 'English';
    this.langExplicit = false;
    this.pixelScale = 'auto';
    this.touchMode = 'auto';
    this.touchSize = 'md';
    this.volume = 0.85;
    this.muted = false;
    this.resetConfirmPending = false;
    this.runtime.setPixelScaleMode('auto');
    this.touchOverlay.setMode('auto');
    this.touchOverlay.setSize('md');
    this.runtime.getAudio().setUserVolume(0.85);
    this.runtime.getAudio().setUserMuted(false);
    const volSlider = this.root.querySelector<HTMLInputElement>('#vol-slider');
    if (volSlider) volSlider.value = '85';
    this.muteBtnEl.innerHTML = iconSvg(Volume2, 'w-4 h-4');
    this.lobby.resetToDefaults();
    this.renderLaunchBuildInfo();
    this.syncToggleButtons();
    await this.refreshUserFiles();
    this.updateStatus('idle');
    this.renderSavesTab();
    this.showToast('All saved data erased — ready for first launch');
  }

  private renderControlsTab(): void {
    const buildInfo = resolveBuildAndBackendInfo();
    const shaCell = buildInfo.commitUrl
      ? `<a href="${escapeHtml(buildInfo.commitUrl)}" target="_blank" rel="noopener noreferrer"
           title="${escapeHtml(buildInfo.gitSha)}"
           class="inline-flex items-center gap-1 font-mono-code text-white hover:text-[#e8482b] underline decoration-[#475569] underline-offset-2">
           <span>${escapeHtml(buildInfo.shortSha)}</span>
           ${iconSvg(ExternalLink, 'w-3 h-3')}
         </a>`
      : `<span class="font-mono-code text-white" title="${escapeHtml(buildInfo.gitSha)}">${escapeHtml(buildInfo.shortSha)}</span>`;

    this.drawerBodyEl.innerHTML = `
      <section class="space-y-2">
        <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">Default Controls</h3>
        <div class="border border-[#242b35] bg-[#0d0f12] divide-y divide-[#1e242d] text-xs">
          <div class="px-3 py-2 flex justify-between"><span class="text-[#94a3b8]">Move / Aim</span><span class="font-mono-code text-white">Arrows / W A S D</span></div>
          <div class="px-3 py-2 flex justify-between"><span class="text-[#94a3b8]">Jump</span><span class="font-mono-code text-white">Space / W / ↑</span></div>
          <div class="px-3 py-2 flex justify-between"><span class="text-[#94a3b8]">Fire / Action</span><span class="font-mono-code text-white">Ctrl / E / Enter</span></div>
          <div class="px-3 py-2 flex justify-between"><span class="text-[#94a3b8]">Switch Weapon</span><span class="font-mono-code text-white">Q / E / 1–9</span></div>
          <div class="px-3 py-2 flex justify-between"><span class="text-[#94a3b8]">Menu / Pause</span><span class="font-mono-code text-white">Esc</span></div>
          <div class="px-3 py-2 flex justify-between"><span class="text-[#94a3b8]">Engine Console</span><span class="font-mono-code text-white">~ (Tilde)</span></div>
        </div>
      </section>

      <section class="space-y-2">
        <div class="flex items-center justify-between text-xs bg-[#0d0f12] border border-[#242b35] px-3 py-2.5">
          <span class="text-[#94a3b8]">Connected Gamepads (Gamepad API)</span>
          <span class="font-mono-code ${this.gamepadCount > 0 ? 'text-[#22c55e]' : 'text-[#64748b]'}">${this.gamepadCount}</span>
        </div>

        <div class="flex items-center justify-between text-xs bg-[#0d0f12] border border-[#242b35] px-3 py-2">
          <span class="text-[#94a3b8]">On-Screen Touch Gamepad</span>
          <div class="flex items-center border border-[#242b35] bg-[#14181e] font-mono-code text-[11px]">
            ${(['auto', 'on', 'off'] as TouchMode[])
              .map(
                (m) => `
              <button data-touch-mode="${m}" type="button"
                class="touch-mode-btn px-2 py-1 cursor-pointer ${
                  m !== 'auto' ? 'border-l border-[#242b35]' : ''
                } ${this.touchMode === m ? 'bg-[#e8482b] text-white font-semibold' : 'text-[#8e99a8] hover:text-white'}">
                ${m === 'auto' ? 'AUTO' : m === 'on' ? 'ON' : 'OFF'}
              </button>`
              )
              .join('')}
          </div>
        </div>

        <div class="flex items-center justify-between text-xs bg-[#0d0f12] border border-[#242b35] px-3 py-2">
          <span class="text-[#94a3b8]">Touch Controls Size</span>
          <div class="flex items-center border border-[#242b35] bg-[#14181e] font-mono-code text-[11px]">
            ${(['sm', 'md', 'lg'] as TouchSize[])
              .map(
                (s) => `
              <button data-touch-size="${s}" type="button"
                class="touch-size-btn px-2.5 py-1 cursor-pointer ${
                  s !== 'sm' ? 'border-l border-[#242b35]' : ''
                } ${this.touchSize === s ? 'bg-[#e8482b] text-white font-semibold' : 'text-[#8e99a8] hover:text-white'}">
                ${s.toUpperCase()}
              </button>`
              )
              .join('')}
          </div>
        </div>
        ${
          this.runtime.isRunning()
            ? `<button id="btn-restart-ctrl" type="button"
                class="w-full h-9 bg-[#1b212a] hover:bg-[#242c38] border border-[#2a3340] text-xs font-medium text-[#f1f5f9] flex items-center justify-center gap-1.5 cursor-pointer">
                ${iconSvg(RotateCcw, 'w-3.5 h-3.5')}<span>Restart Engine</span>
               </button>`
            : ''
        }
      </section>

      <section id="build-backend-info" class="space-y-2 pt-2 border-t border-[#242b35]">
        <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">Build &amp; Backend Configuration</h3>
        <div class="border border-[#242b35] bg-[#0d0f12] divide-y divide-[#1e242d] text-xs">
          <div class="px-3 py-2 flex items-center justify-between gap-2">
            <span class="text-[#94a3b8] shrink-0">Version</span>
            <span class="font-mono-code text-white">${escapeHtml(buildInfo.version)}</span>
          </div>
          <div class="px-3 py-2 flex items-center justify-between gap-2">
            <span class="text-[#94a3b8] shrink-0">Commit SHA</span>
            ${shaCell}
          </div>
          <div class="px-3 py-2 flex items-center justify-between gap-2">
            <span class="text-[#94a3b8] shrink-0">Build ID</span>
            <span class="font-mono-code text-[#cbd5e1] truncate" title="${escapeHtml(`Built at ${buildInfo.builtAt}`)}">${escapeHtml(buildInfo.buildId)}</span>
          </div>
          <div class="px-3 py-2 space-y-0.5">
            <div class="text-[#94a3b8]">Backend Stack</div>
            <div class="text-white font-medium break-words">${escapeHtml(buildInfo.backendStack)}</div>
          </div>
          <div class="px-3 py-2 space-y-0.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[#94a3b8]">Crossplay Proxy</span>
              <span class="font-mono-code text-[10px] ${buildInfo.isCustomBridge ? 'text-[#fde68a]' : 'text-[#8e99a8]'}">
                ${buildInfo.isCustomBridge ? 'custom override' : buildInfo.bridgeUrl ? 'default' : 'none'}
              </span>
            </div>
            <div class="font-mono-code text-[11px] text-[#e2e8f0] break-all">${escapeHtml(buildInfo.bridgeUrl || 'Not configured')}</div>
          </div>
          <div class="px-3 py-2 space-y-0.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[#94a3b8]">Signaling Server</span>
              <span class="font-mono-code text-[10px] ${buildInfo.isCustomSignaling ? 'text-[#fde68a]' : 'text-[#8e99a8]'}">
                ${buildInfo.isCustomSignaling ? 'custom override' : buildInfo.signalingUrl ? 'default' : 'none'}
              </span>
            </div>
            <div class="font-mono-code text-[11px] text-[#e2e8f0] break-all">${escapeHtml(buildInfo.signalingUrl || 'Not configured')}</div>
          </div>
          <div class="px-3 py-2 space-y-0.5">
            <div class="text-[#94a3b8]">Egress / WARP</div>
            <div class="text-[#cbd5e1] leading-relaxed break-words">${escapeHtml(buildInfo.warpDetails)}</div>
          </div>
          <div class="px-3 py-2 space-y-0.5">
            <div class="text-[#94a3b8]">Hybrid Server</div>
            <div class="text-[#cbd5e1] leading-relaxed break-words">${escapeHtml(buildInfo.hybridServerDetails)}</div>
          </div>
        </div>
      </section>

      <section class="space-y-2 pt-2 border-t border-[#242b35]">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-semibold uppercase tracking-wider text-[#94a3b8]">Engine Log</h3>
          <button id="btn-clear-logs" type="button" class="text-[11px] text-[#8e99a8] hover:text-white cursor-pointer">Clear</button>
        </div>
        <div id="engine-log-box" class="h-64 overflow-y-auto bg-[#08090b] border border-[#242b35] p-2.5 font-mono-code text-[11px] leading-relaxed space-y-0.5">
          ${this.logs
            .map(
              (l) =>
                `<div class="${l.stream === 'stderr' ? 'text-[#f87171]' : 'text-[#cbd5e1]'} break-all">${escapeHtml(l.line)}</div>`
            )
            .join('')}
        </div>
      </section>
    `;

    const logBox = this.drawerBodyEl.querySelector<HTMLElement>('#engine-log-box');
    if (logBox) logBox.scrollTop = logBox.scrollHeight;

    this.drawerBodyEl.querySelectorAll<HTMLButtonElement>('.touch-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.touchMode as TouchMode;
        this.touchMode = mode;
        localStorage.setItem('d2df_touch', mode);
        this.touchOverlay.setMode(mode);
        this.renderControlsTab();
      });
    });

    this.drawerBodyEl.querySelectorAll<HTMLButtonElement>('.touch-size-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const size = btn.dataset.touchSize as TouchSize;
        this.touchSize = size;
        localStorage.setItem('d2df_touch_size', size);
        this.touchOverlay.setSize(size);
        this.renderControlsTab();
      });
    });

    this.drawerBodyEl.querySelector('#btn-restart-ctrl')?.addEventListener('click', () => {
      void this.launchGame();
    });

    this.drawerBodyEl.querySelector('#btn-clear-logs')?.addEventListener('click', () => {
      this.logs = [];
      if (logBox) logBox.innerHTML = '';
    });
  }

  private appendLogLineToDom(stream: 'stdout' | 'stderr', line: string): void {
    const logBox = this.drawerBodyEl.querySelector<HTMLElement>('#engine-log-box');
    if (!logBox) return;
    const div = document.createElement('div');
    div.className = `${stream === 'stderr' ? 'text-[#f87171]' : 'text-[#cbd5e1]'} break-all`;
    div.textContent = line;
    logBox.appendChild(div);
    logBox.scrollTop = logBox.scrollHeight;
  }

  /**
   * Localhost-only automation hook for visual/screenshot equivalence testing (?testHook=1).
   * Inactive in production deployments.
   */
  public attachLocalTestHook(): void {
    // Hook is enabled only in dev builds or when VITE_ENABLE_TEST_HOOK=1 is explicitly set at build time.
    if (!(import.meta.env.DEV || __D2DF_ENABLE_TEST_HOOK__)) return;
    if (import.meta.env.DEV || __D2DF_ENABLE_TEST_HOOK__) {
    const host = window.location.hostname;
    const isLocal = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
    if (!isLocal || !new URLSearchParams(window.location.search).has("testHook")) return;

    (window as unknown as Record<string, unknown>).__d2dfTest = {
      start: async (opts: { lang?: GameLang; width?: number; height?: number; execScript?: string } = {}) => {
        const w = opts.width ?? 800;
        const h = opts.height ?? 600;
        const header = this.root.querySelector<HTMLElement>("header");
        if (header) header.style.display = "none";
        const mainEl = this.canvas.parentElement;
        if (mainEl) {
          mainEl.style.width = `${w}px`;
          mainEl.style.height = `${h}px`;
          mainEl.style.flex = "none";
          mainEl.style.position = "relative";
        }
        this.overlayEl.classList.add("hidden");
        this.pixelScale = "1x";
        this.runtime.setPixelScaleMode("1x");
        this.lang = opts.lang ?? "English";
        this.logs = [];
        await this.runtime.start({ lang: this.lang, execScript: opts.execScript });
      },
      exec: (cmd: string) => {
        this.runtime.queueConsoleCommand(cmd);
      },
      connectBridge: async (opts: { bridgeUrl: string; targetHost: string; targetPort: number; token?: string }) => {
        return await this.runtime.getBridge().connectProxy(opts);
      },
      getLogs: () => this.logs.map((l) => l.line),
      getCanvasSize: () => ({ width: this.canvas.width, height: this.canvas.height }),
      captureCanvasPng: () => this.runtime.captureCanvasPng(),
      stop: async () => {
        await this.runtime.stop();
      },
    };
    }
  }
}

const appRoot = document.querySelector<HTMLElement>('#app');
if (appRoot) {
  const app = new Doom2DFApp(appRoot);
  if (import.meta.env.DEV || __D2DF_ENABLE_TEST_HOOK__) app.attachLocalTestHook();
}
