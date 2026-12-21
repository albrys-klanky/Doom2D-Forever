// Browser keyboard, text input, Gamepad API, resize, and focus bridge for d2df_web.sys_*

export const WEB_EV_KEYDOWN = 1;
export const WEB_EV_KEYUP = 2;
export const WEB_EV_TEXT = 3;
export const WEB_EV_RESIZE = 4;
export const WEB_EV_BLUR = 5;
export const WEB_EV_FOCUS = 6;
export const WEB_EV_QUIT = 7;
export const WEB_EV_JOY_BUTTON = 8;
export const WEB_EV_JOY_AXIS = 9;
export const WEB_EV_JOY_DEVICE = 10;
export const WEB_EV_VKEY = 11;

// Virtual key offsets matching VK_FIRSTKEY + offset in src/engine/e_input.pas
export const VIRTUAL_KEY_MAP: Record<string, number> = {
  VK_LEFT: 0,
  VK_RIGHT: 1,
  VK_UP: 2,
  VK_DOWN: 3,
  VK_FIRE: 4,
  VK_OPEN: 5,
  VK_JUMP: 6,
  VK_CHAT: 7,
  VK_ESCAPE: 8,
  VK_CONSOLE: 25,
  VK_STATUS: 26,
  VK_PREV: 28,
  VK_NEXT: 29,
};

// Exact USB HID / SDL2 numeric scancodes matching src/engine/e_input_web.inc
const CODE_TO_SDL_SCANCODE: Record<string, number> = {
  KeyA: 4, KeyB: 5, KeyC: 6, KeyD: 7, KeyE: 8, KeyF: 9, KeyG: 10, KeyH: 11,
  KeyI: 12, KeyJ: 13, KeyK: 14, KeyL: 15, KeyM: 16, KeyN: 17, KeyO: 18, KeyP: 19,
  KeyQ: 20, KeyR: 21, KeyS: 22, KeyT: 23, KeyU: 24, KeyV: 25, KeyW: 26, KeyX: 27,
  KeyY: 28, KeyZ: 29,
  Digit1: 30, Digit2: 31, Digit3: 32, Digit4: 33, Digit5: 34,
  Digit6: 35, Digit7: 36, Digit8: 37, Digit9: 38, Digit0: 39,
  Enter: 40, Escape: 41, Backspace: 42, Tab: 43, Space: 44,
  Minus: 45, Equal: 46, BracketLeft: 47, BracketRight: 48, Backslash: 49,
  IntlHash: 50, Semicolon: 51, Quote: 52, Backquote: 53, Comma: 54,
  Period: 55, Slash: 56, CapsLock: 57,
  F1: 58, F2: 59, F3: 60, F4: 61, F5: 62, F6: 63,
  F7: 64, F8: 65, F9: 66, F10: 67, F11: 68, F12: 69,
  PrintScreen: 70, ScrollLock: 71, Pause: 72, Insert: 73, Home: 74,
  PageUp: 75, Delete: 76, End: 77, PageDown: 78,
  ArrowRight: 79, ArrowLeft: 80, ArrowDown: 81, ArrowUp: 82,
  NumLock: 83,
  NumpadDivide: 84, NumpadMultiply: 85, NumpadSubtract: 86, NumpadAdd: 87,
  NumpadEnter: 88, Numpad1: 89, Numpad2: 90, Numpad3: 91, Numpad4: 92,
  Numpad5: 93, Numpad6: 94, Numpad7: 95, Numpad8: 96, Numpad9: 97,
  Numpad0: 98, NumpadDecimal: 99, IntlBackslash: 100, ContextMenu: 101,
  ControlLeft: 224, ShiftLeft: 225, AltLeft: 226, MetaLeft: 227,
  ControlRight: 228, ShiftRight: 229, AltRight: 230, MetaRight: 231,
};

interface WebEvent {
  type: number;
  a: number;
  b: number;
  c: number;
}

interface GamepadPrevState {
  connected: boolean;
  buttons: boolean[];
  axes: number[];
}

export class InputHost {
  private canvas: HTMLCanvasElement;
  private queue: WebEvent[] = [];
  private attached = false;
  private captured = true;
  private gpState: GamepadPrevState[] = Array.from({ length: 4 }, () => ({
    connected: false,
    buttons: [],
    axes: [],
  }));

  private onUnlockAudio?: () => void;
  private onGamepadChange?: (count: number) => void;
  private onShowKeyboard?: (show: boolean) => void;

  private boundKeyDown: (e: KeyboardEvent) => void;
  private boundKeyUp: (e: KeyboardEvent) => void;
  private boundPaste: (e: ClipboardEvent) => void;
  private boundBlur: () => void;
  private boundFocus: () => void;
  private boundGamepadConnected: () => void;
  private boundGamepadDisconnected: () => void;
  private resizeObserver: ResizeObserver | null = null;
  private pixelScaleMode: 'auto' | '1x' | '2x' = 'auto';
  private canvasLogicalW = 960;
  private canvasLogicalH = 600;
  private engineKnownW = 0;
  private engineKnownH = 0;
  private lastResizeChangeMs = 0;
  private pendingResize = false;

  constructor(
    canvas: HTMLCanvasElement,
    opts: {
      onUnlockAudio?: () => void;
      onGamepadChange?: (count: number) => void;
      onShowKeyboard?: (show: boolean) => void;
    } = {}
  ) {
    this.canvas = canvas;
    this.onUnlockAudio = opts.onUnlockAudio;
    this.onGamepadChange = opts.onGamepadChange;
    this.onShowKeyboard = opts.onShowKeyboard;

    this.boundKeyDown = (e) => this.handleKeyDown(e);
    this.boundKeyUp = (e) => this.handleKeyUp(e);
    this.boundPaste = (e) => this.handlePaste(e);
    this.boundBlur = () => this.push(WEB_EV_BLUR, 0, 0, 0);
    this.boundFocus = () => this.push(WEB_EV_FOCUS, 0, 0, 0);
    this.boundGamepadConnected = () => this.pollGamepads();
    this.boundGamepadDisconnected = () => this.pollGamepads();
  }

  setCaptured(captured: boolean): void {
    this.captured = captured;
  }

  setPixelScaleMode(mode: 'auto' | '1x' | '2x'): void {
    this.pixelScaleMode = mode;
    this.syncCanvasResolution(true);
  }

  getCanvasSize(): { width: number; height: number } {
    return { width: this.canvasLogicalW, height: this.canvasLogicalH };
  }

  markEngineSize(width: number, height: number): void {
    if (width >= 1 && height >= 1) {
      this.engineKnownW = Math.floor(width);
      this.engineKnownH = Math.floor(height);
      this.pendingResize = false;
    }
  }

  requestEngineResize(): void {
    this.syncCanvasResolution(false);
    const { width, height } = this.getCanvasSize();
    this.push(WEB_EV_RESIZE, width, height, 0);
  }

  syncCanvasResolution(emitEvent: boolean): void {
    const parent = this.canvas.parentElement;
    const rect = parent ? parent.getBoundingClientRect() : this.canvas.getBoundingClientRect();
    const cssW = Math.max(320, Math.floor(rect.width || 960));
    const cssH = Math.max(200, Math.floor(rect.height || 600));

    let targetW: number;
    let targetH: number;
    if (this.pixelScaleMode === '2x') {
      targetW = Math.max(320, Math.floor(cssW / 2));
      targetH = Math.max(200, Math.floor(cssH / 2));
    } else if (this.pixelScaleMode === 'auto') {
      if (cssW >= 1400) {
        // Keep Doom2DF crisp & legible on HiDPI / 1440p+ monitors
        targetW = Math.max(320, Math.floor(cssW / 2));
        targetH = Math.max(200, Math.floor(cssH / 2));
      } else if (cssW < 640 || cssH < 480) {
        // On mobile viewports, scale logical engine canvas proportionally to >=640x480
        // so the 196px right HUD panel does not dominate narrow screens and menus fit.
        const scaleUp = Math.max(640 / cssW, 480 / cssH);
        targetW = Math.max(640, Math.round(cssW * scaleUp));
        targetH = Math.max(480, Math.round(cssH * scaleUp));
      } else {
        targetW = cssW;
        targetH = cssH;
      }
    } else {
      targetW = cssW;
      targetH = cssH;
    }

    if (targetW !== this.canvasLogicalW || targetH !== this.canvasLogicalH) {
      this.canvasLogicalW = targetW;
      this.canvasLogicalH = targetH;
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      if (emitEvent) {
        this.push(WEB_EV_RESIZE, targetW, targetH, 0);
        this.engineKnownW = targetW;
        this.engineKnownH = targetH;
        this.pendingResize = false;
      }
    } else if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    this.syncCanvasResolution(false);
    window.addEventListener('keydown', this.boundKeyDown, { passive: false });
    window.addEventListener('keyup', this.boundKeyUp, { passive: false });
    window.addEventListener('paste', this.boundPaste);
    window.addEventListener('blur', this.boundBlur);
    window.addEventListener('focus', this.boundFocus);
    window.addEventListener('gamepadconnected', this.boundGamepadConnected);
    window.addEventListener('gamepaddisconnected', this.boundGamepadDisconnected);

    if (typeof ResizeObserver !== 'undefined' && this.canvas.parentElement) {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncCanvasResolution(false);
        this.lastResizeChangeMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this.pendingResize = true;
      });
      this.resizeObserver.observe(this.canvas.parentElement);
    }
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    window.removeEventListener('keydown', this.boundKeyDown);
    window.removeEventListener('keyup', this.boundKeyUp);
    window.removeEventListener('paste', this.boundPaste);
    window.removeEventListener('blur', this.boundBlur);
    window.removeEventListener('focus', this.boundFocus);
    window.removeEventListener('gamepadconnected', this.boundGamepadConnected);
    window.removeEventListener('gamepaddisconnected', this.boundGamepadDisconnected);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.queue.length = 0;
  }

  push(type: number, a: number, b: number, c: number): void {
    this.queue.push({ type, a, b, c });
  }

  sendQuit(): void {
    this.push(WEB_EV_QUIT, 0, 0, 0);
  }

  sendSyntheticKey(code: string, down: boolean): void {
    const vkey = VIRTUAL_KEY_MAP[code];
    if (vkey !== undefined) {
      this.onUnlockAudio?.();
      this.push(WEB_EV_VKEY, vkey, down ? 1 : 0, 0);
      return;
    }
    const sc = CODE_TO_SDL_SCANCODE[code];
    if (sc !== undefined) {
      this.onUnlockAudio?.();
      this.push(down ? WEB_EV_KEYDOWN : WEB_EV_KEYUP, sc, 0, 0);
    }
  }

  sendTextString(text: string): void {
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined && cp >= 32 && cp <= 0xffff) {
        this.push(WEB_EV_TEXT, cp, 0, 0);
      }
    }
  }

  private isTypingInUiInput(target: EventTarget | null): boolean {
    if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  private handlePaste(e: ClipboardEvent): void {
    if (!this.captured || this.isTypingInUiInput(e.target)) return;
    const text = e.clipboardData?.getData('text');
    if (!text) return;
    e.preventDefault();
    this.sendTextString(text.replace(/[\r\n\t]+/g, ' '));
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (!this.captured || this.isTypingInUiInput(e.target)) return;
    this.onUnlockAudio?.();

    // Let browser paste shortcut emit the native paste event for direct text fields/console/chat
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyV') return;

    const sc = CODE_TO_SDL_SCANCODE[e.code];
    if (sc !== undefined) {
      // Allow browser reload / DevTools shortcuts
      if (e.code === 'F5' && (e.ctrlKey || e.metaKey)) return;
      if (e.code === 'F12') return;
      if (e.code === 'KeyI' && e.ctrlKey && e.shiftKey) return;
      if (e.code === 'KeyR' && (e.ctrlKey || e.metaKey)) return;

      e.preventDefault();
      this.push(WEB_EV_KEYDOWN, sc, e.repeat ? 1 : 0, 0);
    }

    const isAltGr = typeof e.getModifierState === 'function' && e.getModifierState('AltGraph');
    if (((!e.ctrlKey && !e.metaKey && !e.altKey) || isAltGr) && e.key.length === 1) {
      const cp = e.key.codePointAt(0);
      if (cp !== undefined && cp >= 32 && cp <= 0xffff) {
        this.push(WEB_EV_TEXT, cp, 0, 0);
      }
    }
  }

  private handleKeyUp(e: KeyboardEvent): void {
    if (!this.captured || this.isTypingInUiInput(e.target)) return;
    const sc = CODE_TO_SDL_SCANCODE[e.code];
    if (sc !== undefined) {
      e.preventDefault();
      this.push(WEB_EV_KEYUP, sc, 0, 0);
    }
  }

  pollGamepads(): void {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return;
    const pads = navigator.getGamepads();
    let connectedCount = 0;

    for (let i = 0; i < 4; i++) {
      const pad = pads[i];
      const prev = this.gpState[i];
      const nowConnected = Boolean(pad && pad.connected);
      if (nowConnected) connectedCount++;

      if (nowConnected !== prev.connected) {
        prev.connected = nowConnected;
        prev.buttons = [];
        prev.axes = [];
        this.push(WEB_EV_JOY_DEVICE, i, nowConnected ? 1 : 0, 0);
      }

      if (!pad || !pad.connected) continue;

      for (let b = 0; b < Math.min(pad.buttons.length, 32); b++) {
        const pressed = Boolean(pad.buttons[b]?.pressed);
        if (prev.buttons[b] !== pressed) {
          prev.buttons[b] = pressed;
          this.push(WEB_EV_JOY_BUTTON, i, b, pressed ? 1 : 0);
        }
      }

      for (let a = 0; a < Math.min(pad.axes.length, 8); a++) {
        const raw = Math.round(Math.max(-1, Math.min(1, pad.axes[a] ?? 0)) * 32767);
        const old = prev.axes[a] ?? 0;
        if (Math.abs(raw - old) > 256 || (raw === 0 && old !== 0)) {
          prev.axes[a] = raw;
          this.push(WEB_EV_JOY_AXIS, i, a, raw);
        }
      }
    }

    this.onGamepadChange?.(connectedCount);
  }

  pollNextEvent(
    memory: WebAssembly.Memory,
    evTypePtr: number,
    aPtr: number,
    bPtr: number,
    cPtr: number
  ): number {
    if (this.attached && this.engineKnownW > 0) {
      this.syncCanvasResolution(false);
      if (this.canvasLogicalW !== this.engineKnownW || this.canvasLogicalH !== this.engineKnownH) {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (!this.pendingResize || now - this.lastResizeChangeMs >= 80) {
          this.push(WEB_EV_RESIZE, this.canvasLogicalW, this.canvasLogicalH, 0);
          this.engineKnownW = this.canvasLogicalW;
          this.engineKnownH = this.canvasLogicalH;
          this.pendingResize = false;
        }
      } else {
        this.pendingResize = false;
      }
    }
    if (this.queue.length === 0) return 0;
    const ev = this.queue.shift()!;
    const dv = new DataView(memory.buffer);
    dv.setInt32(evTypePtr, ev.type, true);
    dv.setInt32(aPtr, ev.a, true);
    dv.setInt32(bPtr, ev.b, true);
    dv.setInt32(cPtr, ev.c, true);
    return 1;
  }

  showKeyboard(show: boolean): void {
    this.onShowKeyboard?.(show);
  }
}
