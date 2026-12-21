// Web Audio API host driver for d2df_web.snd_* imports
// Supports WAV/OGG/MP3 via decodeAudioData + XM/MOD/S3M/IT tracker music via @audio/decode-mod (libopenmpt WASM)

type DecodeModFn = typeof import('@audio/decode-mod').default;
let cachedDecodeMod: Promise<DecodeModFn> | null = null;
function loadDecodeMod(): Promise<DecodeModFn> {
  if (!cachedDecodeMod) {
    cachedDecodeMod = import('@audio/decode-mod').then((m) => m.default);
  }
  return cachedDecodeMod;
}

interface LoadedSound {
  id: number;
  isMusic: boolean;
  loops: boolean;
  buffer: AudioBuffer | null;
  decoding: Promise<AudioBuffer | null> | null;
  failed: boolean;
}

interface ActiveChannel {
  handle: number;
  soundId: number;
  isMusic: boolean;
  loops: boolean;
  volume: number;
  pan: number;
  muted: boolean;
  paused: boolean;
  playing: boolean;
  offsetSec: number;
  startedAtCtxTime: number;
  source: AudioBufferSourceNode | null;
  gainNode: GainNode | null;
  panNode: StereoPannerNode | null;
  pendingPlay: boolean;
}

function isTrackerModule(data: Uint8Array): boolean {
  if (data.byteLength < 48) return false;
  // XM: "Extended Module:"
  if (
    data[0] === 0x45 &&
    data[1] === 0x78 &&
    data[2] === 0x74 &&
    data[3] === 0x65 &&
    data[4] === 0x6e &&
    data[5] === 0x64 &&
    data[6] === 0x65 &&
    data[7] === 0x64
  ) {
    return true;
  }
  // IT: "IMPM"
  if (data[0] === 0x49 && data[1] === 0x4d && data[2] === 0x50 && data[3] === 0x4d) {
    return true;
  }
  // S3M: "SCRM" at offset 44
  if (data[44] === 0x53 && data[45] === 0x43 && data[46] === 0x52 && data[47] === 0x4d) {
    return true;
  }
  // ProTracker MOD magic at offset 1080
  if (data.byteLength >= 1084) {
    const tag = String.fromCharCode(data[1080], data[1081], data[1082], data[1083]);
    if (
      tag === 'M.K.' ||
      tag === 'M!K!' ||
      tag === 'FLT4' ||
      tag === 'FLT8' ||
      tag === '4CHN' ||
      tag === '6CHN' ||
      tag === '8CHN' ||
      tag === '16CH' ||
      tag === '32CH'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Doom2DF Pascal sound backends pass pan in [-1..1] where 0.0 is center,
 * -1.0 is hard-left, and +1.0 is hard-right (matching AL_POSITION.x / g_sound.pas).
 */
export function doomPanToWebAudio(pan: number): number {
  if (!Number.isFinite(pan)) return 0;
  return Math.max(-1, Math.min(1, pan));
}

export class WebAudioHost {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private memory: WebAssembly.Memory | null = null;
  private noOutput = false;
  private userMasterVolume = 1.0;
  private userMuted = false;
  private engineMuted = false;

  private sounds = new Map<number, LoadedSound>();
  private channels = new Map<number, ActiveChannel>();
  private nextChanHandle = 1;

  setMemory(memory: WebAssembly.Memory): void {
    this.memory = memory;
  }

  unlock(): void {
    if (!this.ctx && !this.noOutput) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
        this.masterGain = this.ctx.createGain();
        this.masterGain.connect(this.ctx.destination);
        this.applyMasterGain();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
  }

  setUserVolume(vol: number): void {
    this.userMasterVolume = Math.max(0, Math.min(1, vol));
    this.applyMasterGain();
  }

  setUserMuted(muted: boolean): void {
    this.userMuted = muted;
    this.applyMasterGain();
  }

  private applyMasterGain(): void {
    if (!this.masterGain || !this.ctx) return;
    const effective = this.userMuted || this.engineMuted ? 0 : this.userMasterVolume;
    this.masterGain.gain.setValueAtTime(effective, this.ctx.currentTime);
  }

  private async decodeBytes(copy: Uint8Array, isMusic: boolean): Promise<AudioBuffer | null> {
    if (!this.ctx) return null;
    const ctx = this.ctx;

    const tryMod = async (): Promise<AudioBuffer | null> => {
      try {
        const decodeMod = await loadDecodeMod();
        const rendered = await decodeMod(copy, {
          sampleRate: ctx.sampleRate,
          channels: 2,
          interpolation: 4,
        });
        if (!rendered || !rendered.channelData || rendered.channelData.length === 0) return null;
        const frames = rendered.channelData[0].length;
        if (frames <= 0) return null;
        const buf = ctx.createBuffer(rendered.channelData.length, frames, rendered.sampleRate);
        for (let ch = 0; ch < rendered.channelData.length; ch++) {
          buf.getChannelData(ch).set(rendered.channelData[ch]);
        }
        return buf;
      } catch {
        return null;
      }
    };

    if (isTrackerModule(copy)) {
      return await tryMod();
    }

    try {
      const ab = new ArrayBuffer(copy.byteLength);
      new Uint8Array(ab).set(copy);
      return await ctx.decodeAudioData(ab);
    } catch {
      // Fallback: some tracker formats (e.g. 15-sample MOD / STM / UMX) have no standard 4-byte header
      if (isMusic) {
        return await tryMod();
      }
      return null;
    }
  }

  private startChannelPlayback(ch: ActiveChannel, buffer: AudioBuffer): void {
    if (!this.ctx || !this.masterGain || !ch.playing || ch.paused) return;

    this.detachSource(ch);

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = ch.loops;

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(ch.muted ? 0 : Math.max(0, Math.min(2, ch.volume)), this.ctx.currentTime);

    let lastNode: AudioNode = gain;
    let panNode: StereoPannerNode | null = null;
    if (typeof this.ctx.createStereoPanner === 'function') {
      panNode = this.ctx.createStereoPanner();
      const waPan = doomPanToWebAudio(ch.pan);
      panNode.pan.setValueAtTime(waPan, this.ctx.currentTime);
      gain.connect(panNode);
      lastNode = panNode;
    }
    src.connect(gain);
    lastNode.connect(this.masterGain);

    const dur = buffer.duration;
    let offset = ch.offsetSec;
    if (dur > 0) {
      offset = ch.loops ? offset % dur : Math.min(offset, Math.max(0, dur - 0.001));
    } else {
      offset = 0;
    }

    ch.source = src;
    ch.gainNode = gain;
    ch.panNode = panNode;
    ch.pendingPlay = false;
    ch.startedAtCtxTime = this.ctx.currentTime - offset;

    src.onended = () => {
      if (ch.source === src) {
        ch.source = null;
        if (!ch.paused && !ch.loops) {
          ch.playing = false;
          this.channels.delete(ch.handle);
        }
      }
    };

    try {
      src.start(0, offset);
    } catch {
      ch.playing = false;
      this.channels.delete(ch.handle);
    }
  }

  private detachSource(ch: ActiveChannel): void {
    if (ch.source) {
      const s = ch.source;
      ch.source = null;
      s.onended = null;
      try {
        s.stop();
      } catch {
        // already stopped
      }
      try {
        s.disconnect();
      } catch {
        // ignore
      }
    }
    if (ch.gainNode) {
      try {
        ch.gainNode.disconnect();
      } catch {
        // ignore
      }
      ch.gainNode = null;
    }
    if (ch.panNode) {
      try {
        ch.panNode.disconnect();
      } catch {
        // ignore
      }
      ch.panNode = null;
    }
  }

  private currentPosSec(ch: ActiveChannel): number {
    if (!ch.playing) return 0;
    if (ch.paused || ch.pendingPlay || !this.ctx) return ch.offsetSec;
    const elapsed = Math.max(0, this.ctx.currentTime - ch.startedAtCtxTime);
    const snd = this.sounds.get(ch.soundId);
    if (snd?.buffer && snd.buffer.duration > 0 && ch.loops) {
      return elapsed % snd.buffer.duration;
    }
    return elapsed;
  }

  release(): void {
    for (const ch of this.channels.values()) {
      this.detachSource(ch);
    }
    this.channels.clear();
    this.sounds.clear();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
      this.masterGain = null;
    }
  }

  createImports(): Record<string, WebAssembly.ImportValue> {
    return {
      snd_init: (noOutput: number): number => {
        this.noOutput = noOutput !== 0;
        if (!this.noOutput) {
          this.unlock();
        }
        return 1;
      },

      snd_release: () => {
        this.release();
      },

      snd_update: () => {
        // Channels self-clean via onended; nothing heavy needed per frame
      },

      snd_load_mem: (id: number, ptr: number, len: number, isMusic: number, loop: number): number => {
        if (!this.memory || ptr === 0 || len <= 0) return 0;
        if (this.noOutput) {
          this.sounds.set(id, {
            id,
            isMusic: isMusic !== 0,
            loops: loop !== 0,
            buffer: null,
            decoding: null,
            failed: false,
          });
          return 1;
        }
        this.unlock();
        const mem = new Uint8Array(this.memory.buffer);
        const copy = new Uint8Array(len);
        copy.set(mem.subarray(ptr, ptr + len));

        const rec: LoadedSound = {
          id,
          isMusic: isMusic !== 0,
          loops: loop !== 0,
          buffer: null,
          decoding: null,
          failed: false,
        };
        rec.decoding = this.decodeBytes(copy, rec.isMusic).then((buf) => {
          rec.decoding = null;
          if (this.sounds.get(id) !== rec) return null;
          if (buf) {
            rec.buffer = buf;
            // Kick off any channels waiting for this sound/music to finish decoding
            for (const ch of this.channels.values()) {
              if (ch.soundId === id && ch.pendingPlay && ch.playing && !ch.paused) {
                this.startChannelPlayback(ch, buf);
              }
            }
          } else {
            rec.failed = true;
            for (const [h, ch] of this.channels) {
              if (ch.soundId === id && ch.pendingPlay) {
                ch.playing = false;
                this.channels.delete(h);
              }
            }
          }
          return buf;
        });

        this.sounds.set(id, rec);
        return 1;
      },

      snd_delete: (id: number) => {
        for (const [h, ch] of this.channels) {
          if (ch.soundId === id) {
            this.detachSource(ch);
            this.channels.delete(h);
          }
        }
        this.sounds.delete(id);
      },

      snd_play: (id: number, pan: number, vol: number, startPosMs: number): number => {
        const snd = this.sounds.get(id);
        if (!snd || snd.failed) return -1;
        if (this.noOutput) return -1;

        this.unlock();
        const handle = this.nextChanHandle++;
        const ch: ActiveChannel = {
          handle,
          soundId: id,
          isMusic: snd.isMusic,
          loops: snd.loops,
          volume: vol,
          pan,
          muted: false,
          paused: false,
          playing: true,
          offsetSec: startPosMs / 1000,
          startedAtCtxTime: this.ctx?.currentTime ?? 0,
          source: null,
          gainNode: null,
          panNode: null,
          pendingPlay: true,
        };
        this.channels.set(handle, ch);

        if (snd.buffer) {
          this.startChannelPlayback(ch, snd.buffer);
        }
        return handle;
      },

      snd_stop: (handle: number) => {
        const ch = this.channels.get(handle);
        if (!ch) return;
        ch.playing = false;
        this.detachSource(ch);
        this.channels.delete(handle);
      },

      snd_pause: (handle: number, enable: number) => {
        const ch = this.channels.get(handle);
        if (!ch || !ch.playing) return;
        const wantPause = enable !== 0;
        if (wantPause === ch.paused) return;
        if (wantPause) {
          ch.offsetSec = this.currentPosSec(ch);
          ch.paused = true;
          this.detachSource(ch);
        } else {
          ch.paused = false;
          const snd = this.sounds.get(ch.soundId);
          if (snd?.buffer) {
            this.startChannelPlayback(ch, snd.buffer);
          } else {
            ch.pendingPlay = true;
          }
        }
      },

      snd_is_playing: (handle: number): number => {
        const ch = this.channels.get(handle);
        return ch && ch.playing ? 1 : 0;
      },

      snd_is_paused: (handle: number): number => {
        const ch = this.channels.get(handle);
        return ch && ch.paused ? 1 : 0;
      },

      snd_set_volume: (handle: number, vol: number) => {
        const ch = this.channels.get(handle);
        if (!ch) return;
        ch.volume = vol;
        if (ch.gainNode && this.ctx) {
          ch.gainNode.gain.setValueAtTime(ch.muted ? 0 : Math.max(0, Math.min(2, vol)), this.ctx.currentTime);
        }
      },

      snd_get_volume: (handle: number): number => {
        const ch = this.channels.get(handle);
        return ch ? ch.volume : 0;
      },

      snd_set_pan: (handle: number, pan: number) => {
        const ch = this.channels.get(handle);
        if (!ch) return;
        ch.pan = pan;
        if (ch.panNode && this.ctx) {
          ch.panNode.pan.setValueAtTime(doomPanToWebAudio(pan), this.ctx.currentTime);
        }
      },

      snd_get_pan: (handle: number): number => {
        const ch = this.channels.get(handle);
        return ch ? ch.pan : 0.0;
      },

      snd_get_pos: (handle: number): number => {
        const ch = this.channels.get(handle);
        if (!ch) return 0;
        return Math.floor(this.currentPosSec(ch) * 1000);
      },

      snd_set_pos: (handle: number, posMs: number) => {
        const ch = this.channels.get(handle);
        if (!ch || !ch.playing) return;
        ch.offsetSec = posMs / 1000;
        if (!ch.paused) {
          const snd = this.sounds.get(ch.soundId);
          if (snd?.buffer) {
            this.startChannelPlayback(ch, snd.buffer);
          }
        }
      },

      snd_modify_volumes: (soundMod: number, setMode: number) => {
        for (const ch of this.channels.values()) {
          const nextVol = setMode !== 0 ? soundMod : ch.volume * soundMod;
          ch.volume = nextVol;
          if (ch.gainNode && this.ctx) {
            ch.gainNode.gain.setValueAtTime(
              ch.muted ? 0 : Math.max(0, Math.min(2, nextVol)),
              this.ctx.currentTime
            );
          }
        }
      },

      snd_mute_all: (enable: number) => {
        this.engineMuted = enable !== 0;
        this.applyMasterGain();
      },

      snd_stop_all: () => {
        for (const ch of this.channels.values()) {
          ch.playing = false;
          this.detachSource(ch);
        }
        this.channels.clear();
      },
    };
  }
}
