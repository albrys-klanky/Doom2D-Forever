// Multi-touch virtual gamepad overlay for mobile & tablet browsers.
// Translates touch gestures directly into standard SDL2 scancodes via InputHost.

export type TouchMode = 'auto' | 'on' | 'off';

export interface TouchGamepadCallbacks {
  sendKey: (code: string, down: boolean) => void;
  toggleTextInput: () => void;
}

const DPAD_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'] as const;
type DpadKey = (typeof DPAD_KEYS)[number];

export class TouchGamepadOverlay {
  private container: HTMLElement;
  private cb: TouchGamepadCallbacks;
  private mode: TouchMode;
  private engineRunning = false;
  private drawerOpen = false;
  private coarseQuery: MediaQueryList | null = null;

  private dpadEl!: HTMLElement;
  private dpadPointerId: number | null = null;
  private activeDpadKeys = new Set<DpadKey>();
  private activeButtons = new Map<number, { code: string; el: HTMLElement }>();

  constructor(container: HTMLElement, mode: TouchMode, cb: TouchGamepadCallbacks) {
    this.container = container;
    this.mode = mode;
    this.cb = cb;

    if (typeof window.matchMedia === 'function') {
      this.coarseQuery = window.matchMedia('(pointer: coarse)');
      this.coarseQuery.addEventListener?.('change', () => this.syncVisibility());
    }

    this.render();
    this.bindEvents();
    this.syncVisibility();
  }

  setMode(mode: TouchMode): void {
    this.mode = mode;
    this.syncVisibility();
  }

  getMode(): TouchMode {
    return this.mode;
  }

  setEngineRunning(running: boolean): void {
    this.engineRunning = running;
    this.syncVisibility();
  }

  setDrawerOpen(open: boolean): void {
    this.drawerOpen = open;
    this.syncVisibility();
  }

  isTouchDeviceDetected(): boolean {
    const coarse = this.coarseQuery?.matches ?? false;
    const touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints > 0 : false;
    return coarse || touchPoints;
  }

  shouldBeVisible(): boolean {
    if (!this.engineRunning || this.drawerOpen) return false;
    if (this.mode === 'on') return true;
    if (this.mode === 'off') return false;
    return this.isTouchDeviceDetected();
  }

  releaseAll(): void {
    for (const key of this.activeDpadKeys) {
      this.cb.sendKey(key, false);
    }
    this.activeDpadKeys.clear();
    this.dpadPointerId = null;
    this.updateDpadVisuals();

    for (const entry of this.activeButtons.values()) {
      this.cb.sendKey(entry.code, false);
      entry.el.classList.remove('bg-[#e8482b]/65', 'bg-[#334155]/75', 'border-[#f0563a]');
    }
    this.activeButtons.clear();
  }

  private syncVisibility(): void {
    const visible = this.shouldBeVisible();
    this.container.classList.toggle('hidden', !visible);
    if (!visible) {
      this.releaseAll();
    }
  }

  private render(): void {
    this.container.innerHTML = `
      <!-- Top-right quick utility keys -->
      <div class="pointer-events-auto absolute top-3 right-3 flex items-center gap-1.5 select-none" style="touch-action: none;">
        <button data-touch-key="Escape" type="button"
          class="touch-key-btn h-9 px-2.5 bg-[#0d0f12]/70 border border-[#3b4656]/80 text-[11px] font-mono-code font-semibold text-[#e2e8f0]">
          ESC
        </button>
        <button data-touch-key="Enter" type="button"
          class="touch-key-btn h-9 px-2.5 bg-[#0d0f12]/70 border border-[#3b4656]/80 text-[11px] font-mono-code font-semibold text-[#e2e8f0]">
          ENTER
        </button>
        <button id="touch-btn-kbd" type="button"
          class="h-9 px-2.5 bg-[#0d0f12]/70 border border-[#3b4656]/80 text-[11px] font-mono-code font-semibold text-[#cbd5e1]">
          КЛАВ.
        </button>
      </div>

      <!-- Bottom-left multi-direction D-Pad with thumb sliding -->
      <div id="touch-dpad"
        class="pointer-events-auto absolute bottom-5 left-5 w-36 h-36 select-none grid grid-cols-3 grid-rows-3 gap-1"
        style="touch-action: none;">
        <div></div>
        <div data-dpad-dir="ArrowUp"
          class="dpad-cell bg-[#0d0f12]/65 border border-[#3b4656]/80 flex items-center justify-center text-sm font-bold text-[#e2e8f0]">
          ▲
        </div>
        <div></div>
        <div data-dpad-dir="ArrowLeft"
          class="dpad-cell bg-[#0d0f12]/65 border border-[#3b4656]/80 flex items-center justify-center text-sm font-bold text-[#e2e8f0]">
          ◀
        </div>
        <div class="bg-[#0d0f12]/40 border border-[#242b35]/60"></div>
        <div data-dpad-dir="ArrowRight"
          class="dpad-cell bg-[#0d0f12]/65 border border-[#3b4656]/80 flex items-center justify-center text-sm font-bold text-[#e2e8f0]">
          ▶
        </div>
        <div></div>
        <div data-dpad-dir="ArrowDown"
          class="dpad-cell bg-[#0d0f12]/65 border border-[#3b4656]/80 flex items-center justify-center text-sm font-bold text-[#e2e8f0]">
          ▼
        </div>
        <div></div>
      </div>

      <!-- Bottom-right Doom 2D Forever action cluster -->
      <div class="pointer-events-auto absolute bottom-5 right-5 flex flex-col items-end gap-2 select-none" style="touch-action: none;">
        <div class="flex items-center gap-2">
          <button data-touch-key="KeyQ" type="button"
            class="touch-key-btn w-14 h-11 bg-[#0d0f12]/65 border border-[#3b4656]/80 text-[11px] font-mono-code font-semibold text-[#e2e8f0]">
            ОРУЖ.
          </button>
          <button data-touch-key="KeyE" type="button"
            class="touch-key-btn w-14 h-11 bg-[#0d0f12]/65 border border-[#3b4656]/80 text-[11px] font-mono-code font-semibold text-[#e2e8f0]">
            ИСП.
          </button>
        </div>
        <div class="flex items-center gap-2.5">
          <button data-touch-key="ControlLeft" data-primary="1" type="button"
            class="touch-key-btn w-20 h-16 bg-[#e8482b]/35 border-2 border-[#e8482b]/85 text-xs font-display font-bold tracking-wider uppercase text-white">
            ОГОНЬ
          </button>
          <button data-touch-key="Space" type="button"
            class="touch-key-btn w-20 h-16 bg-[#0d0f12]/70 border-2 border-[#475569]/85 text-xs font-display font-bold tracking-wider uppercase text-white">
            ПРЫЖОК
          </button>
        </div>
      </div>
    `;

    this.dpadEl = this.container.querySelector<HTMLElement>('#touch-dpad')!;
  }

  private bindEvents(): void {
    // D-Pad smooth multi-direction pointer capture
    this.dpadEl.addEventListener('pointerdown', (e) => {
      if (this.dpadPointerId !== null) return;
      e.preventDefault();
      this.dpadPointerId = e.pointerId;
      this.dpadEl.setPointerCapture?.(e.pointerId);
      this.updateDpadFromPoint(e.clientX, e.clientY);
    });

    this.dpadEl.addEventListener('pointermove', (e) => {
      if (this.dpadPointerId !== e.pointerId) return;
      e.preventDefault();
      this.updateDpadFromPoint(e.clientX, e.clientY);
    });

    const endDpad = (e: PointerEvent) => {
      if (this.dpadPointerId !== e.pointerId) return;
      e.preventDefault();
      this.dpadPointerId = null;
      this.setDpadKeys(new Set());
    };
    this.dpadEl.addEventListener('pointerup', endDpad);
    this.dpadEl.addEventListener('pointercancel', endDpad);

    // Action buttons (independent multi-touch pointers)
    this.container.querySelectorAll<HTMLButtonElement>('.touch-key-btn').forEach((btn) => {
      const code = btn.dataset.touchKey!;
      const isPrimary = btn.dataset.primary === '1';

      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        btn.setPointerCapture?.(e.pointerId);
        if (!this.activeButtons.has(e.pointerId)) {
          let alreadyHeld = false;
          for (const active of this.activeButtons.values()) {
            if (active.code === code) {
              alreadyHeld = true;
              break;
            }
          }
          this.activeButtons.set(e.pointerId, { code, el: btn });
          btn.classList.add(isPrimary ? 'bg-[#e8482b]/65' : 'bg-[#334155]/75');
          if (isPrimary) btn.classList.add('border-[#f0563a]');
          if (!alreadyHeld) {
            this.cb.sendKey(code, true);
          }
        }
      });

      const releaseBtn = (e: PointerEvent) => {
        const entry = this.activeButtons.get(e.pointerId);
        if (!entry) return;
        e.preventDefault();
        this.activeButtons.delete(e.pointerId);
        let stillHeld = false;
        let stillOnEl = false;
        for (const active of this.activeButtons.values()) {
          if (active.code === entry.code) stillHeld = true;
          if (active.el === entry.el) stillOnEl = true;
        }
        if (!stillOnEl) {
          entry.el.classList.remove('bg-[#e8482b]/65', 'bg-[#334155]/75', 'border-[#f0563a]');
        }
        if (!stillHeld) {
          this.cb.sendKey(entry.code, false);
        }
      };

      btn.addEventListener('pointerup', releaseBtn);
      btn.addEventListener('pointercancel', releaseBtn);
    });

    // Virtual keyboard toggle
    this.container.querySelector('#touch-btn-kbd')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.cb.toggleTextInput();
    });

    window.addEventListener('blur', () => this.releaseAll());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.releaseAll();
      }
    });
  }

  private updateDpadFromPoint(clientX: number, clientY: number): void {
    const rect = this.dpadEl.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = (clientX - cx) / (rect.width / 2);
    const dy = (clientY - cy) / (rect.height / 2);

    const next = new Set<DpadKey>();
    const deadzone = 0.22;
    if (dx < -deadzone) next.add('ArrowLeft');
    if (dx > deadzone) next.add('ArrowRight');
    if (dy < -deadzone) next.add('ArrowUp');
    if (dy > deadzone) next.add('ArrowDown');

    this.setDpadKeys(next);
  }

  private setDpadKeys(next: Set<DpadKey>): void {
    for (const key of DPAD_KEYS) {
      const wasDown = this.activeDpadKeys.has(key);
      const isDown = next.has(key);
      if (wasDown && !isDown) {
        this.activeDpadKeys.delete(key);
        this.cb.sendKey(key, false);
      } else if (!wasDown && isDown) {
        this.activeDpadKeys.add(key);
        this.cb.sendKey(key, true);
      }
    }
    this.updateDpadVisuals();
  }

  private updateDpadVisuals(): void {
    this.dpadEl.querySelectorAll<HTMLElement>('.dpad-cell').forEach((cell) => {
      const dir = cell.dataset.dpadDir as DpadKey;
      const active = this.activeDpadKeys.has(dir);
      cell.classList.toggle('bg-[#e8482b]/65', active);
      cell.classList.toggle('border-[#f0563a]', active);
    });
  }
}
