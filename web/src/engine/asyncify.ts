// Binaryen Asyncify runtime driver for single-yield Doom2DF main loop,
// nested ProcessLoading loops, and Asyncify-aware ENet socket waits.
// Includes an optional inline Web Worker ticker so a WebRTC browser Host
// keeps running at ~36 FPS even when its browser tab is in the background.

export interface AsyncifyExports {
  memory: WebAssembly.Memory;
  _start: () => void;
  d2df_asyncify_buf_ptr: () => number;
  d2df_asyncify_buf_size: () => number;
  asyncify_start_unwind: (dataAddr: number) => void;
  asyncify_stop_unwind: () => void;
  asyncify_start_rewind: (dataAddr: number) => void;
  asyncify_stop_rewind: () => void;
  asyncify_get_state: () => number;
}

const STATE_NORMAL = 0;
const STATE_UNWINDING = 1;
const STATE_REWINDING = 2;

export class AsyncifyRunner {
  private exports: AsyncifyExports | null = null;
  private dataPtr = 0;
  private dataSize = 0;
  private state = STATE_NORMAL;
  private pendingYieldMs = -1;
  private stopped = false;
  private wakeCancel: (() => void) | null = null;
  private sleepingForPositiveMs = false;

  // Background keep-alive Web Worker for WebRTC browser Host (~36 Hz = 28ms)
  private hostKeepAlive = false;
  private keepAliveWorker: Worker | null = null;
  private keepAliveWorkerUrl: string | null = null;
  private workerTickCallbacks = new Set<() => void>();

  bind(exports: AsyncifyExports): void {
    this.exports = exports;
    this.dataPtr = exports.d2df_asyncify_buf_ptr();
    this.dataSize = exports.d2df_asyncify_buf_size();
    this.state = STATE_NORMAL;
    this.stopped = false;
  }

  /**
   * Enables or disables background-tab 36 Hz ticking via a dedicated Web Worker
   * so hosting a P2P match does not freeze when the host switches browser tabs.
   */
  setHostKeepAlive(enabled: boolean): void {
    if (this.hostKeepAlive === enabled) return;
    this.hostKeepAlive = enabled;

    if (enabled) {
      this.startKeepAliveWorker();
    } else {
      this.stopKeepAliveWorker();
    }
  }

  private startKeepAliveWorker(): void {
    if (this.keepAliveWorker || typeof Worker === 'undefined' || typeof Blob === 'undefined') return;
    try {
      const code = 'const id = setInterval(() => postMessage(0), 28); onmessage = () => clearInterval(id);';
      const blob = new Blob([code], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      const worker = new Worker(url);
      worker.onmessage = () => {
        if (this.workerTickCallbacks.size === 0) return;
        const cbs = Array.from(this.workerTickCallbacks);
        this.workerTickCallbacks.clear();
        for (const cb of cbs) cb();
      };
      this.keepAliveWorker = worker;
      this.keepAliveWorkerUrl = url;
    } catch {
      // Fallback gracefully if Worker creation is blocked by CSP
    }
  }

  private stopKeepAliveWorker(): void {
    if (this.keepAliveWorker) {
      try {
        this.keepAliveWorker.postMessage('stop');
        this.keepAliveWorker.terminate();
      } catch {
        // ignore
      }
      this.keepAliveWorker = null;
    }
    if (this.keepAliveWorkerUrl) {
      URL.revokeObjectURL(this.keepAliveWorkerUrl);
      this.keepAliveWorkerUrl = null;
    }
    this.workerTickCallbacks.clear();
  }

  /**
   * Called when an inbound UDP packet arrives on NetRouter so any active
   * enet_socket_wait(..., timeout > 0) resumes immediately with sub-ms latency.
   */
  wakeIfSleeping(): void {
    if (this.sleepingForPositiveMs && this.wakeCancel) {
      this.wakeCancel();
    }
  }

  /**
   * Called from WASM import `d2df_web.sys_yield(ms)`:
   * - ms < 0: end-of-frame vsync repaint yield (requestAnimationFrame / background worker)
   * - ms === 0: short yield (macrotask)
   * - ms > 0: sleep ms milliseconds (interruptible by inbound network packets)
   */
  handleYield(ms: number): void {
    const exp = this.exports;
    if (!exp) return;

    if (this.state === STATE_REWINDING) {
      exp.asyncify_stop_rewind();
      this.state = STATE_NORMAL;
      return;
    }

    if (this.state !== STATE_NORMAL) {
      throw new Error(`Unexpected Asyncify state on sys_yield: ${this.state}`);
    }

    const dv = new DataView(exp.memory.buffer);
    // Asyncify data header: [stack_start, stack_end]
    dv.setUint32(this.dataPtr, this.dataPtr + 8, true);
    dv.setUint32(this.dataPtr + 4, this.dataPtr + this.dataSize, true);

    this.pendingYieldMs = ms;
    this.state = STATE_UNWINDING;
    exp.asyncify_start_unwind(this.dataPtr);
  }

  requestStop(): void {
    this.stopped = true;
    this.stopKeepAliveWorker();
    if (this.wakeCancel) {
      this.wakeCancel();
      this.wakeCancel = null;
    }
  }

  private waitNext(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();

    return new Promise<void>((resolve) => {
      if (ms < 0) {
        // VSync repaint: use background Worker tick when hosting in a hidden tab
        if (this.hostKeepAlive && this.keepAliveWorker && typeof document !== 'undefined' && document.hidden) {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            this.workerTickCallbacks.delete(finish);
            clearTimeout(fallbackId);
            this.wakeCancel = null;
            resolve();
          };
          this.workerTickCallbacks.add(finish);
          const fallbackId = window.setTimeout(finish, 40);
          this.wakeCancel = finish;
          return;
        }

        let done = false;
        let rafId = 0;
        let timerId = 0;
        const finish = () => {
          if (done) return;
          done = true;
          cancelAnimationFrame(rafId);
          clearTimeout(timerId);
          this.wakeCancel = null;
          resolve();
        };
        rafId = requestAnimationFrame(finish);
        timerId = window.setTimeout(finish, this.hostKeepAlive ? 32 : 120);
        this.wakeCancel = finish;
      } else if (ms === 0) {
        this.sleepingForPositiveMs = true;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          this.sleepingForPositiveMs = false;
          clearTimeout(id);
          this.wakeCancel = null;
          resolve();
        };
        const id = window.setTimeout(finish, 0);
        this.wakeCancel = finish;
      } else {
        const clamped = Math.min(ms, 2000);
        this.sleepingForPositiveMs = true;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          this.sleepingForPositiveMs = false;
          clearTimeout(id);
          this.wakeCancel = null;
          resolve();
        };
        const id = window.setTimeout(finish, clamped);
        this.wakeCancel = finish;
      }
    });
  }

  async run(onFrameTick?: () => void): Promise<void> {
    const exp = this.exports;
    if (!exp) throw new Error('AsyncifyRunner not bound');

    try {
      while (!this.stopped) {
        exp._start();

        if (this.state === STATE_UNWINDING) {
          exp.asyncify_stop_unwind();
          const delayMs = this.pendingYieldMs;
          await this.waitNext(delayMs);
          if (this.stopped) break;
          onFrameTick?.();
          this.state = STATE_REWINDING;
          exp.asyncify_start_rewind(this.dataPtr);
        } else {
          break;
        }
      }
    } finally {
      this.stopKeepAliveWorker();
    }
  }
}
