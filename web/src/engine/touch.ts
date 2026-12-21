// Multi-touch virtual gamepad overlay & live touch keyboard controller for mobile, tablet, and touchscreen laptops.
// Translates touch gestures into Doom2DF virtual keys (VK_*) & standard SDL2 scancodes via InputHost.

export type TouchMode = 'auto' | 'on' | 'off';
export type TouchSize = 'sm' | 'md' | 'lg';

export const TOUCH_SIZE_SCALE: Record<TouchSize, number> = {
  sm: 0.85,
  md: 1,
  lg: 1.25,
};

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
  private size: TouchSize;
  private engineRunning = false;
  private drawerOpen = false;
  private touchSeen = false;
  private lastInputWasTouch = false;
  private coarseQuery: MediaQueryList | null = null;

  private utilityBarEl!: HTMLElement;
  private dpadEl!: HTMLElement;
  private actionClusterEl!: HTMLElement;
  private dpadPointerId: number | null = null;
  private activeDpadKeys = new Set<DpadKey>();
  private activeButtons = new Map<number, { code: string; el: HTMLElement }>();

  constructor(
    container: HTMLElement,
    mode: TouchMode,
    cb: TouchGamepadCallbacks,
    size: TouchSize = 'md'
  ) {
    this.container = container;
    this.mode = mode;
    this.size = size;
    this.cb = cb;

    if (typeof window.matchMedia === 'function') {
      this.coarseQuery = window.matchMedia('(pointer: coarse)');
      this.lastInputWasTouch = this.coarseQuery.matches;
      this.coarseQuery.addEventListener?.('change', () => {
        if (this.coarseQuery?.matches) {
          this.lastInputWasTouch = true;
        }
        this.syncVisibility();
      });
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('touchstart', () => {
        this.lastInputWasTouch = true;
        if (!this.touchSeen) {
          this.touchSeen = true;
          this.syncVisibility();
        }
      }, { passive: true });

      window.addEventListener('pointerdown', (e: Event) => {
        const pe = e as PointerEvent;
        if (pe.pointerType === 'touch') {
          this.lastInputWasTouch = true;
          if (!this.touchSeen) {
            this.touchSeen = true;
            this.syncVisibility();
          }
        } else if (pe.pointerType === 'mouse') {
          const target = pe.target as Node | null;
          if (!target || !this.container.contains?.(target)) {
            this.lastInputWasTouch = false;
          }
        }
      }, { passive: true });

      window.addEventListener('keydown', (e: Event) => {
        const ke = e as KeyboardEvent;
        const target = ke.target as HTMLElement | null;
        if (target?.id === 'mobile-text-input') return;
        this.lastInputWasTouch = false;
      }, { passive: true });
    }

    this.render();
    this.applySize();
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

  setSize(size: TouchSize): void {
    this.size = size;
    this.applySize();
  }

  getSize(): TouchSize {
    return this.size;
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
    if (this.coarseQuery) {
      // On phones/tablets (pointer: coarse) show immediately.
      // On hybrid touchscreen laptops (pointer: fine + maxTouchPoints > 0), wait until an actual touch occurs.
      return this.coarseQuery.matches || this.touchSeen;
    }
    const touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints > 0 : false;
    return touchPoints || this.touchSeen;
  }

  shouldBeVisible(): boolean {
    if (!this.engineRunning || this.drawerOpen) return false;
    if (this.mode === 'on') return true;
    if (this.mode === 'off') return false;
    return this.isTouchDeviceDetected();
  }

  /**
   * Returns true only when the on-screen touch keyboard should auto-open in response to
   * engine sys_show_keyboard(1). Prevents stealing physical keyboard focus on touchscreen laptops
   * when opening the console (~), chat, or menu text fields with a hardware keyboard.
   */
  shouldAutoOpenVirtualKeyboard(): boolean {
    if (!this.shouldBeVisible()) return false;
    return this.lastInputWasTouch;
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

  private applySize(): void {
    const scale = TOUCH_SIZE_SCALE[this.size] ?? 1;
    const transform = scale === 1 ? '' : `scale(${scale})`;
    if (this.utilityBarEl) this.utilityBarEl.style.transform = transform;
    if (this.dpadEl) this.dpadEl.style.transform = transform;
    if (this.actionClusterEl) this.actionClusterEl.style.transform = transform;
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
      <!-- Top-left utility keys (kept clear of the right-side player HUD) -->
      <div id="touch-utility-bar"
        class="pointer-events-auto origin-top-left absolute top-2.5 left-2.5 sm:top-3.5 sm:left-3.5 lg:top-4 lg:left-4 flex items-center gap-1.5 sm:gap-2 select-none"
        style="touch-action: none; -webkit-user-select: none; -webkit-touch-callout: none;">
        <button data-touch-key="Escape" type="button" aria-label="Menu / Escape"
          class="touch-key-btn h-9 min-w-[40px] px-2.5 sm:h-10 sm:min-w-[48px] sm:px-3.5 lg:h-11 lg:px-4 rounded-sm bg-[#0d0f12]/50 border border-[#475569]/65 text-xs sm:text-sm font-mono-code font-semibold text-[#e2e8f0]">
          ESC
        </button>
        <button data-touch-key="Enter" type="button" aria-label="Enter / Confirm"
          class="touch-key-btn h-9 min-w-[48px] px-2.5 sm:h-10 sm:min-w-[60px] sm:px-3.5 lg:h-11 lg:px-4 rounded-sm bg-[#0d0f12]/50 border border-[#475569]/65 text-xs sm:text-sm font-mono-code font-semibold text-[#e2e8f0]">
          ENTER
        </button>
        <button data-touch-key="Backquote" type="button" aria-label="Toggle Console"
          class="touch-key-btn h-9 min-w-[38px] px-2.5 sm:h-10 sm:min-w-[44px] sm:px-3.5 lg:h-11 lg:px-4 rounded-sm bg-[#0d0f12]/50 border border-[#475569]/65 text-xs sm:text-sm font-mono-code font-semibold text-[#e2e8f0]">
          ~
        </button>
        <button id="touch-btn-kbd" type="button" aria-label="Toggle Keyboard"
          class="h-9 min-w-[46px] px-2.5 sm:h-10 sm:min-w-[56px] sm:px-3.5 lg:h-11 lg:px-4 rounded-sm bg-[#0d0f12]/50 border border-[#475569]/65 text-xs sm:text-sm font-mono-code font-semibold text-[#cbd5e1]">
          KEYB
        </button>
      </div>

      <!-- Bottom-left responsive multi-direction D-Pad with thumb sliding -->
      <div id="touch-dpad"
        class="pointer-events-auto origin-bottom-left absolute bottom-3.5 left-3.5 sm:bottom-5 sm:left-5 lg:bottom-7 lg:left-7 w-36 h-36 sm:w-44 sm:h-44 md:w-48 md:h-48 lg:w-56 lg:h-56 select-none grid grid-cols-3 grid-rows-3 gap-1 sm:gap-1.5"
        style="touch-action: none; -webkit-user-select: none; -webkit-touch-callout: none;">
        <div></div>
        <div data-dpad-dir="VK_UP"
          class="dpad-cell rounded-sm bg-[#0d0f12]/40 border border-[#475569]/60 flex items-center justify-center text-sm sm:text-base lg:text-lg font-bold text-[#e2e8f0]">
          ▲
        </div>
        <div></div>
        <div data-dpad-dir="VK_LEFT"
          class="dpad-cell rounded-sm bg-[#0d0f12]/40 border border-[#475569]/60 flex items-center justify-center text-sm sm:text-base lg:text-lg font-bold text-[#e2e8f0]">
          ◀
        </div>
        <div class="rounded-sm bg-[#0d0f12]/22 border border-[#334155]/45"></div>
        <div data-dpad-dir="VK_RIGHT"
          class="dpad-cell rounded-sm bg-[#0d0f12]/40 border border-[#475569]/60 flex items-center justify-center text-sm sm:text-base lg:text-lg font-bold text-[#e2e8f0]">
          ▶
        </div>
        <div></div>
        <div data-dpad-dir="VK_DOWN"
          class="dpad-cell rounded-sm bg-[#0d0f12]/40 border border-[#475569]/60 flex items-center justify-center text-sm sm:text-base lg:text-lg font-bold text-[#e2e8f0]">
          ▼
        </div>
        <div></div>
      </div>

      <!-- Bottom-right responsive Doom 2D Forever action cluster -->
      <div id="touch-action-cluster"
        class="pointer-events-auto origin-bottom-right absolute bottom-3.5 right-3.5 sm:bottom-5 sm:right-5 lg:bottom-7 lg:right-7 flex flex-col items-end gap-2 sm:gap-2.5 lg:gap-3 select-none"
        style="touch-action: none; -webkit-user-select: none; -webkit-touch-callout: none;">
        <div class="flex items-center gap-2 sm:gap-2.5">
          <button data-touch-key="VK_NEXT" type="button" aria-label="Switch Weapon"
            class="touch-key-btn w-16 h-11 sm:w-20 sm:h-12 lg:w-24 lg:h-14 rounded-sm bg-[#0d0f12]/40 border border-[#475569]/60 text-[11px] sm:text-xs lg:text-sm font-mono-code font-semibold text-[#e2e8f0]">
            WEAP
          </button>
          <button data-touch-key="VK_OPEN" type="button" aria-label="Use / Activate"
            class="touch-key-btn w-16 h-11 sm:w-20 sm:h-12 lg:w-24 lg:h-14 rounded-sm bg-[#0d0f12]/40 border border-[#475569]/60 text-[11px] sm:text-xs lg:text-sm font-mono-code font-semibold text-[#e2e8f0]">
            USE
          </button>
        </div>
        <div class="flex items-center gap-2.5 sm:gap-3">
          <button data-touch-key="VK_FIRE" data-primary="1" type="button" aria-label="Fire"
            class="touch-key-btn w-[74px] h-[62px] sm:w-[88px] sm:h-[72px] md:w-24 md:h-20 lg:w-28 lg:h-24 rounded-sm bg-[#e8482b]/30 border-2 border-[#e8482b]/80 text-xs sm:text-sm lg:text-base font-display font-bold tracking-wider uppercase text-white">
            FIRE
          </button>
          <button data-touch-key="VK_JUMP" type="button" aria-label="Jump"
            class="touch-key-btn w-[74px] h-[62px] sm:w-[88px] sm:h-[72px] md:w-24 md:h-20 lg:w-28 lg:h-24 rounded-sm bg-[#0d0f12]/45 border-2 border-[#475569]/70 text-xs sm:text-sm lg:text-base font-display font-bold tracking-wider uppercase text-white">
            JUMP
          </button>
        </div>
      </div>
    `;

    this.utilityBarEl = this.container.querySelector<HTMLElement>('#touch-utility-bar')!;
    this.dpadEl = this.container.querySelector<HTMLElement>('#touch-dpad')!;
    this.actionClusterEl = this.container.querySelector<HTMLElement>('#touch-action-cluster')!;
  }

  private safeCapture(el: Element, pointerId: number): void {
    try {
      el.setPointerCapture?.(pointerId);
    } catch {
      // Ignore synthetic PointerEvents without active native pointer id
    }
  }

  private bindEvents(): void {
    // Prevent Windows touchscreen / mobile long-press context menus from interrupting held controls
    this.container.addEventListener('contextmenu', (e) => {
      e.preventDefault();
    });

    // D-Pad smooth multi-direction pointer capture
    this.dpadEl.addEventListener('pointerdown', (e) => {
      if (this.dpadPointerId !== null) return;
      e.preventDefault();
      this.lastInputWasTouch = true;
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

    // Action & utility buttons (independent multi-touch pointers)
    this.container.querySelectorAll<HTMLButtonElement>('.touch-key-btn').forEach((btn) => {
      const code = btn.dataset.touchKey!;
      const isPrimary = btn.dataset.primary === '1';

      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.lastInputWasTouch = true;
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
      this.lastInputWasTouch = true;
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

export interface LiveTouchKeyboardCallbacks {
  sendKey: (code: string, down: boolean) => void;
  sendText: (text: string) => void;
  onVisibilityChange?: (visible: boolean) => void;
}

const INPUT_SENTINEL = '\u200B';

const DIRECT_FORWARD_KEYS: Record<string, string> = {
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Backquote: 'Backquote',
};

/**
 * Direct real-time touch keyboard & console helper bar controller.
 * Streams every character and Backspace directly into the engine without a buffered text box or OK button,
 * and exposes console helper keys (Tab autocomplete, history arrows, Backspace, Enter, Tilde) that keep the OSK open.
 */
export class LiveTouchKeyboardController {
  private wrapEl: HTMLElement;
  private inputEl: HTMLInputElement;
  private cb: LiveTouchKeyboardCallbacks;
  private composing = false;
  private visible = false;

  constructor(
    wrapEl: HTMLElement,
    inputEl: HTMLInputElement,
    cb: LiveTouchKeyboardCallbacks
  ) {
    this.wrapEl = wrapEl;
    this.inputEl = inputEl;
    this.cb = cb;
    this.bindEvents();
  }

  isVisible(): boolean {
    return this.visible;
  }

  open(): void {
    this.visible = true;
    this.wrapEl.classList.remove('hidden');
    this.resetSentinel();
    this.cb.onVisibilityChange?.(true);
    this.inputEl.focus?.();
  }

  close(): void {
    if (!this.visible && this.wrapEl.classList.contains('hidden')) return;
    this.visible = false;
    this.composing = false;
    this.wrapEl.classList.add('hidden');
    this.inputEl.value = '';
    this.inputEl.blur?.();
    this.cb.onVisibilityChange?.(false);
  }

  toggle(): void {
    if (this.visible) {
      this.close();
    } else {
      this.open();
    }
  }

  private tapKey(code: string): void {
    this.cb.sendKey(code, true);
    this.cb.sendKey(code, false);
  }

  private resetSentinel(): void {
    this.inputEl.value = INPUT_SENTINEL;
    try {
      this.inputEl.setSelectionRange?.(INPUT_SENTINEL.length, INPUT_SENTINEL.length);
    } catch {
      // Ignore if input element mock or type doesn't support selection range
    }
  }

  private flushInputValue(inputType?: string): void {
    const raw = this.inputEl.value;
    if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') {
      this.tapKey('Enter');
      this.resetSentinel();
      return;
    }

    if (inputType === 'deleteContentBackward' || raw.length === 0) {
      this.tapKey('Backspace');
      this.resetSentinel();
      return;
    }

    const added = raw.split(INPUT_SENTINEL).join('');
    if (added.length > 0) {
      this.cb.sendText(added);
    }
    this.resetSentinel();
  }

  private bindEvents(): void {
    this.inputEl.addEventListener('compositionstart', () => {
      this.composing = true;
    });

    this.inputEl.addEventListener('compositionend', () => {
      this.composing = false;
      this.flushInputValue();
    });

    this.inputEl.addEventListener('input', (e: Event) => {
      if (this.composing) return;
      const ie = e as InputEvent;
      this.flushInputValue(ie.inputType);
    });

    this.inputEl.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.code === 'Escape') {
        e.preventDefault();
        this.close();
        return;
      }

      if (this.composing || e.isComposing) {
        return;
      }

      const mapped = DIRECT_FORWARD_KEYS[e.code] ?? DIRECT_FORWARD_KEYS[e.key];
      if (mapped) {
        e.preventDefault();
        this.tapKey(mapped);
        this.resetSentinel();
      }
    });

    // Quick console / editing helper buttons keep focus on the hidden input so the mobile OSK stays open
    this.wrapEl.querySelectorAll<HTMLButtonElement>('[data-kbd-key]').forEach((btn) => {
      const code = btn.dataset.kbdKey!;
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.tapKey(code);
        this.inputEl.focus?.();
      });
    });

    this.wrapEl.querySelector<HTMLButtonElement>('#mobile-text-close')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.close();
    });

    this.wrapEl.querySelector<HTMLButtonElement>('#mobile-text-close')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.close();
    });

    this.inputEl.addEventListener('blur', (e: FocusEvent) => {
      if (!this.visible) return;
      const related = e.relatedTarget as Node | null;
      if (related && typeof this.wrapEl.contains === 'function' && this.wrapEl.contains(related)) {
        return;
      }
      this.close();
    });
  }
}
