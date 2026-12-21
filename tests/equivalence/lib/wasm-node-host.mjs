/**
 * Headless Node.js host for running the real production `build/wasm-web/Doom2DF.wasm`
 * (built with -dUSE_WEB -dUSE_WEBGL -dUSE_WEBAUDIO -dWASM + real libenet 1.3.18 + Asyncify)
 * in automated single-player and crossplay multiplayer equivalence tests.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ERRNO_SUCCESS = 0;
const ERRNO_BADF = 8;
const ERRNO_EXIST = 20;
const ERRNO_INVAL = 28;
const ERRNO_ISDIR = 31;
const ERRNO_NOENT = 44;
const ERRNO_NOTDIR = 54;
const ERRNO_NOTEMPTY = 55;

const FILETYPE_CHARACTER_DEVICE = 2;
const FILETYPE_DIRECTORY = 3;
const FILETYPE_REGULAR_FILE = 4;

const OFLAGS_CREAT = 1;
const OFLAGS_DIRECTORY = 2;
const OFLAGS_EXCL = 4;
const OFLAGS_TRUNC = 8;

const CP1251_EXTRA_ENC = {
  0x0401: 0xa8, 0x0451: 0xb8, 0x2116: 0xb9, 0x00ab: 0xab, 0x00bb: 0xbb,
  0x2013: 0x96, 0x2014: 0x97, 0x2026: 0x85, 0x0404: 0xaa, 0x0454: 0xba,
  0x0406: 0xb2, 0x0456: 0xb3, 0x0407: 0xaf, 0x0457: 0xbf, 0x040e: 0xa1, 0x045e: 0xa2,
};

const CP1251_HIGH_DEC = [
  0x0402,0x0403,0x201a,0x0453,0x201e,0x2026,0x2020,0x2021,0x20ac,0x2030,0x0409,0x2039,0x040a,0x040c,0x040b,0x040f,
  0x0452,0x2018,0x2019,0x201c,0x201d,0x2022,0x2013,0x2014,0x003f,0x2122,0x0459,0x203a,0x045a,0x045c,0x045b,0x045f,
  0x00a0,0x040e,0x045e,0x0408,0x00a4,0x0490,0x00a6,0x00a7,0x0401,0x00a9,0x0404,0x00ab,0x00ac,0x00ad,0x00ae,0x0407,
  0x00b0,0x00b1,0x0406,0x0456,0x0491,0x00b5,0x00b6,0x00b7,0x0451,0x2116,0x0454,0x00bb,0x0458,0x0405,0x0455,0x0457,
];

export function encodeCp1251(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) out[i] = code;
    else if (code >= 0x0410 && code <= 0x044f) out[i] = code - 0x0410 + 0xc0;
    else out[i] = CP1251_EXTRA_ENC[code] ?? 0x3f;
  }
  return out;
}

export function decodeCp1251(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b < 0x80) out += String.fromCharCode(b);
    else if (b >= 0xc0) out += String.fromCharCode(0x0410 + (b - 0xc0));
    else out += String.fromCharCode(CP1251_HIGH_DEC[b - 0x80]);
  }
  return out;
}

export function ipv4ToBe(ip) {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    const n = Number(parts[i]);
    if (n < 0 || n > 255) return null;
    val |= (n & 0xff) << (i * 8);
  }
  return val >>> 0;
}

export function beToIpv4(be) {
  return `${be & 0xff}.${(be >>> 8) & 0xff}.${(be >>> 16) & 0xff}.${(be >>> 24) & 0xff}`;
}

class WasiExit extends Error {
  constructor(code) {
    super(`WASI proc_exit(${code})`);
    this.code = code;
  }
}

/**
 * Disk-backed WASI snapshot_preview1 shim rooted at `rootDir` (preopen fd 3 = "/").
 * Case-insensitive fallback lookup mirrors Doom2DF's browser WasiVfs & native WAD lookup.
 */
class NodeWasiFs {
  constructor(rootDir, args, env, onLog) {
    this.rootDir = path.resolve(rootDir);
    this.args = args;
    this.env = env;
    this.onLog = onLog;
    this.memory = null;
    this.nextFd = 4;
    this.fds = new Map();
    this.fds.set(3, { type: 'dir', rel: '', abs: this.rootDir, isPreopen: true });
    this.lineBuf = { stdout: '', stderr: '' };
  }

  setMemory(mem) {
    this.memory = mem;
  }

  resolveSafe(baseRel, relInput) {
    const raw = (relInput || '').replace(/\\/g, '/');
    const combined = raw.startsWith('/') ? raw : `${baseRel}/${raw}`;
    const parts = [];
    for (const seg of combined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length === 0) return null;
        parts.pop();
      } else {
        parts.push(seg);
      }
    }
    const rel = parts.join('/');
    let abs = path.join(this.rootDir, rel);
    if (!fs.existsSync(abs) && parts.length > 0) {
      // Case-insensitive walk matching Doom2DF browser VFS
      let cur = this.rootDir;
      let ok = true;
      for (const seg of parts) {
        const direct = path.join(cur, seg);
        if (fs.existsSync(direct)) {
          cur = direct;
          continue;
        }
        try {
          const entries = fs.readdirSync(cur);
          const match = entries.find((e) => e.toLowerCase() === seg.toLowerCase());
          if (!match) {
            ok = false;
            break;
          }
          cur = path.join(cur, match);
        } catch {
          ok = false;
          break;
        }
      }
      if (ok) abs = cur;
    }
    return { rel, abs };
  }

  flushStream(stream, chunkBytes) {
    const text = decodeCp1251(chunkBytes);
    this.lineBuf[stream] += text;
    let idx;
    while ((idx = this.lineBuf[stream].indexOf('\n')) !== -1) {
      const line = this.lineBuf[stream].slice(0, idx).replace(/\r$/, '');
      this.lineBuf[stream] = this.lineBuf[stream].slice(idx + 1);
      this.onLog(stream, line);
    }
  }

  flushRemaining() {
    for (const s of ['stdout', 'stderr']) {
      if (this.lineBuf[s].length > 0) {
        this.onLog(s, this.lineBuf[s].replace(/\r$/, ''));
        this.lineBuf[s] = '';
      }
    }
  }

  createImports() {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const dv = () => new DataView(this.memory.buffer);
    const u8 = () => new Uint8Array(this.memory.buffer);

    const writeFilestat = (bufPtr, st) => {
      const view = dv();
      const ft = st.isDirectory() ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE;
      view.setBigUint64(bufPtr + 0, 1n, true);
      view.setBigUint64(bufPtr + 8, BigInt(st.ino || 1), true);
      view.setUint8(bufPtr + 16, ft);
      view.setBigUint64(bufPtr + 24, 1n, true);
      view.setBigUint64(bufPtr + 32, BigInt(st.size || 0), true);
      const ns = BigInt(Math.floor(st.mtimeMs || Date.now())) * 1000000n;
      view.setBigUint64(bufPtr + 40, ns, true);
      view.setBigUint64(bufPtr + 48, ns, true);
      view.setBigUint64(bufPtr + 56, ns, true);
    };

    const mapFsErr = (err) => {
      const code = err?.code;
      if (code === 'ENOENT') return ERRNO_NOENT;
      if (code === 'EEXIST') return ERRNO_EXIST;
      if (code === 'EISDIR') return ERRNO_ISDIR;
      if (code === 'ENOTDIR') return ERRNO_NOTDIR;
      if (code === 'ENOTEMPTY') return ERRNO_NOTEMPTY;
      return ERRNO_INVAL;
    };

    return {
      args_sizes_get: (argcPtr, argvBufSizePtr) => {
        const view = dv();
        let total = 0;
        for (const a of this.args) total += enc.encode(a).length + 1;
        view.setUint32(argcPtr, this.args.length, true);
        view.setUint32(argvBufSizePtr, total, true);
        return ERRNO_SUCCESS;
      },
      args_get: (argvPtr, argvBufPtr) => {
        const view = dv();
        const mem = u8();
        let cur = argvBufPtr;
        for (let i = 0; i < this.args.length; i++) {
          view.setUint32(argvPtr + i * 4, cur, true);
          const b = enc.encode(this.args[i]);
          mem.set(b, cur);
          mem[cur + b.length] = 0;
          cur += b.length + 1;
        }
        return ERRNO_SUCCESS;
      },
      environ_sizes_get: (cntPtr, bufSizePtr) => {
        const view = dv();
        let total = 0;
        for (const e of this.env) total += enc.encode(e).length + 1;
        view.setUint32(cntPtr, this.env.length, true);
        view.setUint32(bufSizePtr, total, true);
        return ERRNO_SUCCESS;
      },
      environ_get: (envPtr, envBufPtr) => {
        const view = dv();
        const mem = u8();
        let cur = envBufPtr;
        for (let i = 0; i < this.env.length; i++) {
          view.setUint32(envPtr + i * 4, cur, true);
          const b = enc.encode(this.env[i]);
          mem.set(b, cur);
          mem[cur + b.length] = 0;
          cur += b.length + 1;
        }
        return ERRNO_SUCCESS;
      },
      clock_time_get: (id, _prec, outPtr) => {
        const ns = id === 0
          ? BigInt(Date.now()) * 1000000n
          : process.hrtime.bigint();
        dv().setBigUint64(outPtr, ns, true);
        return ERRNO_SUCCESS;
      },
      random_get: (bufPtr, bufLen) => {
        const bytes = crypto.randomBytes(bufLen);
        u8().set(bytes, bufPtr);
        return ERRNO_SUCCESS;
      },
      proc_exit: (code) => {
        this.flushRemaining();
        throw new WasiExit(code);
      },
      fd_prestat_get: (fd, outPtr) => {
        const entry = this.fds.get(fd);
        if (!entry || !entry.isPreopen) return ERRNO_BADF;
        const view = dv();
        view.setUint8(outPtr, 0); // dir
        view.setUint32(outPtr + 4, 1, true); // "/"
        return ERRNO_SUCCESS;
      },
      fd_prestat_dir_name: (fd, pathPtr, pathLen) => {
        const entry = this.fds.get(fd);
        if (!entry || !entry.isPreopen) return ERRNO_BADF;
        if (pathLen < 1) return ERRNO_INVAL;
        u8()[pathPtr] = 0x2f; // '/'
        return ERRNO_SUCCESS;
      },
      fd_fdstat_get: (fd, outPtr) => {
        const view = dv();
        if (fd <= 2) {
          view.setUint8(outPtr, FILETYPE_CHARACTER_DEVICE);
          view.setUint16(outPtr + 2, 0, true);
          view.setBigUint64(outPtr + 8, 0xffffffffffffffffn, true);
          view.setBigUint64(outPtr + 16, 0xffffffffffffffffn, true);
          return ERRNO_SUCCESS;
        }
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        view.setUint8(outPtr, entry.type === 'dir' ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
        view.setUint16(outPtr + 2, 0, true);
        view.setBigUint64(outPtr + 8, 0xffffffffffffffffn, true);
        view.setBigUint64(outPtr + 16, 0xffffffffffffffffn, true);
        return ERRNO_SUCCESS;
      },
      fd_close: (fd) => {
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        if (entry.type === 'file' && entry.hostFd !== undefined) {
          try { fs.closeSync(entry.hostFd); } catch { /* ignore */ }
        }
        this.fds.delete(fd);
        return ERRNO_SUCCESS;
      },
      fd_write: (fd, iovsPtr, iovsLen, nwrittenPtr) => {
        const view = dv();
        const mem = u8();
        let total = 0;
        if (fd === 1 || fd === 2) {
          const stream = fd === 1 ? 'stdout' : 'stderr';
          for (let i = 0; i < iovsLen; i++) {
            const ptr = view.getUint32(iovsPtr + i * 8, true);
            const len = view.getUint32(iovsPtr + i * 8 + 4, true);
            if (len > 0) {
              this.flushStream(stream, mem.subarray(ptr, ptr + len));
              total += len;
            }
          }
          view.setUint32(nwrittenPtr, total, true);
          return ERRNO_SUCCESS;
        }
        const entry = this.fds.get(fd);
        if (!entry || entry.type !== 'file') return ERRNO_BADF;
        try {
          for (let i = 0; i < iovsLen; i++) {
            const ptr = view.getUint32(iovsPtr + i * 8, true);
            const len = view.getUint32(iovsPtr + i * 8 + 4, true);
            if (len > 0) {
              const written = fs.writeSync(entry.hostFd, mem.subarray(ptr, ptr + len), 0, len, entry.pos);
              entry.pos += written;
              total += written;
            }
          }
          view.setUint32(nwrittenPtr, total, true);
          return ERRNO_SUCCESS;
        } catch (err) {
          return mapFsErr(err);
        }
      },
      fd_read: (fd, iovsPtr, iovsLen, nreadPtr) => {
        const view = dv();
        const mem = u8();
        if (fd === 0) {
          view.setUint32(nreadPtr, 0, true);
          return ERRNO_SUCCESS;
        }
        const entry = this.fds.get(fd);
        if (!entry || entry.type !== 'file') return ERRNO_BADF;
        let total = 0;
        try {
          for (let i = 0; i < iovsLen; i++) {
            const ptr = view.getUint32(iovsPtr + i * 8, true);
            const len = view.getUint32(iovsPtr + i * 8 + 4, true);
            if (len > 0) {
              const n = fs.readSync(entry.hostFd, mem.subarray(ptr, ptr + len), 0, len, entry.pos);
              entry.pos += n;
              total += n;
              if (n < len) break;
            }
          }
          view.setUint32(nreadPtr, total, true);
          return ERRNO_SUCCESS;
        } catch (err) {
          return mapFsErr(err);
        }
      },
      fd_seek: (fd, offsetBig, whence, newOffsetPtr) => {
        const entry = this.fds.get(fd);
        if (!entry || entry.type !== 'file') return ERRNO_BADF;
        const off = Number(offsetBig);
        const st = fs.fstatSync(entry.hostFd);
        let next;
        if (whence === 0) next = off;
        else if (whence === 1) next = entry.pos + off;
        else if (whence === 2) next = st.size + off;
        else return ERRNO_INVAL;
        if (next < 0) return ERRNO_INVAL;
        entry.pos = next;
        dv().setBigUint64(newOffsetPtr, BigInt(next), true);
        return ERRNO_SUCCESS;
      },
      fd_filestat_set_size: (fd, sizeBig) => {
        const entry = this.fds.get(fd);
        if (!entry || entry.type !== 'file') return ERRNO_BADF;
        try {
          fs.ftruncateSync(entry.hostFd, Number(sizeBig));
          return ERRNO_SUCCESS;
        } catch (err) {
          return mapFsErr(err);
        }
      },
      fd_readdir: (fd, bufPtr, bufLen, cookieBig, bufUsedPtr) => {
        const entry = this.fds.get(fd);
        if (!entry || entry.type !== 'dir') return ERRNO_BADF;
        let names;
        try {
          names = fs.readdirSync(entry.abs).sort();
        } catch (err) {
          return mapFsErr(err);
        }
        const view = dv();
        const mem = u8();
        let used = 0;
        const startIdx = Number(cookieBig);
        for (let i = startIdx; i < names.length; i++) {
          const name = names[i];
          const nameBytes = enc.encode(name);
          const recLen = 24 + nameBytes.length;
          // Do not write truncated entries: when space runs out, zero the tail and return bufLen
          // so callers continue reading from the updated cookie.
          if (used + recLen > bufLen) {
            mem.fill(0, bufPtr + used, bufPtr + bufLen);
            used = bufLen;
            break;
          }
          let isDir = false;
          try { isDir = fs.statSync(path.join(entry.abs, name)).isDirectory(); } catch { /* ignore */ }
          view.setBigUint64(bufPtr + used + 0, BigInt(i + 1), true);
          view.setBigUint64(bufPtr + used + 8, BigInt(i + 100), true);
          view.setUint32(bufPtr + used + 16, nameBytes.length, true);
          view.setUint8(bufPtr + used + 20, isDir ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
          mem.set(nameBytes, bufPtr + used + 24);
          used += recLen;
          if (used >= bufLen) break;
        }
        view.setUint32(bufUsedPtr, used, true);
        return ERRNO_SUCCESS;
      },
      path_open: (dirfd, _dirflags, pathPtr, pathLen, oflags, rBase, _rInh, _fdflags, openedFdPtr) => {
        const dirEntry = this.fds.get(dirfd);
        if (!dirEntry || dirEntry.type !== 'dir') return ERRNO_BADF;
        const relPath = dec.decode(u8().subarray(pathPtr, pathPtr + pathLen));
        const resolved = this.resolveSafe(dirEntry.rel, relPath);
        if (!resolved) return ERRNO_NOENT;

        const wantDir = (oflags & OFLAGS_DIRECTORY) !== 0;
        const wantCreat = (oflags & OFLAGS_CREAT) !== 0;
        const wantExcl = (oflags & OFLAGS_EXCL) !== 0;
        const wantTrunc = (oflags & OFLAGS_TRUNC) !== 0;

        if (wantDir) {
          try {
            const st = fs.statSync(resolved.abs);
            if (!st.isDirectory()) return ERRNO_NOTDIR;
            if (wantCreat && wantExcl) return ERRNO_EXIST;
            const fd = this.nextFd++;
            this.fds.set(fd, { type: 'dir', rel: resolved.rel, abs: resolved.abs });
            dv().setUint32(openedFdPtr, fd, true);
            return ERRNO_SUCCESS;
          } catch (err) {
            return mapFsErr(err);
          }
        }

        // Derive POSIX open flags strictly from requested WASI rights (fd_read=1<<1, fd_write=1<<6).
        // Open atomically without an existsSync pre-check to avoid TOCTOU filesystem races.
        const rights = BigInt(rBase);
        const wantRead = (rights & (1n << 1n)) !== 0n;
        const wantWrite = (rights & (1n << 6n)) !== 0n || wantCreat || wantTrunc;
        let flags = fs.constants.O_RDONLY;
        if (wantRead && wantWrite) flags = fs.constants.O_RDWR;
        else if (wantWrite) flags = fs.constants.O_WRONLY;
        if (wantCreat) flags |= fs.constants.O_CREAT;
        if (wantExcl && wantCreat) flags |= fs.constants.O_EXCL;
        if (wantTrunc) flags |= fs.constants.O_TRUNC;
        const openAtomically = () => {
          try {
            return fs.openSync(resolved.abs, flags, 0o600);
          } catch (err) {
            // Only create missing parent directories after openSync fails with ENOENT and wantCreat is set.
            if (wantCreat && err && err.code === 'ENOENT') {
              fs.mkdirSync(path.dirname(resolved.abs), { recursive: true });
              return fs.openSync(resolved.abs, flags, 0o600);
            }
            throw err;
          }
        };
        try {
          const hostFd = openAtomically();
          const st = fs.fstatSync(hostFd);
          if (st.isDirectory()) {
            fs.closeSync(hostFd);
            if (wantCreat && wantExcl) return ERRNO_EXIST;
            if (wantWrite || wantTrunc) return ERRNO_ISDIR;
            const fd = this.nextFd++;
            this.fds.set(fd, { type: 'dir', rel: resolved.rel, abs: resolved.abs });
            dv().setUint32(openedFdPtr, fd, true);
            return ERRNO_SUCCESS;
          }
          const fd = this.nextFd++;
          this.fds.set(fd, { type: 'file', rel: resolved.rel, abs: resolved.abs, hostFd, pos: 0 });
          dv().setUint32(openedFdPtr, fd, true);
          return ERRNO_SUCCESS;
        } catch (err) {
          if (err && err.code === 'EISDIR') {
            if (wantCreat && wantExcl) return ERRNO_EXIST;
            if (wantWrite || wantTrunc) return ERRNO_ISDIR;
            const fd = this.nextFd++;
            this.fds.set(fd, { type: 'dir', rel: resolved.rel, abs: resolved.abs });
            dv().setUint32(openedFdPtr, fd, true);
            return ERRNO_SUCCESS;
          }
          return mapFsErr(err);
        }
      },
      path_filestat_get: (dirfd, _flags, pathPtr, pathLen, bufPtr) => {
        const dirEntry = this.fds.get(dirfd);
        if (!dirEntry || dirEntry.type !== 'dir') return ERRNO_BADF;
        const relPath = dec.decode(u8().subarray(pathPtr, pathPtr + pathLen));
        const resolved = this.resolveSafe(dirEntry.rel, relPath);
        if (!resolved || !fs.existsSync(resolved.abs)) return ERRNO_NOENT;
        try {
          writeFilestat(bufPtr, fs.statSync(resolved.abs));
          return ERRNO_SUCCESS;
        } catch (err) {
          return mapFsErr(err);
        }
      },
      path_create_directory: (dirfd, pathPtr, pathLen) => {
        const dirEntry = this.fds.get(dirfd);
        if (!dirEntry || dirEntry.type !== 'dir') return ERRNO_BADF;
        const relPath = dec.decode(u8().subarray(pathPtr, pathPtr + pathLen));
        const resolved = this.resolveSafe(dirEntry.rel, relPath);
        if (!resolved) return ERRNO_INVAL;
        try {
          fs.mkdirSync(resolved.abs, { recursive: true });
          return ERRNO_SUCCESS;
        } catch (err) {
          return mapFsErr(err);
        }
      },
      path_unlink_file: (dirfd, pathPtr, pathLen) => {
        const dirEntry = this.fds.get(dirfd);
        if (!dirEntry || dirEntry.type !== 'dir') return ERRNO_BADF;
        const relPath = dec.decode(u8().subarray(pathPtr, pathPtr + pathLen));
        const resolved = this.resolveSafe(dirEntry.rel, relPath);
        if (!resolved) return ERRNO_NOENT;
        try {
          fs.unlinkSync(resolved.abs);
          return ERRNO_SUCCESS;
        } catch (err) {
          return mapFsErr(err);
        }
      },
    };
  }

  closeAll() {
    for (const entry of this.fds.values()) {
      if (entry.type === 'file' && entry.hostFd !== undefined) {
        try { fs.closeSync(entry.hostFd); } catch { /* ignore */ }
      }
    }
    this.fds.clear();
  }
}

/**
 * Headless Doom2DF.wasm instance with Asyncify loop, virtual UDP socket router,
 * CP1251 console command injection, and live log assertions.
 */
export class WasmDoom2DFInstance {
  constructor(opts) {
    this.name = opts.name || 'wasm';
    this.wasmPath = opts.wasmPath;
    this.rootDir = opts.rootDir;
    this.args = opts.args || ['Doom2DF', '--rw-dir', '/', '--ro-dir', '/', '--con-stdout'];
    this.onUdpSend = opts.onUdpSend || null;
    this.resolveHost = opts.resolveHost || null;
    this.frameStepMs = opts.frameStepMs ?? 12;

    this.logs = [];
    this.logWaiters = [];
    this.cmdQueue = [];
    this.stopped = false;
    this.exitCode = null;
    this.error = null;
    this.memory = null;

    // Virtual UDP socket table (mirrors web/src/net/router.ts)
    this.sockets = new Map();
    this.nextEphemeralPort = 41000;
    this.wakeCancel = null;
    this.sleeping = false;
    this.startPerf = performance.now();
    this.runPromise = null;
    this.wasi = null;
  }

  queueCommand(cmd) {
    this.cmdQueue.push(cmd);
  }

  deliverUdp(srcIp, srcPort, dstPort, data) {
    if (!dstPort || dstPort <= 0 || dstPort > 65535) return false;
    const srcBe = ipv4ToBe(srcIp);
    if (srcBe === null) return false;
    const payload = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
    let delivered = false;
    for (const sock of this.sockets.values()) {
      if (sock.port === dstPort) {
        if (sock.rxQueue.length >= 256) sock.rxQueue.shift();
        sock.rxQueue.push({ srcBe, srcPort, data: payload });
        delivered = true;
      }
    }
    if (delivered && this.sleeping && this.wakeCancel) {
      this.wakeCancel();
    }
    return delivered;
  }

  getBoundPorts() {
    return Array.from(this.sockets.values()).map((s) => s.port).filter((p) => p > 0);
  }

  waitForLog(pattern, timeoutMs = 15000) {
    const re = pattern instanceof RegExp ? pattern : new RegExp(pattern);
    for (const line of this.logs) {
      if (re.test(line)) return Promise.resolve(line);
    }
    if (this.error) {
      return Promise.reject(new Error(`[${this.name}] WASM instance failed before matching ${re}: ${this.error}`));
    }
    if (this.exitCode !== null) {
      return Promise.reject(new Error(`[${this.name}] WASM exited (${this.exitCode}) before matching ${re}\nLast logs:\n${this.logs.slice(-25).join('\n')}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.logWaiters.indexOf(waiter);
        if (idx >= 0) this.logWaiters.splice(idx, 1);
        reject(new Error(`[${this.name}] Timeout (${timeoutMs}ms) waiting for ${re}\nLast logs:\n${this.logs.slice(-25).join('\n')}`));
      }, timeoutMs);
      const waiter = {
        re,
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.logWaiters.push(waiter);
    });
  }

  _rejectWaiters(reason) {
    while (this.logWaiters.length > 0) {
      const w = this.logWaiters.pop();
      w.reject(reason);
    }
  }

  _recordLog(stream, line) {
    const entry = line;
    this.logs.push(entry);
    for (let i = this.logWaiters.length - 1; i >= 0; i--) {
      if (this.logWaiters[i].re.test(entry)) {
        const w = this.logWaiters.splice(i, 1)[0];
        w.resolve(entry);
      }
    }
  }

  async start(compiledModule = null) {
    const mod = compiledModule || await WebAssembly.compile(fs.readFileSync(this.wasmPath));
    this.wasi = new NodeWasiFs(
      this.rootDir,
      this.args,
      ['HOME=/', 'LANG=C'],
      (stream, line) => this._recordLog(stream, line)
    );

    const STATE_NORMAL = 0;
    const STATE_UNWINDING = 1;
    const STATE_REWINDING = 2;
    let asyncState = STATE_NORMAL;
    let pendingYieldMs = -1;
    let exportsRef = null;
    let dataPtr = 0;
    let dataSize = 0;

    const allocSocketFd = () => {
      for (let fd = 1; fd < 1024; fd++) {
        if (!this.sockets.has(fd)) return fd;
      }
      return -1;
    };

    const readCString = (ptr) => {
      if (!this.memory || !ptr) return '';
      const mem = new Uint8Array(this.memory.buffer);
      let end = ptr;
      while (end < mem.length && mem[end] !== 0) end++;
      return new TextDecoder().decode(mem.subarray(ptr, end));
    };

    // Matches web/src/engine/webaudio.ts contract: returns 1 on success, 0 on failure.
    const d2dfWebImports = {
      // System & Asyncify
      sys_init: () => {},
      sys_final: () => {},
      sys_set_mode: () => {},
      sys_get_canvas_size: (wPtr, hPtr) => {
        const dv = new DataView(this.memory.buffer);
        if (wPtr) dv.setInt32(wPtr, 800, true);
        if (hPtr) dv.setInt32(hPtr, 600, true);
      },
      sys_get_ticks: () => performance.now() - this.startPerf,
      sys_poll_event: () => 0,
      sys_poll_cmd: (bufPtr, maxLen) => {
        if (!this.memory || !bufPtr || maxLen <= 1 || this.cmdQueue.length === 0) return 0;
        const next = this.cmdQueue.shift();
        const enc = encodeCp1251(next);
        const copyLen = Math.min(enc.byteLength, maxLen - 1);
        const mem = new Uint8Array(this.memory.buffer);
        mem.set(enc.subarray(0, copyLen), bufPtr);
        mem[bufPtr + copyLen] = 0;
        return copyLen;
      },
      sys_yield: (ms) => {
        if (asyncState === STATE_REWINDING) {
          exportsRef.asyncify_stop_rewind();
          asyncState = STATE_NORMAL;
          return;
        }
        const dv = new DataView(this.memory.buffer);
        dv.setUint32(dataPtr, dataPtr + 8, true);
        dv.setUint32(dataPtr + 4, dataPtr + dataSize, true);
        pendingYieldMs = ms;
        asyncState = STATE_UNWINDING;
        exportsRef.asyncify_start_unwind(dataPtr);
      },
      sys_set_title: () => {},
      sys_set_vsync: () => {},
      sys_show_keyboard: () => {},

      // Headless WebGL2 stubs (no GPU required)
      gl_init: () => 1,
      gl_quit: () => {},
      gl_exec: () => {},
      gl_tex_image_2d: () => {},
      gl_tex_sub_image_2d: () => {},
      gl_delete_texture: () => {},
      gl_delete_fbo: () => {},
      gl_delete_rbo: () => {},
      gl_fbo_tex2d: () => {},
      gl_fbo_rbo: () => {},
      gl_rbo_storage: () => {},
      gl_check_fbo: () => 0x8cd5, // GL_FRAMEBUFFER_COMPLETE
      gl_read_pixels: () => {},

      // Headless WebAudio stubs
      snd_init: () => 1,
      snd_release: () => {},
      snd_update: () => {},
      snd_load_mem: (_id, ptr, len) => (ptr > 0 && len > 0 ? 1 : 0),
      snd_delete: () => {},
      snd_play: () => 1,
      snd_stop: () => {},
      snd_stop_all: () => {},
      snd_pause: () => {},
      snd_is_playing: () => 0,
      snd_is_paused: () => 0,
      snd_set_volume: () => {},
      snd_get_volume: () => 1.0,
      snd_set_pan: () => {},
      snd_get_pan: () => 0.0,
      snd_set_pos: () => {},
      snd_get_pos: () => 0,
      snd_mute_all: () => {},
      snd_modify_volumes: () => {},

      // Real Virtual UDP Socket Layer (mirrors web/src/net/router.ts)
      net_socket_create: () => {
        const fd = allocSocketFd();
        if (fd < 0) return -1;
        this.sockets.set(fd, { fd, hostBe: 0, port: 0, rxQueue: [] });
        return fd;
      },
      net_socket_bind: (fd, hostBe, port) => {
        const sock = this.sockets.get(fd);
        if (!sock) return -1;
        sock.hostBe = hostBe >>> 0;
        sock.port = port === 0 ? this.nextEphemeralPort++ : (port & 0xffff);
        return 0;
      },
      net_socket_get_address: (fd, hostOutPtr, portOutPtr) => {
        const sock = this.sockets.get(fd);
        if (!sock) return -1;
        const dv = new DataView(this.memory.buffer);
        if (hostOutPtr) dv.setUint32(hostOutPtr, sock.hostBe >>> 0, true);
        if (portOutPtr) dv.setUint32(portOutPtr, sock.port >>> 0, true);
        return 0;
      },
      net_socket_destroy: (fd) => {
        return this.sockets.delete(fd) ? 0 : -1;
      },
      net_socket_send: (fd, dstHostBe, dstPort, dataPtrArg, len) => {
        const sock = this.sockets.get(fd);
        if (!sock) return -1;
        if (sock.port === 0) sock.port = this.nextEphemeralPort++;
        const payload = new Uint8Array(this.memory.buffer, dataPtrArg, len).slice();
        const dstIp = beToIpv4(dstHostBe >>> 0);
        if (this.onUdpSend) {
          this.onUdpSend(sock.port, dstIp, dstPort & 0xffff, payload);
        }
        return len;
      },
      net_socket_receive: (fd, srcHostOutPtr, srcPortOutPtr, bufPtr, maxLen) => {
        const sock = this.sockets.get(fd);
        if (!sock) return -1;
        if (sock.rxQueue.length === 0) return 0;
        const pkt = sock.rxQueue.shift();
        const copyLen = Math.min(pkt.data.byteLength, maxLen);
        new Uint8Array(this.memory.buffer, bufPtr, copyLen).set(pkt.data.subarray(0, copyLen));
        const dv = new DataView(this.memory.buffer);
        if (srcHostOutPtr) dv.setUint32(srcHostOutPtr, pkt.srcBe >>> 0, true);
        if (srcPortOutPtr) dv.setUint32(srcPortOutPtr, pkt.srcPort >>> 0, true);
        return copyLen;
      },
      net_socket_poll: (fd) => {
        const sock = this.sockets.get(fd);
        if (!sock) return -1;
        return 2 | (sock.rxQueue.length > 0 ? 1 : 0);
      },
      net_resolve_host: (namePtr, hostOutPtr) => {
        const host = readCString(namePtr).trim();
        let ip = ipv4ToBe(host);
        if (ip === null && host.toLowerCase() === 'localhost') ip = ipv4ToBe('127.0.0.1');
        if (ip === null && this.resolveHost) {
          const resolved = this.resolveHost(host);
          if (resolved) ip = ipv4ToBe(resolved);
        }
        if (ip === null) return -1;
        if (hostOutPtr) new DataView(this.memory.buffer).setUint32(hostOutPtr, ip >>> 0, true);
        return 0;
      },
    };

    const instance = await WebAssembly.instantiate(mod, {
      wasi_snapshot_preview1: this.wasi.createImports(),
      d2df_web: d2dfWebImports,
    });

    exportsRef = instance.exports;
    this.memory = exportsRef.memory;
    this.wasi.setMemory(this.memory);
    dataPtr = exportsRef.d2df_asyncify_buf_ptr();
    dataSize = exportsRef.d2df_asyncify_buf_size();

    const waitNext = (ms) => {
      if (this.stopped) return Promise.resolve();
      const delay = ms < 0 ? this.frameStepMs : Math.min(ms, 20);
      return new Promise((resolve) => {
        let done = false;
        this.sleeping = ms > 0;
        const finish = () => {
          if (done) return;
          done = true;
          this.sleeping = false;
          clearTimeout(timer);
          this.wakeCancel = null;
          resolve();
        };
        const timer = setTimeout(finish, delay);
        this.wakeCancel = finish;
      });
    };

    this.runPromise = (async () => {
      try {
        while (!this.stopped) {
          exportsRef._start();
          if (asyncState === STATE_UNWINDING) {
            exportsRef.asyncify_stop_unwind();
            const delayMs = pendingYieldMs;
            await waitNext(delayMs);
            if (this.stopped) break;
            asyncState = STATE_REWINDING;
            exportsRef.asyncify_start_rewind(dataPtr);
          } else {
            this.exitCode = 0;
            break;
          }
        }
      } catch (err) {
        if (err instanceof WasiExit) {
          this.exitCode = err.code;
        } else {
          this.error = err;
        }
      } finally {
        this.wasi.flushRemaining();
        this.wasi.closeAll();
        if (this.error) {
          this._rejectWaiters(new Error(`[${this.name}] WASM instance failed: ${this.error}`));
        } else if (this.exitCode !== null) {
          this._rejectWaiters(new Error(`[${this.name}] WASM exited (${this.exitCode}) while waiting for log\nLast logs:\n${this.logs.slice(-25).join('\n')}`));
        }
      }
    })();

    return this;
  }

  async stop(gracefulQuit = true, timeoutMs = 4000) {
    if (gracefulQuit && !this.stopped && this.exitCode === null) {
      this.queueCommand('quit');
      const deadline = Date.now() + timeoutMs;
      while (this.exitCode === null && !this.error && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    this.stopped = true;
    if (this.wakeCancel) this.wakeCancel();
    if (this.runPromise) await this.runPromise;
  }
}
