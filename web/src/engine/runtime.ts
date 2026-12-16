import {
  hydrateUserFilesIntoVfs,
  loadOfficialAssetsIntoVfs,
  type AssetLoadProgress,
  type AssetManifest,
} from '../assets/dfAssets';
import { deleteUserFile, putUserFile } from '../wasi/idb';
import { WasiExit, WasiVfs } from '../wasi/vfs';
import { AsyncifyRunner, type AsyncifyExports } from './asyncify';
import { InputHost } from './input';
import { WebAudioHost } from './webaudio';
import { WebGL2Host } from './webgl2';

export type EngineStatus = 'idle' | 'loading-assets' | 'loading-wasm' | 'running' | 'stopped' | 'error';

export interface RuntimeCallbacks {
  onStatus?: (status: EngineStatus, detail?: string) => void;
  onAssetProgress?: (progress: AssetLoadProgress) => void;
  onManifestLoaded?: (manifest: AssetManifest) => void;
  onLog?: (stream: 'stdout' | 'stderr', line: string) => void;
  onUserDataChanged?: () => void;
  onGamepadChange?: (count: number) => void;
  onShowKeyboard?: (show: boolean) => void;
}

const utf8Decoder = new TextDecoder('utf-8');

export class Doom2DFRuntime {
  private canvas: HTMLCanvasElement;
  private callbacks: RuntimeCallbacks;

  private vfs: WasiVfs | null = null;
  private glHost: WebGL2Host;
  private audioHost: WebAudioHost;
  private inputHost: InputHost;
  private asyncify: AsyncifyRunner | null = null;
  private compiledModule: WebAssembly.Module | null = null;
  private startPerfTime = 0;
  private running = false;
  private runId = 0;
  private runPromise: Promise<void> | null = null;

  constructor(canvas: HTMLCanvasElement, callbacks: RuntimeCallbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.glHost = new WebGL2Host(canvas);
    this.audioHost = new WebAudioHost();
    this.inputHost = new InputHost(canvas, {
      onUnlockAudio: () => this.audioHost.unlock(),
      onGamepadChange: (count) => this.callbacks.onGamepadChange?.(count),
      onShowKeyboard: (show) => this.callbacks.onShowKeyboard?.(show),
    });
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

  isRunning(): boolean {
    return this.running;
  }

  setCaptured(captured: boolean): void {
    this.inputHost.setCaptured(captured);
  }

  setPixelScaleMode(mode: 'auto' | '1x' | '2x'): void {
    this.inputHost.setPixelScaleMode(mode);
  }

  async preloadAssets(): Promise<AssetManifest> {
    this.callbacks.onStatus?.('loading-assets', 'Подготовка официальных ассетов DF-Assets...');
    const tempVfs = new WasiVfs(['Doom2DF']);
    const manifest = await loadOfficialAssetsIntoVfs(tempVfs, (p) =>
      this.callbacks.onAssetProgress?.(p)
    );
    this.callbacks.onManifestLoaded?.(manifest);
    this.callbacks.onStatus?.('idle');
    return manifest;
  }

  async start(opts: { lang: 'Russian' | 'English' }): Promise<void> {
    const myRunId = ++this.runId;
    if (this.running || this.asyncify || this.runPromise) {
      await this.stopInternal(false);
    }
    if (myRunId !== this.runId) return;

    this.audioHost.unlock();
    this.callbacks.onStatus?.('loading-assets', 'Загрузка ресурсов DF-Assets...');

    const args = [
      'Doom2DF',
      '--rw-dir',
      '/',
      '--ro-dir',
      '/',
      '--con-stdout',
      '--lang',
      opts.lang,
    ];

    const vfs = new WasiVfs(args, ['HOME=/', 'LANG=C'], {
      onLog: (stream, line) => this.callbacks.onLog?.(stream, line),
      onPersistWrite: (path, bytes) => {
        void putUserFile({
          path,
          bytes,
          isCustomWad: false,
          updatedAt: Date.now(),
        }).then(() => this.callbacks.onUserDataChanged?.());
      },
      onPersistDelete: (path) => {
        void deleteUserFile(path).then(() => this.callbacks.onUserDataChanged?.());
      },
    });
    this.vfs = vfs;

    try {
      const manifest = await loadOfficialAssetsIntoVfs(vfs, (p) => {
        if (myRunId === this.runId) this.callbacks.onAssetProgress?.(p);
      });
      if (myRunId !== this.runId) return;
      this.callbacks.onManifestLoaded?.(manifest);
      await hydrateUserFilesIntoVfs(vfs);
      if (myRunId !== this.runId) return;

      this.callbacks.onStatus?.('loading-wasm', 'Загрузка и компиляция Doom2DF.wasm...');
      if (!this.compiledModule) {
        const resp = await fetch('./doom2df.wasm');
        if (!resp.ok) {
          throw new Error(`Не удалось загрузить doom2df.wasm (HTTP ${resp.status})`);
        }
        const bytes = await resp.arrayBuffer();
        this.compiledModule = await WebAssembly.compile(bytes);
      }
      if (myRunId !== this.runId) return;

      const asyncify = new AsyncifyRunner();
      this.asyncify = asyncify;
      this.startPerfTime = performance.now();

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

        sys_init: () => {
          this.inputHost.attach();
        },

        sys_final: () => {
          this.inputHost.detach();
        },

        sys_set_mode: (w: number, h: number, fullscreen: number) => {
          if (w >= 320 && h >= 200) {
            this.canvas.width = w;
            this.canvas.height = h;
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
      asyncify.bind(exports);

      this.running = true;
      this.callbacks.onStatus?.('running');

      // Run Asyncify main loop in tracked promise guarded by myRunId
      const loopPromise = asyncify
        .run(() => {
          this.inputHost.pollGamepads();
        })
        .then(() => {
          if (myRunId !== this.runId) return;
          this.cleanupAfterExit();
          this.callbacks.onStatus?.('stopped', 'Игра завершена.');
        })
        .catch((err: unknown) => {
          if (myRunId !== this.runId) return;
          this.cleanupAfterExit();
          if (err instanceof WasiExit) {
            this.callbacks.onLog?.('stdout', `[WASI] Завершение процесса с кодом ${err.code}`);
            this.callbacks.onStatus?.('stopped', `Игра завершена (код ${err.code}).`);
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
    if (notify) {
      this.callbacks.onStatus?.('stopped');
    }
  }

  private cleanupAfterExit(): void {
    this.running = false;
    this.inputHost.detach();
    this.audioHost.release();
    this.glHost.quit();
  }
}
