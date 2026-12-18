import { describe, expect, it, vi } from 'vitest';
import { InputHost, WEB_EV_BLUR, WEB_EV_KEYDOWN, WEB_EV_KEYUP, WEB_EV_TEXT } from './input';
import { encodeCp1251, quoteConsoleArg } from './runtime';
import { WebAudioHost } from './webaudio';

describe('Web Runtime Helpers (CP1251 & Console Argument Quoting)', () => {
  it('encodes ASCII and Russian Windows-1251 characters identically to Doom2DF', () => {
    // "Привет, Ёж!" -> C0..FF + A8 (Ё)
    const bytes = encodeCp1251('Привет, Ёж!');
    expect(Array.from(bytes)).toEqual([
      0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, // Привет
      0x2c, 0x20,                         // ", "
      0xa8, 0xe6, 0x21,                   // Ёж!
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
    expect(WEB_EV_BLUR).toBe(5);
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
});
