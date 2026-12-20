// Multi-touch virtual gamepad overlay for mobile & tablet browsers.
// Translates touch gestures into Doom2DF virtual keys (VK_*) & standard SDL2 scancodes via InputHost.

export type TouchMode = 'auto' | 'on' | 'off';

export interface TouchGamepadCallbacks {
  sendKey: (code: string, down: boolean) => void;
  toggleTextInput: () => void;
}

const DPAD_KEYS = ['VK_LEFT', 'VK_RIGHT', 'VK_UP', 'VK_DOWN'] as const;
type DpadKey = (typeof DPAD_KEYS)[number];

export class TouchGamepadOverlay {
  private container: HTMLElement;
  private cb: TouchGamepadCallbacks;
  private mode: TouchMode;
  private engineRunning = false;
  private drawerOpen = false;
  private touchSeen = false;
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
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('touchstart', () => {
        if (!this.touchSeen) {
          this.touchSeen = true;
          this.syncVisibility();
        }
      }, { once: true, passive: true });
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
    return coarse || touchPoints || this.touchSeen;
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
      <!-- Top-left compact utility keys (kept clear of the right-side player HUD) -->
      <div id="touch-utility-bar" class="pointer-events-auto absolute top-2 left-2 flex items-center gap-1 select-none" style="touch-action: none;">
        <button data-touch-key="Escape" type="button" aria-label="Menu / Escape"
          class="touch-key-btn h-7 px-2 bg-[#0d0f12]/45 border border-[#475569]/60 text-[10px] font-mono-code font-semibold text-[#e2e8f0]">
          ESC
        </button>
        <button data-touch-key="Enter" type="button" aria-label="Confirm / Enter"
          class="touch-key-btn h-7 px-2 bg-[#0d0f12]/45 border border-[#475569]/60 text-[10px] font-mono-code font-semibold text-[#e2e8f0]">
          OK
        </button>
        <button id="touch-btn-kbd" type="button" aria-label="Toggle Keyboard"
          class="h-7 px-2 bg-[#0d0f12]/45 border border-[#475569]/60 text-[10px] font-mono-code font-semibold text-[#cbd5e1]">
          KEYB
        </button>
      </div>

      <!-- Bottom-left compact multi-direction D-Pad with thumb sliding -->
      <div id="touch-dpad"
        class="pointer-events-auto absolute bottom-2.5 left-2.5 w-28 h-28 sm:w-32 sm:h-32 select-none grid grid-cols-3 grid-rows-3 gap-0.5"
        style="touch-action: none;">
        <div></div>
        <div data-dpad-dir="VK_UP"
          class="dpad-cell bg-[#0d0f12]/35 border border-[#475569]/55 flex items-center justify-center text-xs font-bold text-[#e2e8f0]">
          ▲
        </div>
        <div></div>
        <div data-dpad-dir="VK_LEFT"
          class="dpad-cell bg-[#0d0f12]/35 border border-[#475569]/55 flex items-center justify-center text-xs font-bold text-[#e2e8f0]">
          ◀
        </div>
        <div class="bg-[#0d0f12]/20 border border-[#334155]/40"></div>
        <div data-dpad-dir="VK_RIGHT"
          class="dpad-cell bg-[#0d0f12]/35 border border-[#475569]/55 flex items-center justify-center text-xs font-bold text-[#e2e8f0]">
          ▶
        </div>
        <div></div>
        <div data-dpad-dir="VK_DOWN"
          class="dpad-cell bg-[#0d0f12]/35 border border-[#475569]/55 flex items-center justify-center text-xs font-bold text-[#e2e8f0]">
          ▼
        </div>
        <div></div>
      </div>

      <!-- Bottom-right compact Doom 2D Forever action cluster -->
      <div id="touch-action-cluster" class="pointer-events-auto absolute bottom-2.5 right-2.5 flex flex-col items-end gap-1.5 select-none" style="touch-action: none;">
        <div class="flex items-center gap-1.5">
          <button data-touch-key="VK_NEXT" type="button" aria-label="Switch Weapon"
            class="touch-key-btn w-11 h-8 sm:w-13 sm:h-9 bg-[#0d0f12]/35 border border-[#475569]/55 text-[10px] font-mono-code font-semibold text-[#e2e8f0]">
            WEAP
          </button>
          <button data-touch-key="VK_OPEN" type="button" aria-label="Use / Activate"
            class="touch-key-btn w-11 h-8 sm:w-13 sm:h-9 bg-[#0d0f12]/35 border border-[#475569]/55 text-[10px] font-mono-code font-semibold text-[#e2e8f0]">
            USE
          </button>
        </div>
        <div class="flex items-center gap-2">
          <button data-touch-key="VK_FIRE" data-primary="1" type="button" aria-label="Fire"
            class="touch-key-btn w-14 h-12 sm:w-16 sm:h-14 bg-[#e8482b]/28 border-2 border-[#e8482b]/75 text-[11px] font-display font-bold tracking-wider uppercase text-white">
            FIRE
          </button>
          <button data-touch-key="VK_JUMP" type="button" aria-label="Jump"
            class="touch-key-btn w-14 h-12 sm:w-16 sm:h-14 bg-[#0d0f12]/40 border-2 border-[#475569]/65 text-[11px] font-display font-bold tracking-wider uppercase text-white">
            JUMP
          </button>
        </div>
      </div>
    `;

    this.dpadEl = this.container.querySelector<HTMLElement>('#touch-dpad')!;
  }

  private safeCapture(el: Element, pointerId: number): void {
    try {
      el.setPointerCapture?.(pointerId);
    } catch {
      // Ignore synthetic PointerEvents without active native pointer id
    }
  }

  private bindEvents(): void {
    // D-Pad smooth multi-direction pointer capture
    this.dpadEl.addEventListener('pointerdown', (e) => {
      if (this.dpadPointerId !== null) return;
      e.preventDefault();
      this.dpadPointerId = e.pointerId;
      this.safeCapture(this.dpadEl, e.pointerId);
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
    this.dpadEl.addEventListener('lostpointercapture', endDpad);

    // Action buttons (independent multi-touch pointers)
    this.container.querySelectorAll<HTMLButtonElement>('.touch-key-btn').forEach((btn) => {
      const code = btn.dataset.touchKey!;
      const isPrimary = btn.dataset.primary === '1';

      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.safeCapture(btn, e.pointerId);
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
      btn.addEventListener('lostpointercapture', releaseBtn);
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
    if (rect.width <= 0 || rect.height <= 0) return;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = (clientX - cx) / (rect.width / 2);
    const dy = (clientY - cy) / (rect.height / 2);

    const next = new Set<DpadKey>();
    const deadzone = 0.22;
    if (dx < -deadzone) next.add('VK_LEFT');
    if (dx > deadzone) next.add('VK_RIGHT');
    if (dy < -deadzone) next.add('VK_UP');
    if (dy > deadzone) next.add('VK_DOWN');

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
