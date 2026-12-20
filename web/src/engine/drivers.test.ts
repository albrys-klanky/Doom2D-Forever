import { describe, expect, it, vi } from 'vitest';
import { InputHost, WEB_EV_BLUR, WEB_EV_KEYDOWN, WEB_EV_KEYUP, WEB_EV_RESIZE, WEB_EV_TEXT } from './input';
import { encodeCp1251, quoteConsoleArg } from './runtime';
import { WebAudioHost } from './webaudio';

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
