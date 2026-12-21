import { describe, expect, it, vi } from 'vitest';
import { InputHost, VIRTUAL_KEY_MAP, WEB_EV_BLUR, WEB_EV_KEYDOWN, WEB_EV_KEYUP, WEB_EV_RESIZE, WEB_EV_TEXT, WEB_EV_VKEY } from './input';
import { LiveTouchKeyboardController, TouchGamepadOverlay } from './touch';
import { encodeCp1251, quoteConsoleArg } from './runtime';
import { doomPanToWebAudio, WebAudioHost } from './webaudio';

describe('Web Runtime Helpers (CP1251 & Console Argument Quoting)', () => {
  it('encodes ASCII and Russian Windows-1251 characters identically to Doom2DF', () => {
    // Verify Windows-1251 Cyrillic mapping -> 0xC0..0xFF + 0xA8 (U+0401)
    const bytes = encodeCp1251('\u041f\u0440\u0438\u0432\u0435\u0442, \u0401\u0436!');
    expect(Array.from(bytes)).toEqual([
      0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, // Cyrillic word 1
      0x2c, 0x20,                         // ", "
      0xa8, 0xe6, 0x21,                   // Cyrillic word 2 (with U+0401)
    ]);
    // Unsupported emoji degrades cleanly to '?' (0x3F)
    expect(Array.from(encodeCp1251('A🚀B'))).toEqual([0x41, 0x3f, 0x3f, 0x42]);
  });

  it('sanitizes console injection delimiters and quotes arguments', () => {
    expect(quoteConsoleArg('Doom2DF Web')).toBe('"Doom2DF Web"');
    expect(quoteConsoleArg('bad;quit\r\n"hack\'')).toBe('"badquithack"');
  });
});

describe('InputHost Event Queue & WASM Memory Marshalling', () => {
  it('queues virtual keys and marshals events into WASM linear memory in FIFO order', () => {
    const canvas = {
      width: 800,
      height: 600,
      clientWidth: 800,
      clientHeight: 600,
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const input = new InputHost(canvas);
    const mem = new WebAssembly.Memory({ initial: 1 });
    const dv = new DataView(mem.buffer);

    input.sendSyntheticKey('Space', true);
    input.sendSyntheticKey('Space', false);
    input.sendTextString('Hi');

    const poll = () => {
      const ok = input.pollNextEvent(mem, 0, 4, 8, 12);
      return ok ? {
        type: dv.getInt32(0, true),
        a: dv.getInt32(4, true),
        b: dv.getInt32(8, true),
        c: dv.getInt32(12, true),
      } : null;
    };

    const e1 = poll();
    expect(e1?.type).toBe(WEB_EV_KEYDOWN);
    expect(e1?.a).toBe(44); // SDL_SCANCODE_SPACE = 44

    const e2 = poll();
    expect(e2?.type).toBe(WEB_EV_KEYUP);
    expect(e2?.a).toBe(44);

    const e3 = poll();
    expect(e3?.type).toBe(WEB_EV_TEXT);
    expect(e3?.a).toBe('H'.charCodeAt(0));

    const e4 = poll();
    expect(e4?.type).toBe(WEB_EV_TEXT);
    expect(e4?.a).toBe('i'.charCodeAt(0));

    expect(poll()).toBeNull();
  });

  it('emits WEB_EV_BLUR when window loses focus after key press', () => {
    const winListeners = new Map<string, Array<() => void>>();
    const prevWin = (globalThis as any).window;
    (globalThis as any).window = {
      addEventListener: (ev: string, fn: () => void) => {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
      removeEventListener: vi.fn(),
      setInterval,
      clearInterval,
    };
    const canvas = {
      width: 800,
      height: 600,
      clientWidth: 800,
      clientHeight: 600,
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    try {
      const input = new InputHost(canvas);
      input.attach();
      const mem = new WebAssembly.Memory({ initial: 1 });
      const dv = new DataView(mem.buffer);
      input.sendSyntheticKey('KeyW', true);
      expect(input.pollNextEvent(mem, 0, 4, 8, 12)).toBe(1);
      expect(dv.getInt32(0, true)).toBe(WEB_EV_KEYDOWN);

      // Simulate window blur event and verify WEB_EV_BLUR is queued for engine input reset
      for (const fn of winListeners.get('blur') ?? []) fn();
      expect(input.pollNextEvent(mem, 0, 4, 8, 12)).toBe(1);
      expect(dv.getInt32(0, true)).toBe(WEB_EV_BLUR);
      expect(input.pollNextEvent(mem, 0, 4, 8, 12)).toBe(0);
      input.detach();
    } finally {
      (globalThis as any).window = prevWin;
    }
  });

  it('routes direct Backspace, Delete, text, AltGr, and clipboard paste events cleanly', () => {
    const winListeners = new Map<string, Array<(e: any) => void>>();
    const prevWin = (globalThis as any).window;
    (globalThis as any).window = {
      addEventListener: (ev: string, fn: (e: any) => void) => {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
      removeEventListener: vi.fn(),
    };
    const canvas = {
      width: 800,
      height: 600,
      clientWidth: 800,
      clientHeight: 600,
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    try {
      const input = new InputHost(canvas);
      input.attach();
      const mem = new WebAssembly.Memory({ initial: 1 });
      const dv = new DataView(mem.buffer);
      const pollAll = () => {
        const out: Array<{ type: number; a: number; b: number; c: number }> = [];
        while (input.pollNextEvent(mem, 0, 4, 8, 12)) {
          out.push({
            type: dv.getInt32(0, true),
            a: dv.getInt32(4, true),
            b: dv.getInt32(8, true),
            c: dv.getInt32(12, true),
          });
        }
        return out;
      };

      const fireKeyDown = (opts: Record<string, any>) => {
        const ev = {
          repeat: false,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          target: canvas,
          preventDefault: vi.fn(),
          getModifierState: () => false,
          ...opts,
        };
        for (const fn of winListeners.get('keydown') ?? []) fn(ev);
        return ev;
      };

      // Backspace -> SDL scancode 42, no WEB_EV_TEXT
      fireKeyDown({ code: 'Backspace', key: 'Backspace' });
      // Delete -> SDL scancode 76, no WEB_EV_TEXT
      fireKeyDown({ code: 'Delete', key: 'Delete' });
      // Printable Cyrillic key -> KEYDOWN + WEB_EV_TEXT
      fireKeyDown({ code: 'KeyA', key: 'ф' });
      // AltGr printable key -> KEYDOWN + WEB_EV_TEXT
      fireKeyDown({
        code: 'BracketRight',
        key: '@',
        altKey: true,
        ctrlKey: true,
        getModifierState: (m: string) => m === 'AltGraph',
      });
      // Ctrl+V must NOT call preventDefault so native paste event fires
      const ctrlV = fireKeyDown({ code: 'KeyV', key: 'v', ctrlKey: true });
      expect(ctrlV.preventDefault).not.toHaveBeenCalled();

      // Paste event sends text into WEB_EV_TEXT queue
      const pasteEv = {
        target: canvas,
        clipboardData: { getData: () => 'Nick\n123' },
        preventDefault: vi.fn(),
      };
      for (const fn of winListeners.get('paste') ?? []) fn(pasteEv);
      expect(pasteEv.preventDefault).toHaveBeenCalledTimes(1);

      const events = pollAll();
      expect(events[0]).toEqual({ type: WEB_EV_KEYDOWN, a: 42, b: 0, c: 0 });
      expect(events[1]).toEqual({ type: WEB_EV_KEYDOWN, a: 76, b: 0, c: 0 });
      expect(events[2]).toEqual({ type: WEB_EV_KEYDOWN, a: 4, b: 0, c: 0 });
      expect(events[3]).toEqual({ type: WEB_EV_TEXT, a: 'ф'.codePointAt(0)!, b: 0, c: 0 });
      expect(events[4]).toEqual({ type: WEB_EV_KEYDOWN, a: 48, b: 0, c: 0 });
      expect(events[5]).toEqual({ type: WEB_EV_TEXT, a: '@'.codePointAt(0)!, b: 0, c: 0 });
      const pastedChars = events.slice(6).map((e) => {
        expect(e.type).toBe(WEB_EV_TEXT);
        return String.fromCodePoint(e.a);
      }).join('');
      expect(pastedChars).toBe('Nick 123');

      input.detach();
    } finally {
      (globalThis as any).window = prevWin;
    }
  });
});

describe('WebAudioHost Async Decode Race Guard & Channel Controls', () => {
  it('ignores stale decodeAudioData completion if snd_delete was called mid-decode', async () => {
    let resolveDecode!: (buf: AudioBuffer) => void;
    const decodePromise = new Promise<AudioBuffer>((res) => { resolveDecode = res; });
    const startSpy = vi.fn();

    class FakeAudioContext {
      state = 'running';
      sampleRate = 44100;
      currentTime = 0;
      destination = {};
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createGain = vi.fn(() => ({
        gain: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createStereoPanner = vi.fn(() => ({
        pan: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createBufferSource = vi.fn(() => ({
        buffer: null,
        loop: false,
        onended: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: startSpy,
        stop: vi.fn(),
      }));
      decodeAudioData = vi.fn(() => decodePromise);
    }

    const prevWin = (globalThis as any).window;
    (globalThis as any).window = { AudioContext: FakeAudioContext };

    try {
      const audio = new WebAudioHost();
      const mem = new WebAssembly.Memory({ initial: 1 });
      audio.setMemory(mem);
      const imp = audio.createImports() as Record<string, (...args: any[]) => any>;

      // Write fake WAV bytes into WASM memory
      new Uint8Array(mem.buffer).set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0], 100);
      expect(imp.snd_init(0)).toBe(1);
      expect(imp.snd_load_mem(99, 100, 8, 0, 0)).toBe(1);

      const chan = imp.snd_play(99, 1.0, 0.8, 0);
      expect(chan).toBeGreaterThan(0);
      expect(imp.snd_is_playing(chan)).toBe(1);

      // Delete sound BEFORE async decode resolves
      imp.snd_delete(99);
      expect(imp.snd_is_playing(chan)).toBe(0);

      // Now resolve the stale decode promise — must NOT start playback!
      resolveDecode({ duration: 1.5 } as AudioBuffer);
      await Promise.resolve();
      await Promise.resolve();
      expect(startSpy).not.toHaveBeenCalled();

      audio.release();
    } finally {
      (globalThis as any).window = prevWin;
    }
  });

  it('ignores stale decodeAudioData completion when reloading the same sound ID mid-decode', async () => {
    const resolvers: Array<(buf: AudioBuffer) => void> = [];
    const startSpy = vi.fn();

    class FakeAudioContext {
      state = 'running';
      sampleRate = 44100;
      currentTime = 0;
      destination = {};
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createGain = vi.fn(() => ({
        gain: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createStereoPanner = vi.fn(() => ({
        pan: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createBufferSource = vi.fn(() => ({
        buffer: null as AudioBuffer | null,
        loop: false,
        onended: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: startSpy,
        stop: vi.fn(),
      }));
      decodeAudioData = vi.fn(() => new Promise<AudioBuffer>((res) => { resolvers.push(res); }));
    }

    const prevWin = (globalThis as any).window;
    (globalThis as any).window = { AudioContext: FakeAudioContext };

    try {
      const audio = new WebAudioHost();
      const mem = new WebAssembly.Memory({ initial: 1 });
      audio.setMemory(mem);
      const imp = audio.createImports() as Record<string, (...args: any[]) => any>;

      new Uint8Array(mem.buffer).set([0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0], 100);
      expect(imp.snd_init(0)).toBe(1);
      expect(imp.snd_load_mem(99, 100, 8, 0, 0)).toBe(1);
      imp.snd_play(99, 1.0, 0.8, 0);

      // Reload the SAME sound ID before the first decode finishes
      expect(imp.snd_load_mem(99, 100, 8, 0, 0)).toBe(1);
      expect(resolvers).toHaveLength(2);

      // Resolving the OLD decode must NOT start playback
      resolvers[0]({ duration: 1.0 } as AudioBuffer);
      await Promise.resolve();
      await Promise.resolve();
      expect(startSpy).not.toHaveBeenCalled();

      // Resolving the NEW decode SHOULD start playback
      resolvers[1]({ duration: 2.0 } as AudioBuffer);
      await Promise.resolve();
      await Promise.resolve();
      expect(startSpy).toHaveBeenCalledTimes(1);

      audio.release();
    } finally {
      (globalThis as any).window = prevWin;
    }
  });

  it('centers Doom2DF pan=0.0 across both stereo channels and maps [-1, +1] symmetrically', async () => {
    expect(doomPanToWebAudio(0.0)).toBe(0);
    expect(doomPanToWebAudio(-1.0)).toBe(-1);
    expect(doomPanToWebAudio(1.0)).toBe(1);
    expect(doomPanToWebAudio(-2.5)).toBe(-1);
    expect(doomPanToWebAudio(2.5)).toBe(1);
    expect(doomPanToWebAudio(Number.NaN)).toBe(0);

    const panEvents: number[] = [];
    const mockPanParam = {
      value: 0,
      setValueAtTime: vi.fn((v: number) => {
        mockPanParam.value = v;
        panEvents.push(v);
      }),
    };
    class FakeStereoAudioContext {
      state = 'running';
      sampleRate = 44100;
      currentTime = 0;
      destination = {};
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createGain = () => ({
        gain: { value: 1, setValueAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      createStereoPanner = () => ({
        pan: mockPanParam,
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      createBufferSource = () => ({
        buffer: null,
        loop: false,
        onended: null as null | (() => void),
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      });
      decodeAudioData = vi.fn(async () => ({ duration: 1.5, numberOfChannels: 2 } as unknown as AudioBuffer));
    }

    const prevWin = (globalThis as any).window;
    (globalThis as any).window = {
      AudioContext: FakeStereoAudioContext,
    };

    try {
      const audio = new WebAudioHost();
      const wasmMem = new WebAssembly.Memory({ initial: 1 });
      audio.setMemory(wasmMem);
      const wavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00]); // RIFF header
      new Uint8Array(wasmMem.buffer).set(wavBytes, 64);

      const imports = audio.createImports() as Record<string, (...args: any[]) => any>;
      expect(imports.snd_init(0)).toBe(1);
      expect(imports.snd_load_mem(1, 64, wavBytes.length, 0, 0)).toBe(1);

      // Wait for async decodeAudioData promise inside snd_load_mem
      await Promise.resolve();
      await Promise.resolve();

      // Centered sound (pan = 0.0) MUST play centered (StereoPanner pan === 0, never -1!)
      const hCenter = imports.snd_play(1, 0.0, 1.0, 0);
      expect(hCenter).toBeGreaterThan(0);
      expect(panEvents.at(-1)).toBe(0);
      expect(imports.snd_get_pan(hCenter)).toBe(0);

      // Dynamic left/right panning updates StereoPanner accurately
      imports.snd_set_pan(hCenter, -0.75);
      expect(panEvents.at(-1)).toBeCloseTo(-0.75, 5);
      expect(imports.snd_get_pan(hCenter)).toBeCloseTo(-0.75, 5);

      imports.snd_set_pan(hCenter, 0.85);
      expect(panEvents.at(-1)).toBeCloseTo(0.85, 5);

      imports.snd_set_pan(hCenter, 0.0);
      expect(panEvents.at(-1)).toBe(0);

      // Invalid channel returns 0.0 (centered default), matching e_sound_web.inc
      expect(imports.snd_get_pan(99999)).toBe(0);
    } finally {
      (globalThis as any).window = prevWin;
    }
  });
});

describe('InputHost Viewport Resize Synchronization', () => {
  it('emits WEB_EV_RESIZE when canvas dimensions diverge from engine-known size and debounces ResizeObserver', () => {
    let rectW = 1280;
    let rectH = 668;
    let observerCb: (() => void) | null = null;
    let nowMs = 1000;

    const prevWin = (globalThis as any).window;
    const prevPerf = (globalThis as any).performance;
    const prevRO = (globalThis as any).ResizeObserver;

    (globalThis as any).window = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    (globalThis as any).performance = { now: () => nowMs };
    (globalThis as any).ResizeObserver = class {
      constructor(cb: () => void) { observerCb = cb; }
      observe = vi.fn();
      disconnect = vi.fn();
    };

    try {
      const fakeCanvas = {
        width: 720,
        height: 424,
        parentElement: {
          getBoundingClientRect: () => ({ width: rectW, height: rectH }),
        },
        getBoundingClientRect: () => ({ width: rectW, height: rectH }),
      } as unknown as HTMLCanvasElement;

      const host = new InputHost(fakeCanvas);
      const mem = new WebAssembly.Memory({ initial: 1 });
      const dv = new DataView(mem.buffer);

      host.attach();
      // Before markEngineSize, no spurious resize event is emitted
      expect(host.pollNextEvent(mem, 0, 4, 8, 12)).toBe(0);

      // Engine reports stale 720x424 size while canvas parent is 1280x668
      host.markEngineSize(720, 424);
      expect(host.pollNextEvent(mem, 0, 4, 8, 12)).toBe(1);
      expect(dv.getInt32(0, true)).toBe(WEB_EV_RESIZE);
      expect(dv.getInt32(4, true)).toBe(1280);
      expect(dv.getInt32(8, true)).toBe(668);

      // Subsequent polls stay quiet when sizes match
      expect(host.pollNextEvent(mem, 0, 4, 8, 12)).toBe(0);

      // ResizeObserver updates canvas immediately but debounces engine resize event by 80ms
      rectW = 1024;
      rectH = 548;
      observerCb?.();
      expect(fakeCanvas.width).toBe(1024);
      expect(fakeCanvas.height).toBe(548);
      nowMs += 40;
      expect(host.pollNextEvent(mem, 0, 4, 8, 12)).toBe(0);

      nowMs += 50;
      expect(host.pollNextEvent(mem, 0, 4, 8, 12)).toBe(1);
      expect(dv.getInt32(0, true)).toBe(WEB_EV_RESIZE);
      expect(dv.getInt32(4, true)).toBe(1024);
      expect(dv.getInt32(8, true)).toBe(548);
      expect(host.pollNextEvent(mem, 0, 4, 8, 12)).toBe(0);

      host.detach();
    } finally {
      (globalThis as any).window = prevWin;
      (globalThis as any).performance = prevPerf;
      (globalThis as any).ResizeObserver = prevRO;
    }
  });
});

describe('InputHost Mobile Viewport Scaling & Virtual Key (VK_*) Dispatch', () => {
  it('scales narrow mobile viewports proportionally to >=640x480 in auto mode while preserving desktop 1:1', () => {
    let rectW = 390;
    let rectH = 780;
    const prevWin = (globalThis as any).window;
    const prevRO = (globalThis as any).ResizeObserver;
    (globalThis as any).window = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    (globalThis as any).ResizeObserver = undefined;

    try {
      const fakeCanvas = {
        width: 0,
        height: 0,
        parentElement: { getBoundingClientRect: () => ({ width: rectW, height: rectH }) },
        getBoundingClientRect: () => ({ width: rectW, height: rectH }),
      } as unknown as HTMLCanvasElement;

      const host = new InputHost(fakeCanvas);
      host.setPixelScaleMode('auto');
      // 390x780 portrait phone -> scaled proportionally to 640x1280 so 196px HUD stays compact & menus fit
      expect(host.getCanvasSize()).toEqual({ width: 640, height: 1280 });

      // 800x360 landscape phone -> scaled proportionally to 1067x480
      rectW = 800;
      rectH = 360;
      host.syncCanvasResolution(false);
      expect(host.getCanvasSize()).toEqual({ width: 1067, height: 480 });

      // 1280x720 desktop -> exact 1:1
      rectW = 1280;
      rectH = 720;
      host.syncCanvasResolution(false);
      expect(host.getCanvasSize()).toEqual({ width: 1280, height: 720 });
    } finally {
      (globalThis as any).window = prevWin;
      (globalThis as any).ResizeObserver = prevRO;
    }
  });

  it('encodes touch VK_* virtual keys as WEB_EV_VKEY events matching Doom2DF VK_FIRSTKEY offsets', () => {
    const canvas = {
      width: 640,
      height: 1280,
      getBoundingClientRect: () => ({ width: 640, height: 1280 }),
    } as unknown as HTMLCanvasElement;

    const host = new InputHost(canvas);
    const mem = new WebAssembly.Memory({ initial: 1 });
    const dv = new DataView(mem.buffer);

    host.sendSyntheticKey('VK_LEFT', true);
    host.sendSyntheticKey('VK_FIRE', true);
    host.sendSyntheticKey('VK_JUMP', true);
    host.sendSyntheticKey('VK_OPEN', false);
    host.sendSyntheticKey('VK_NEXT', true);

    const expected: Array<[string, number]> = [
      ['VK_LEFT', 1],
      ['VK_FIRE', 1],
      ['VK_JUMP', 1],
      ['VK_OPEN', 0],
      ['VK_NEXT', 1],
    ];
    for (const [k, state] of expected) {
      expect(host.pollNextEvent(mem, 0, 4, 8, 12)).toBe(1);
      expect(dv.getInt32(0, true)).toBe(WEB_EV_VKEY);
      expect(dv.getInt32(4, true)).toBe(VIRTUAL_KEY_MAP[k]);
      expect(dv.getInt32(8, true)).toBe(state);
    }
    expect(host.pollNextEvent(mem, 0, 4, 8, 12)).toBe(0);
  });
});

describe('TouchGamepadOverlay Pointer & Layout Controls', () => {
  it('dispatches VK_* D-pad slide, action buttons, and releases all on hide/blur', () => {
    const makeEl = (tag: string) => {
      const listeners = new Map<string, Array<(e: any) => void>>();
      const classes = new Set<string>();
      const dataset: Record<string, string> = {};
      const el: any = {
        tagName: tag.toUpperCase(),
        dataset,
        style: {},
        children: [] as any[],
        classList: {
          add: (...c: string[]) => c.forEach((x) => classes.add(x)),
          remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
          toggle: (c: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(c)) classes.delete(c);
              else classes.add(c);
            } else if (force) classes.add(c);
            else classes.delete(c);
          },
          contains: (c: string) => classes.has(c),
        },
        addEventListener: (ev: string, fn: (e: any) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        dispatch: (ev: string, payload: any) => {
          for (const fn of listeners.get(ev) ?? []) fn({ preventDefault: vi.fn(), ...payload });
        },
        setPointerCapture: vi.fn(),
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
        querySelector: (sel: string): any => el._bySel?.[sel] ?? null,
        querySelectorAll: (sel: string): any[] => el._allBySel?.[sel] ?? [],
      };
      return el;
    };

    const dpadCells = ['VK_UP', 'VK_LEFT', 'VK_RIGHT', 'VK_DOWN'].map((dir) => {
      const c = makeEl('div');
      c.dataset.dpadDir = dir;
      return c;
    });
    const dpadEl = makeEl('div');
    dpadEl._allBySel = { '.dpad-cell': dpadCells };

    const btnDefs = [
      ['Escape', '0'],
      ['Enter', '0'],
      ['Backquote', '0'],
      ['VK_NEXT', '0'],
      ['VK_OPEN', '0'],
      ['VK_FIRE', '1'],
      ['VK_JUMP', '0'],
    ] as const;
    const keyBtns = btnDefs.map(([k, p]) => {
      const b = makeEl('button');
      b.dataset.touchKey = k;
      b.dataset.primary = p;
      return b;
    });
    const kbdBtn = makeEl('button');
    const utilityBarEl = makeEl('div');
    const actionClusterEl = makeEl('div');
    const container = makeEl('div');
    container._bySel = {
      '#touch-utility-bar': utilityBarEl,
      '#touch-dpad': dpadEl,
      '#touch-action-cluster': actionClusterEl,
      '#touch-btn-kbd': kbdBtn,
    };
    container._allBySel = { '.touch-key-btn': keyBtns };
    let capturedHtml = '';
    Object.defineProperty(container, 'innerHTML', {
      get: () => capturedHtml,
      set: (v: string) => { capturedHtml = v; },
    });

    const prevWin = (globalThis as any).window;
    const prevDoc = (globalThis as any).document;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const winListeners = new Map<string, Array<(e?: any) => void>>();
    (globalThis as any).window = {
      matchMedia: () => ({ matches: true, addEventListener: vi.fn() }),
      addEventListener: (ev: string, fn: (e?: any) => void) => {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
    };
    (globalThis as any).document = { hidden: false, addEventListener: vi.fn() };
    Object.defineProperty(globalThis, 'navigator', {
      value: { maxTouchPoints: 5 },
      configurable: true,
    });

    try {
      const events: Array<[string, boolean]> = [];
      const toggleText = vi.fn();
      const overlay = new TouchGamepadOverlay(container, 'auto', {
        sendKey: (code, down) => events.push([code, down]),
        toggleTextInput: toggleText,
      });

      // Utility strip sits top-left (clear of right-side HUD), has ENTER + console (~), and no cryptic OK button
      expect(capturedHtml).toContain('top-2.5 left-2.5');
      expect(capturedHtml).toContain('ENTER');
      expect(capturedHtml).toContain('data-touch-key="Backquote"');
      expect(capturedHtml).not.toMatch(/>\s*OK\s*</);
      // Responsive laptop-friendly touch targets (w-36 on phone -> lg:w-56 on touchscreen laptop)
      expect(capturedHtml).toContain('w-36 h-36');
      expect(capturedHtml).toContain('lg:w-56 lg:h-56');
      expect(capturedHtml).toContain('lg:w-28 lg:h-24');
      expect(capturedHtml).toContain('data-touch-key="VK_FIRE"');
      expect(capturedHtml).toContain('data-touch-key="VK_JUMP"');
      expect(capturedHtml).toContain('data-touch-key="VK_OPEN"');
      expect(capturedHtml).toContain('data-touch-key="VK_NEXT"');

      // Touch size multiplier scales all clusters cleanly from their corners
      overlay.setSize('lg');
      expect(dpadEl.style.transform).toBe('scale(1.25)');
      expect(actionClusterEl.style.transform).toBe('scale(1.25)');
      expect(utilityBarEl.style.transform).toBe('scale(1.25)');
      overlay.setSize('sm');
      expect(dpadEl.style.transform).toBe('scale(0.85)');
      overlay.setSize('md');
      expect(dpadEl.style.transform).toBe('');

      // Long-press contextmenu is suppressed so holding FIRE/JUMP/D-Pad on Windows touchscreens never breaks
      const ctxPrevent = vi.fn();
      container.dispatch('contextmenu', { preventDefault: ctxPrevent });
      expect(ctxPrevent).toHaveBeenCalledTimes(1);

      // Hidden before engine starts, visible once running on touch device
      expect(container.classList.contains('hidden')).toBe(true);
      overlay.setEngineRunning(true);
      expect(container.classList.contains('hidden')).toBe(false);

      // Slide finger right then up-right on D-Pad (center is 50,50)
      dpadEl.dispatch('pointerdown', { pointerId: 1, clientX: 90, clientY: 50 });
      expect(events).toEqual([['VK_RIGHT', true]]);
      dpadEl.dispatch('pointermove', { pointerId: 1, clientX: 90, clientY: 10 });
      expect(events).toEqual([['VK_RIGHT', true], ['VK_UP', true]]);

      // Press FIRE simultaneously with second finger
      const fireBtn = keyBtns.find((b) => b.dataset.touchKey === 'VK_FIRE')!;
      fireBtn.dispatch('pointerdown', { pointerId: 2 });
      expect(events.at(-1)).toEqual(['VK_FIRE', true]);

      // Opening drawer hides overlay and releases all held keys automatically
      overlay.setDrawerOpen(true);
      expect(container.classList.contains('hidden')).toBe(true);
      const releaseTail = events.slice(-3);
      expect(releaseTail).toContainEqual(['VK_RIGHT', false]);
      expect(releaseTail).toContainEqual(['VK_UP', false]);
      expect(releaseTail).toContainEqual(['VK_FIRE', false]);

      // KEYB triggers text input callback
      kbdBtn.dispatch('pointerdown', {});
      expect(toggleText).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as any).window = prevWin;
      (globalThis as any).document = prevDoc;
      if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    }
  });

  it('prevents touchscreen laptops from auto-hijacking physical keyboard console input', () => {
    const makeEl = () => {
      const listeners = new Map<string, Array<(e: any) => void>>();
      const classes = new Set<string>();
      const el: any = {
        dataset: {},
        style: {},
        classList: {
          add: (...c: string[]) => c.forEach((x) => classes.add(x)),
          remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
          toggle: (c: string, force?: boolean) => {
            if (force === undefined) classes.has(c) ? classes.delete(c) : classes.add(c);
            else if (force) classes.add(c);
            else classes.delete(c);
          },
          contains: (c: string) => classes.has(c),
        },
        addEventListener: (ev: string, fn: (e: any) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        dispatch: (ev: string, payload: any = {}) => {
          for (const fn of listeners.get(ev) ?? []) fn({ preventDefault: vi.fn(), ...payload });
        },
        contains: () => false,
        setPointerCapture: vi.fn(),
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
        querySelector: (sel: string): any => el._bySel?.[sel] ?? null,
        querySelectorAll: (sel: string): any[] => el._allBySel?.[sel] ?? [],
      };
      return el;
    };

    const dpadEl = makeEl();
    dpadEl._allBySel = { '.dpad-cell': [] };
    const tildeBtn = makeEl();
    tildeBtn.dataset.touchKey = 'Backquote';
    tildeBtn.dataset.primary = '0';
    const container = makeEl();
    container._bySel = {
      '#touch-utility-bar': makeEl(),
      '#touch-dpad': dpadEl,
      '#touch-action-cluster': makeEl(),
      '#touch-btn-kbd': makeEl(),
    };
    container._allBySel = { '.touch-key-btn': [tildeBtn] };

    const prevWin = (globalThis as any).window;
    const prevDoc = (globalThis as any).document;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const winListeners = new Map<string, Array<(e: any) => void>>();

    // Touchscreen laptop: primary pointer is fine (trackpad/mouse), maxTouchPoints = 10
    (globalThis as any).window = {
      matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
      addEventListener: (ev: string, fn: (e: any) => void) => {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
    };
    (globalThis as any).document = { hidden: false, addEventListener: vi.fn() };
    Object.defineProperty(globalThis, 'navigator', {
      value: { maxTouchPoints: 10 },
      configurable: true,
    });

    try {
      const overlay = new TouchGamepadOverlay(container, 'auto', {
        sendKey: vi.fn(),
        toggleTextInput: vi.fn(),
      });
      overlay.setEngineRunning(true);

      // Before touching the screen on a hybrid laptop, touch overlay stays out of the way
      expect(overlay.shouldBeVisible()).toBe(false);
      expect(overlay.shouldAutoOpenVirtualKeyboard()).toBe(false);

      // Touching the screen reveals touch controls and marks touch as latest input
      for (const fn of winListeners.get('pointerdown') ?? []) {
        fn({ pointerType: 'touch', target: null });
      }
      expect(overlay.shouldBeVisible()).toBe(true);
      expect(overlay.shouldAutoOpenVirtualKeyboard()).toBe(true);

      // Pressing '~' on the physical laptop keyboard clears touch-keyboard auto-open
      // so the console never hijacks focus into a mobile input bar
      for (const fn of winListeners.get('keydown') ?? []) {
        fn({ code: 'Backquote', target: { id: 'd2df-canvas' } });
      }
      expect(overlay.shouldAutoOpenVirtualKeyboard()).toBe(false);

      // Tapping the on-screen '~' button re-enables virtual keyboard auto-open for touch console use
      tildeBtn.dispatch('pointerdown', { pointerId: 7, pointerType: 'touch' });
      expect(overlay.shouldAutoOpenVirtualKeyboard()).toBe(true);
    } finally {
      (globalThis as any).window = prevWin;
      (globalThis as any).document = prevDoc;
      if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    }
  });

  it('streams direct live characters, Backspace, and console helper keys without an OK button', () => {
    const makeEl = () => {
      const listeners = new Map<string, Array<(e: any) => void>>();
      const classes = new Set<string>(['hidden']);
      const el: any = {
        value: '',
        dataset: {},
        focus: vi.fn(),
        blur: vi.fn(),
        setSelectionRange: vi.fn(),
        classList: {
          add: (...c: string[]) => c.forEach((x) => classes.add(x)),
          remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
          contains: (c: string) => classes.has(c),
        },
        addEventListener: (ev: string, fn: (e: any) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        dispatch: (ev: string, payload: any = {}) => {
          const evObj = { preventDefault: vi.fn(), ...payload };
          for (const fn of listeners.get(ev) ?? []) fn(evObj);
          return evObj;
        },
        querySelector: (sel: string): any => el._bySel?.[sel] ?? null,
        querySelectorAll: (sel: string): any[] => el._allBySel?.[sel] ?? [],
      };
      return el;
    };

    const tabBtn = makeEl();
    tabBtn.dataset.kbdKey = 'Tab';
    const upBtn = makeEl();
    upBtn.dataset.kbdKey = 'ArrowUp';
    const enterBtn = makeEl();
    enterBtn.dataset.kbdKey = 'Enter';
    const closeBtn = makeEl();
    const wrapEl = makeEl();
    wrapEl._bySel = { '#mobile-text-close': closeBtn };
    wrapEl._allBySel = { '[data-kbd-key]': [tabBtn, upBtn, enterBtn] };
    const inputEl = makeEl();

    const keys: Array<[string, boolean]> = [];
    const texts: string[] = [];
    const visEvents: boolean[] = [];

    const kbd = new LiveTouchKeyboardController(wrapEl, inputEl, {
      sendKey: (code, down) => keys.push([code, down]),
      sendText: (t) => texts.push(t),
      onVisibilityChange: (v) => visEvents.push(v),
    });

    kbd.open();
    expect(kbd.isVisible()).toBe(true);
    expect(wrapEl.classList.contains('hidden')).toBe(false);
    expect(inputEl.focus).toHaveBeenCalledTimes(1);
    expect(inputEl.value).toBe('\u200B');

    // Live character typing streams immediately without any OK button
    inputEl.value = '\u200Bgod';
    inputEl.dispatch('input', { inputType: 'insertText' });
    expect(texts).toEqual(['god']);
    expect(inputEl.value).toBe('\u200B');

    // Soft-keyboard Backspace deletes sentinel -> sends Backspace down/up immediately
    inputEl.value = '';
    inputEl.dispatch('input', { inputType: 'deleteContentBackward' });
    expect(keys.slice(-2)).toEqual([['Backspace', true], ['Backspace', false]]);
    expect(inputEl.value).toBe('\u200B');

    // Console helper buttons keep OSK focused & stay open after Enter
    const tabEv = tabBtn.dispatch('pointerdown');
    expect(tabEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(keys.slice(-2)).toEqual([['Tab', true], ['Tab', false]]);

    upBtn.dispatch('pointerdown');
    expect(keys.slice(-2)).toEqual([['ArrowUp', true], ['ArrowUp', false]]);

    enterBtn.dispatch('pointerdown');
    expect(keys.slice(-2)).toEqual([['Enter', true], ['Enter', false]]);
    expect(kbd.isVisible()).toBe(true);

    // Hardware keydown Backquote & Escape behavior
    inputEl.dispatch('keydown', { code: 'Backquote', key: '`' });
    expect(keys.slice(-2)).toEqual([['Backquote', true], ['Backquote', false]]);

    // IME composition suppresses direct key forwarding until composition completes
    const keysBeforeIme = keys.length;
    inputEl.dispatch('compositionstart');
    inputEl.dispatch('keydown', { code: 'Enter', key: 'Enter' });
    expect(keys.length).toBe(keysBeforeIme);
    inputEl.dispatch('compositionend');
    inputEl.dispatch('keydown', { code: 'Enter', key: 'Enter', isComposing: true });
    expect(keys.length).toBe(keysBeforeIme);

    // Blur to a control inside wrapEl keeps the keyboard bar open
    wrapEl.contains = (node: unknown) => node === tabBtn;
    inputEl.dispatch('blur', { relatedTarget: tabBtn });
    expect(kbd.isVisible()).toBe(true);

    // Blur outside wrapEl closes the bar and notifies visibility change
    inputEl.dispatch('blur', { relatedTarget: null });
    expect(kbd.isVisible()).toBe(false);
    expect(wrapEl.classList.contains('hidden')).toBe(true);
    expect(visEvents).toEqual([true, false]);

    // Re-open and confirm Escape closes cleanly
    kbd.open();
    inputEl.dispatch('keydown', { code: 'Escape', key: 'Escape' });
    expect(kbd.isVisible()).toBe(false);
    expect(wrapEl.classList.contains('hidden')).toBe(true);
    expect(visEvents).toEqual([true, false, true, false]);
  });

});
