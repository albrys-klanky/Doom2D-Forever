// Binaryen Asyncify runtime driver for single-yield Doom2DF main loop & nested ProcessLoading loops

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

  bind(exports: AsyncifyExports): void {
    this.exports = exports;
    this.dataPtr = exports.d2df_asyncify_buf_ptr();
    this.dataSize = exports.d2df_asyncify_buf_size();
    this.state = STATE_NORMAL;
    this.stopped = false;
  }

  /**
   * Called from WASM import `d2df_web.sys_yield(ms)`:
   * - ms < 0: end-of-frame vsync repaint yield (requestAnimationFrame)
   * - ms === 0: short yield (requestAnimationFrame or macrotask)
   * - ms > 0: sleep ms milliseconds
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
    if (this.wakeCancel) {
      this.wakeCancel();
      this.wakeCancel = null;
    }
  }

  private waitNext(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();

    return new Promise<void>((resolve) => {
      if (ms < 0) {
        // VSync repaint: wait for next animation frame (fallback timer if tab is backgrounded)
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
        // Prevent frozen timers if tab is hidden and user exits/saves
        timerId = window.setTimeout(finish, 120);
        this.wakeCancel = finish;
      } else if (ms === 0) {
        // Yield slice during loading / waiting loop
        const id = window.setTimeout(() => {
          this.wakeCancel = null;
          resolve();
        }, 0);
        this.wakeCancel = () => {
          clearTimeout(id);
          this.wakeCancel = null;
          resolve();
        };
      } else {
        const clamped = Math.min(ms, 2000);
        const id = window.setTimeout(() => {
          this.wakeCancel = null;
          resolve();
        }, clamped);
        this.wakeCancel = () => {
          clearTimeout(id);
          this.wakeCancel = null;
          resolve();
        };
      }
    });
  }

  async run(onFrameTick?: () => void): Promise<void> {
    const exp = this.exports;
    if (!exp) throw new Error('AsyncifyRunner not bound');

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
        // _start() returned normally without unwinding
        break;
      }
    }
  }
}
