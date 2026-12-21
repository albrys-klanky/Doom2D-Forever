import {
  hydrateUserFilesIntoVfs,
  loadOfficialAssetsIntoVfs,
  type AssetLoadProgress,
  type AssetManifest,
} from '../assets/dfAssets';
import {
  BridgeClient,
  type BridgeSnapshot,
} from '../net/bridge';
import { AutoProxyPool } from '../net/autoProxy';
import { DEFAULT_GAME_PORT, ipv4ToBe, NetRouter, VIRTUAL_HOST_IP } from '../net/router';
import { P2PNetworkManager, type P2PSnapshot } from '../net/webrtc';
import { deleteUserFile, putUserFile } from '../wasi/idb';
import { buildVersionedAssetUrl } from '../ui/siteUpdater';
import { WasiExit, WasiVfs } from '../wasi/vfs';
import { AsyncifyRunner, type AsyncifyExports } from './asyncify';
import { InputHost } from './input';
import { WebAudioHost } from './webaudio';
import { WebGL2Host } from './webgl2';

export type EngineStatus = 'idle' | 'loading-assets' | 'loading-wasm' | 'running' | 'stopped' | 'error';
export type NetGameMode = 'DM' | 'TDM' | 'CTF' | 'COOP';

export interface HostGameOptions {
  wad: string;
  map: string;
  mode: NetGameMode;
  port?: number;
  localPlayers?: number;
  serverName?: string;
}

export interface RuntimeCallbacks {
  onStatus?: (status: EngineStatus, detail?: string) => void;
  onAssetProgress?: (progress: AssetLoadProgress) => void;
  onManifestLoaded?: (manifest: AssetManifest) => void;
  onLog?: (stream: 'stdout' | 'stderr', line: string) => void;
  onUserDataChanged?: () => void;
  onGamepadChange?: (count: number) => void;
  onShowKeyboard?: (show: boolean) => void;
  onP2PStateChange?: (snapshot: P2PSnapshot) => void;
  onP2PHostChannelOpen?: () => void;
  onP2PError?: (message: string) => void;
  onBridgeStateChange?: (snapshot: BridgeSnapshot) => void;
  onBridgeError?: (message: string) => void;
  onContextRestored?: () => void;
}

const utf8Decoder = new TextDecoder('utf-8');

const CP1251_EXTRA: Record<number, number> = {
  0x0401: 0xa8, // Cyrillic capital IO
  0x0451: 0xb8, // Cyrillic small io
  0x2116: 0xb9, // №
  0x00ab: 0xab, // «
  0x00bb: 0xbb, // »
  0x2013: 0x96, // –
  0x2014: 0x97, // —
  0x2026: 0x85, // …
  0x0404: 0xaa, // Є
  0x0454: 0xba, // є
  0x0406: 0xb2, // І
  0x0456: 0xb3, // і
  0x0407: 0xaf, // Ї
  0x0457: 0xbf, // ї
  0x040e: 0xa1, // Ў
  0x045e: 0xa2, // ў
};

/**
 * Encodes a JS string into Windows-1251 bytes matching Doom2DF's internal console & VFS encoding.
 */
export function encodeCp1251(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      out[i] = code;
    } else if (code >= 0x0410 && code <= 0x044f) {
      // Cyrillic uppercase (0xC0..0xDF) and lowercase (0xE0..0xFF)
      out[i] = code - 0x0410 + 0xc0;
    } else {
      out[i] = CP1251_EXTRA[code] ?? 0x3f; // '?'
    }
  }
  return out;
}

function sanitizeConsoleToken(raw: string): string {
  return raw.replace(/[\r\n;"']/g, '').trim();
}

export function quoteConsoleArg(raw: string): string {
  const clean = sanitizeConsoleToken(raw);
  return `"${clean}"`;
}

export class Doom2DFRuntime {
  private canvas: HTMLCanvasElement;
  private callbacks: RuntimeCallbacks;
  private vfs: WasiVfs | null = null;
  private glHost: WebGL2Host;
  private audioHost: WebAudioHost;
  private inputHost: InputHost;
  private netRouter: NetRouter;
  private p2p: P2PNetworkManager;
  private bridge: BridgeClient;
  private autoProxy: AutoProxyPool;
  private asyncify: AsyncifyRunner | null = null;
  private compiledModule: WebAssembly.Module | null = null;
  private startPerfTime = 0;
  private running = false;
  private runId = 0;
  private runPromise: Promise<void> | null = null;
  private cmdQueue: string[] = [];
  private pendingPersistOps = new Set<Promise<void>>();

  constructor(canvas: HTMLCanvasElement, callbacks: RuntimeCallbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.glHost = new WebGL2Host(canvas, {
      onContextRestored: () => {
        if (!this.running) return;
        // Clearing GPU object mirrors invalidates previously uploaded Pascal textures
        // (fonts, sprites, tiles, sky). Trigger a clean restart when wired so GPU assets
        // are re-uploaded instead of rendering black/empty textures.
        this.callbacks.onLog?.(
          'stderr',
          '[WebGL2] Context restored — restarting engine to re-upload textures.'
        );
        if (this.callbacks.onContextRestored) {
          this.callbacks.onContextRestored();
        } else {
          this.inputHost.requestEngineResize();
        }
      },
    });
    this.audioHost = new WebAudioHost();
    this.netRouter = new NetRouter();
    this.p2p = new P2PNetworkManager(this.netRouter, {
      onStateChange: (snap) => {
        this.syncHostKeepAlive();
        this.callbacks.onP2PStateChange?.(snap);
      },
      onHostChannelOpen: () => {
        this.callbacks.onP2PHostChannelOpen?.();
      },
      onError: (msg) => {
        this.callbacks.onP2PError?.(msg);
      },
    });
    this.bridge = new BridgeClient(this.netRouter, {
      onStateChange: (snap) => {
        this.syncHostKeepAlive();
        this.callbacks.onBridgeStateChange?.(snap);
      },
      onError: (msg) => {
        this.callbacks.onBridgeError?.(msg);
      },
    });
    const storedBridgeUrl =
      typeof localStorage !== 'undefined' ? localStorage.getItem('d2df_bridge_url') : null;
    const defaultBridgeUrl = (storedBridgeUrl || import.meta.env.VITE_DEFAULT_BRIDGE_URL || '').trim();
    this.autoProxy = new AutoProxyPool(this.netRouter, {
      bridgeUrl: defaultBridgeUrl || undefined,
      onError: (msg) => {
        this.callbacks.onLog?.('stderr', `[AutoProxy] ${msg}`);
      },
    });
    this.netRouter.setHostResolver((name) => this.autoProxy.resolveHostname(name));
    this.netRouter.setAutoProxyHandler((dst, port, src, payload) =>
      this.autoProxy.sendOutbound(dst, port, src, payload)
    );
    this.inputHost = new InputHost(canvas, {
      onUnlockAudio: () => this.audioHost.unlock(),
      onGamepadChange: (count) => this.callbacks.onGamepadChange?.(count),
      onShowKeyboard: (show) => this.callbacks.onShowKeyboard?.(show),
    });
  }

  private syncHostKeepAlive(): void {
    const keepAlive = this.p2p.getRole() === 'host' || this.bridge.getMode() === 'tunnel';
    this.asyncify?.setHostKeepAlive(keepAlive);
  }

  getVfs(): WasiVfs | null {
    return this.vfs;
  }

  getInput(): InputHost {
    return this.inputHost;
  }

  getAudio(): WebAudioHost {
    return this.audioHost;
  }

  getNetRouter(): NetRouter {
    return this.netRouter;
  }

  getP2P(): P2PNetworkManager {
    return this.p2p;
  }

  getBridge(): BridgeClient {
    return this.bridge;
  }

  getAutoProxy(): AutoProxyPool {
    return this.autoProxy;
  }

  isRunning(): boolean {
    return this.running;
  }

  setCaptured(captured: boolean): void {
    this.inputHost.setCaptured(captured);
  }

  setPixelScaleMode(mode: 'auto' | '1x' | '2x'): void {
    this.inputHost.setPixelScaleMode(mode);
  }

  captureCanvasPng(): string {
    return this.glHost.captureCanvasPng();
  }

  /**
   * Queues a native Doom2DF console command for execution in sys_HandleEvents() (1 command per tick).
   */
  queueConsoleCommand(cmd: string): void {
    const clean = cmd.replace(/[\r\n]/g, ' ').trim();
    if (!clean || clean.length > 480) return;
    if (this.cmdQueue.length >= 64) {
      this.cmdQueue.shift();
    }
    this.cmdQueue.push(clean);
  }

  startHostGame(opts: HostGameOptions): void {
    const wad = sanitizeConsoleToken(opts.wad) || 'doom2d.pk3';
    const map = sanitizeConsoleToken(opts.map).replace(/\s+/g, '').toUpperCase() || 'MAP01';
    const port =
      Number.isInteger(opts.port) && opts.port! >= 1 && opts.port! <= 65535
        ? opts.port!
        : DEFAULT_GAME_PORT;
    const localPlayers = opts.localPlayers === 0 ? 0 : opts.localPlayers === 2 ? 2 : 1;
    const serverName = sanitizeConsoleToken(opts.serverName || 'Doom2DF Web P2P');

    this.asyncify?.setHostKeepAlive(true);
    this.queueConsoleCommand('disconnect');
    this.queueConsoleCommand('endgame');
    this.queueConsoleCommand('sv_public 0');
    if (serverName) {
      this.queueConsoleCommand(`sv_name ${quoteConsoleArg(serverName)}`);
    }
    this.queueConsoleCommand(`g_gamemode ${opts.mode}`);
    this.queueConsoleCommand(`host 0.0.0.0 ${port} ${quoteConsoleArg(wad)} ${quoteConsoleArg(map)} ${localPlayers}`);
  }

  connectToP2PHost(port = DEFAULT_GAME_PORT, password = ''): void {
    const p = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_GAME_PORT;
    const pw = sanitizeConsoleToken(password);
    this.queueConsoleCommand('disconnect');
    this.queueConsoleCommand('endgame');
    this.queueConsoleCommand(
      pw ? `connect ${VIRTUAL_HOST_IP} ${p} ${quoteConsoleArg(pw)}` : `connect ${VIRTUAL_HOST_IP} ${p}`
    );
  }

  connectToBridgeServer(virtualIp: string, port = DEFAULT_GAME_PORT, password = ''): void {
    if (ipv4ToBe(virtualIp) === null) return;
    const p = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_GAME_PORT;
    const pw = sanitizeConsoleToken(password);
    this.queueConsoleCommand('disconnect');
    this.queueConsoleCommand('endgame');
    this.queueConsoleCommand(pw ? `connect ${virtualIp} ${p} ${pw}` : `connect ${virtualIp} ${p}`);
  }

  leaveNetGame(): void {
    this.asyncify?.setHostKeepAlive(false);
    this.p2p.stop();
    this.bridge.stop();
    if (this.running) {
      this.queueConsoleCommand('disconnect');
      this.queueConsoleCommand('endgame');
    }
  }

  async preloadAssets(): Promise<AssetManifest> {
    this.callbacks.onStatus?.('loading-assets', 'Preparing official DF-Assets...');
    const tempVfs = new WasiVfs(['Doom2DF']);
    const manifest = await loadOfficialAssetsIntoVfs(tempVfs, (p) =>
      this.callbacks.onAssetProgress?.(p)
    );
    this.callbacks.onManifestLoaded?.(manifest);
    this.callbacks.onStatus?.('idle');
    return manifest;
  }

  private trackPersist(op: Promise<void>): void {
    this.pendingPersistOps.add(op);
    void op.finally(() => {
      this.pendingPersistOps.delete(op);
    });
  }

  async flushPersistence(): Promise<void> {
    if (this.pendingPersistOps.size === 0) return;
    await Promise.allSettled(Array.from(this.pendingPersistOps));
  }

  async start(opts: { lang?: 'Russian' | 'English'; execScript?: string } = {}): Promise<void> {
    const myRunId = ++this.runId;
    if (this.running || this.asyncify || this.runPromise) {
      await this.stopInternal(false);
    }
    if (myRunId !== this.runId) return;

    this.audioHost.unlock();
    this.callbacks.onStatus?.('loading-assets', 'Loading DF-Assets resources...');

    const args = [
      'Doom2DF',
      '--rw-dir',
      '/',
      '--ro-dir',
      '/',
      '--con-stdout',
      ...(opts.lang ? ['--lang', opts.lang] : []),
      ...(opts.execScript ? ["-exec", "/scene.cfg"] : []),
    ];

    const vfs = new WasiVfs(args, ['HOME=/', 'LANG=C'], {
      onLog: (stream, line) => this.callbacks.onLog?.(stream, line),
      onPersistWrite: (path, bytes) => {
        this.trackPersist(
          putUserFile({
            path,
            bytes,
            isCustomWad: false,
            updatedAt: Date.now(),
          }).then(() => this.callbacks.onUserDataChanged?.())
        );
      },
      onPersistDelete: (path) => {
        this.trackPersist(
          deleteUserFile(path).then(() => this.callbacks.onUserDataChanged?.())
        );
      },
    });
    if (opts.execScript) {
      vfs.writeFile("/scene.cfg", encodeCp1251(opts.execScript));
    }
    this.vfs = vfs;

    try {
      const manifest = await loadOfficialAssetsIntoVfs(vfs, (p) => {
        if (myRunId === this.runId) this.callbacks.onAssetProgress?.(p);
      });
      if (myRunId !== this.runId) return;
      this.callbacks.onManifestLoaded?.(manifest);
      await hydrateUserFilesIntoVfs(vfs);
      if (myRunId !== this.runId) return;

      this.callbacks.onStatus?.('loading-wasm', 'Loading and compiling Doom2DF.wasm...');
      if (!this.compiledModule) {
        const resp = await fetch(buildVersionedAssetUrl('./doom2df.wasm'), { cache: 'no-cache' });
        if (!resp.ok) {
          throw new Error(`Failed to fetch doom2df.wasm (HTTP ${resp.status})`);
        }
        const bytes = await resp.arrayBuffer();
        this.compiledModule = await WebAssembly.compile(bytes);
      }
      if (myRunId !== this.runId) return;

      const asyncify = new AsyncifyRunner();
      this.asyncify = asyncify;
      this.startPerfTime = performance.now();
      this.cmdQueue.length = 0;

      // Wake Asyncify sleep loop immediately when an incoming network packet arrives
      this.netRouter.clearSockets();
      this.netRouter.setOnIncomingWake(() => {
        asyncify.wakeIfSleeping();
      });

      let wasmMemory: WebAssembly.Memory | null = null;
      const readCString = (ptr: number): string => {
        if (!wasmMemory || ptr === 0) return '';
        const mem = new Uint8Array(wasmMemory.buffer);
        let end = ptr;
        while (end < mem.length && mem[end] !== 0) end++;
        return utf8Decoder.decode(mem.subarray(ptr, end));
      };

      const d2dfWebImports: Record<string, WebAssembly.ImportValue> = {
        ...this.glHost.createImports(),
        ...this.audioHost.createImports(),
        ...this.netRouter.createImports(),

        sys_init: () => {
          this.inputHost.attach();
        },

        sys_final: () => {
          this.inputHost.detach();
        },

        sys_set_mode: (w: number, h: number, fullscreen: number) => {
          if (w >= 320 && h >= 200) {
            if (this.canvas.width !== w) this.canvas.width = w;
            if (this.canvas.height !== h) this.canvas.height = h;
            this.inputHost.markEngineSize(w, h);
          }
          if (fullscreen !== 0 && !document.fullscreenElement) {
            void this.canvas.parentElement?.requestFullscreen?.().catch(() => {});
          } else if (fullscreen === 0 && document.fullscreenElement) {
            void document.exitFullscreen?.().catch(() => {});
          }
        },

        sys_get_canvas_size: (wPtr: number, hPtr: number) => {
          if (!wasmMemory) return;
          this.inputHost.syncCanvasResolution(false);
          const { width, height } = this.inputHost.getCanvasSize();
          this.inputHost.markEngineSize(width, height);
          const dv = new DataView(wasmMemory.buffer);
          if (wPtr) dv.setInt32(wPtr, width, true);
          if (hPtr) dv.setInt32(hPtr, height, true);
        },

        sys_get_ticks: (): number => {
          return performance.now() - this.startPerfTime;
        },

        sys_poll_event: (evTypePtr: number, aPtr: number, bPtr: number, cPtr: number): number => {
          if (!wasmMemory) return 0;
          return this.inputHost.pollNextEvent(wasmMemory, evTypePtr, aPtr, bPtr, cPtr);
        },

        sys_poll_cmd: (bufPtr: number, maxLen: number): number => {
          if (!wasmMemory || bufPtr === 0 || maxLen <= 1 || this.cmdQueue.length === 0) {
            return 0;
          }
          const next = this.cmdQueue.shift()!;
          const encoded = encodeCp1251(next);
          const copyLen = Math.min(encoded.byteLength, maxLen - 1);
          const mem = new Uint8Array(wasmMemory.buffer);
          mem.set(encoded.subarray(0, copyLen), bufPtr);
          mem[bufPtr + copyLen] = 0;
          return copyLen;
        },

        sys_yield: (ms: number) => {
          asyncify.handleYield(ms);
        },

        sys_set_title: (titlePtr: number) => {
          const title = readCString(titlePtr);
          if (title) document.title = title;
        },

        sys_set_vsync: (_yes: number) => {
          // VSync is governed natively by requestAnimationFrame in browser
        },

        sys_show_keyboard: (show: number) => {
          this.inputHost.showKeyboard(show !== 0);
        },
      };

      const instance = await WebAssembly.instantiate(this.compiledModule, {
        wasi_snapshot_preview1: vfs.createImports(),
        d2df_web: d2dfWebImports,
      });
      if (myRunId !== this.runId) return;

      const exports = instance.exports as unknown as AsyncifyExports;
      wasmMemory = exports.memory;
      vfs.setMemory(wasmMemory);
      this.glHost.setMemory(wasmMemory);
      this.audioHost.setMemory(wasmMemory);
      this.netRouter.setMemory(wasmMemory);
      asyncify.bind(exports);
      asyncify.setHostKeepAlive(this.p2p.getRole() === 'host');

      this.running = true;
      this.callbacks.onStatus?.('running');

      const loopPromise = asyncify
        .run(() => {
          this.inputHost.pollGamepads();
        })
        .then(async () => {
          if (myRunId !== this.runId) return;
          this.cleanupAfterExit();
          await this.flushPersistence();
          if (myRunId !== this.runId) return;
          this.callbacks.onStatus?.('stopped', 'Game exited.');
        })
        .catch(async (err: unknown) => {
          if (myRunId !== this.runId) return;
          this.cleanupAfterExit();
          await this.flushPersistence();
          if (myRunId !== this.runId) return;
          if (err instanceof WasiExit) {
            this.callbacks.onLog?.('stdout', `[WASI] Process exited with code ${err.code}`);
            this.callbacks.onStatus?.('stopped', `Game exited (code ${err.code}).`);
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            this.callbacks.onLog?.('stderr', `[Runtime Error] ${msg}`);
            this.callbacks.onStatus?.('error', msg);
          }
        })
        .finally(() => {
          if (this.runPromise === loopPromise) {
            this.runPromise = null;
          }
        });
      this.runPromise = loopPromise;
    } catch (err: unknown) {
      if (myRunId !== this.runId) return;
      this.cleanupAfterExit();
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onLog?.('stderr', `[Startup Error] ${msg}`);
      this.callbacks.onStatus?.('error', msg);
    }
  }

  async stop(): Promise<void> {
    this.runId++;
    await this.stopInternal(true);
  }

  private async stopInternal(notify: boolean): Promise<void> {
    const activeRunner = this.asyncify;
    const pendingRun = this.runPromise;
    this.asyncify = null;
    if (activeRunner) {
      activeRunner.requestStop();
    }
    if (pendingRun) {
      try {
        await pendingRun;
      } catch {
        // Already handled by loopPromise
      }
    }
    this.cleanupAfterExit();
    await this.flushPersistence();
    if (notify) {
      this.callbacks.onStatus?.('stopped');
    }
  }

  private cleanupAfterExit(): void {
    this.running = false;
    this.cmdQueue.length = 0;
    this.autoProxy.closeAllSessions();
    this.netRouter.setOnIncomingWake(null);
    this.netRouter.clearSockets();
    this.inputHost.detach();
    this.audioHost.release();
    this.glHost.quit();
  }
}
