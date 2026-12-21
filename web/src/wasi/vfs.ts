// Full WASI preview1 (wasi_snapshot_preview1) in-memory VFS with IndexedDB persistence

const ERRNO_SUCCESS = 0;
const ERRNO_BADF = 8;
const ERRNO_EXIST = 20;
const ERRNO_INVAL = 28;
const ERRNO_ISDIR = 31;
const ERRNO_NOENT = 44;
const ERRNO_NOSYS = 52;
const ERRNO_NOTDIR = 54;
const ERRNO_NOTEMPTY = 55;

const FILETYPE_CHARACTER_DEVICE = 2;
const FILETYPE_DIRECTORY = 3;
const FILETYPE_REGULAR_FILE = 4;

const OFLAGS_CREAT = 1 << 0;
const OFLAGS_DIRECTORY = 1 << 1;
const OFLAGS_EXCL = 1 << 2;
const OFLAGS_TRUNC = 1 << 3;

const FDFLAGS_APPEND = 1 << 0;

const WHENCE_SET = 0;
const WHENCE_CUR = 1;
const WHENCE_END = 2;

const PREOPENTYPE_DIR = 0;

export class WasiExit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`WASI proc_exit(${code})`);
    this.code = code;
  }
}

interface VfsNode {
  kind: 'file' | 'dir';
  name: string;
  ino: bigint;
  mtimeNs: bigint;
  data?: Uint8Array;
  children?: Map<string, VfsNode>;
}

interface OpenFd {
  node: VfsNode;
  path: string;
  offset: number;
  isDir: boolean;
  preopenPath?: string;
  dirty?: boolean;
  fdflags: number;
}

export interface WasiCallbacks {
  onLog?: (stream: 'stdout' | 'stderr', line: string) => void;
  onPersistWrite?: (path: string, bytes: Uint8Array) => void;
  onPersistDelete?: (path: string) => void;
}

// CP1251 -> UTF-8 decoder for Doom2DF console output
const cp1251Decoder = (() => {
  try {
    return new TextDecoder('windows-1251');
  } catch {
    return new TextDecoder('utf-8');
  }
})();

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

export function normalizeVfsPath(p: string): string {
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return '/' + parts.join('/');
}

export function isDownloadedResourcePath(path: string): boolean {
  const p = normalizeVfsPath(path).toLowerCase();
  return p.startsWith('/maps/downloads/') || p.startsWith('/wads/downloads/');
}

export function shouldPersistPath(path: string): boolean {
  const p = normalizeVfsPath(path).toLowerCase();
  return (
    p === '/dfconfig.cfg' ||
    p.startsWith('/data/saves/') ||
    p.startsWith('/data/cache/') ||
    p.startsWith('/maps/downloads/') ||
    p.startsWith('/wads/downloads/') ||
    p.startsWith('/screenshots/') ||
    p.startsWith('/logs/')
  );
}

export class WasiVfs {
  private memory: WebAssembly.Memory | null = null;
  private nextIno = 2n;
  private root: VfsNode;
  private fds = new Map<number, OpenFd>();
  private nextFd = 4;
  private args: string[];
  private env: string[];
  private callbacks: WasiCallbacks;
  private stdoutBuf = '';
  private stderrBuf = '';

  constructor(args: string[], env: string[] = [], callbacks: WasiCallbacks = {}) {
    this.args = args;
    this.env = env;
    this.callbacks = callbacks;
    this.root = this.makeDir('');
    // Preopen fd 3 -> "/"
    this.fds.set(3, {
      node: this.root,
      path: '/',
      offset: 0,
      isDir: true,
      preopenPath: '/',
      fdflags: 0,
    });
    // Ensure standard Doom2DF directory hierarchy exists
    for (const dir of [
      '/data',
      '/data/models',
      '/data/saves',
      '/data/cache',
      '/wads',
      '/wads/downloads',
      '/maps',
      '/maps/downloads',
      '/maps/megawads',
      '/logs',
      '/screenshots',
    ]) {
      this.mkdirp(dir);
    }
  }

  setMemory(memory: WebAssembly.Memory): void {
    this.memory = memory;
  }

  private nowNs(): bigint {
    return BigInt(Date.now()) * 1_000_000n;
  }

  private makeDir(name: string): VfsNode {
    return {
      kind: 'dir',
      name,
      ino: this.nextIno++,
      mtimeNs: this.nowNs(),
      children: new Map(),
    };
  }

  private makeFile(name: string, data: Uint8Array): VfsNode {
    return {
      kind: 'file',
      name,
      ino: this.nextIno++,
      mtimeNs: this.nowNs(),
      data,
    };
  }

  private findChild(dir: VfsNode, name: string): VfsNode | undefined {
    if (!dir.children) return undefined;
    const exact = dir.children.get(name);
    if (exact) return exact;
    const lower = name.toLowerCase();
    for (const [k, v] of dir.children) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  }

  mkdirp(path: string): VfsNode {
    const norm = normalizeVfsPath(path);
    if (norm === '/') return this.root;
    let cur = this.root;
    for (const seg of norm.slice(1).split('/')) {
      let next = this.findChild(cur, seg);
      if (!next) {
        next = this.makeDir(seg);
        cur.children!.set(seg, next);
      }
      cur = next;
    }
    return cur;
  }

  writeFile(path: string, data: Uint8Array, triggerPersist = false): void {
    const norm = normalizeVfsPath(path);
    const idx = norm.lastIndexOf('/');
    const dirPath = idx <= 0 ? '/' : norm.slice(0, idx);
    const base = norm.slice(idx + 1);
    if (!base) return;
    const dir = this.mkdirp(dirPath);
    const existing = this.findChild(dir, base);
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    if (existing && existing.kind === 'file') {
      existing.data = copy;
      existing.mtimeNs = this.nowNs();
    } else {
      dir.children!.set(base, this.makeFile(base, copy));
    }
    if (triggerPersist && shouldPersistPath(norm)) {
      this.callbacks.onPersistWrite?.(norm, copy);
    }
  }

  readFile(path: string): Uint8Array | null {
    const node = this.resolvePath(this.root, path);
    if (!node || node.kind !== 'file' || !node.data) return null;
    return node.data;
  }

  deleteFile(path: string): boolean {
    const norm = normalizeVfsPath(path);
    const idx = norm.lastIndexOf('/');
    const dirPath = idx <= 0 ? '/' : norm.slice(0, idx);
    const base = norm.slice(idx + 1);
    const dir = this.resolvePath(this.root, dirPath);
    if (!dir || dir.kind !== 'dir' || !dir.children) return false;
    for (const k of Array.from(dir.children.keys())) {
      if (k.toLowerCase() === base.toLowerCase()) {
        dir.children.delete(k);
        return true;
      }
    }
    return false;
  }

  listFiles(prefix = '/'): Array<{ path: string; size: number }> {
    const results: Array<{ path: string; size: number }> = [];
    const normPrefix = normalizeVfsPath(prefix);
    const walk = (node: VfsNode, curPath: string) => {
      if (node.kind === 'file') {
        if (normPrefix === '/' || curPath.startsWith(normPrefix)) {
          results.push({ path: curPath, size: node.data?.byteLength ?? 0 });
        }
      } else if (node.children) {
        for (const child of node.children.values()) {
          const nextPath = curPath === '/' ? `/${child.name}` : `${curPath}/${child.name}`;
          walk(child, nextPath);
        }
      }
    };
    walk(this.root, '/');
    results.sort((a, b) => a.path.localeCompare(b.path));
    return results;
  }

  private resolvePath(base: VfsNode, relPath: string): VfsNode | null {
    const cleaned = relPath.replace(/\\/g, '/');
    let cur = cleaned.startsWith('/') ? this.root : base;
    for (const seg of cleaned.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        // Re-resolve from root for simplicity
        return this.resolvePath(this.root, normalizeVfsPath(cleaned));
      }
      if (cur.kind !== 'dir') return null;
      const next = this.findChild(cur, seg);
      if (!next) return null;
      cur = next;
    }
    return cur;
  }

  private resolveParentAndName(
    basePath: string,
    relPath: string
  ): { dir: VfsNode; name: string; fullPath: string } | null {
    const combined = relPath.startsWith('/') ? relPath : `${basePath}/${relPath}`;
    const norm = normalizeVfsPath(combined);
    if (norm === '/') return null;
    const idx = norm.lastIndexOf('/');
    const parentPath = idx <= 0 ? '/' : norm.slice(0, idx);
    const name = norm.slice(idx + 1);
    const dir = this.resolvePath(this.root, parentPath);
    if (!dir || dir.kind !== 'dir') return null;
    return { dir, name, fullPath: norm };
  }

  private view(): DataView {
    return new DataView(this.memory!.buffer);
  }

  private bytes(): Uint8Array {
    return new Uint8Array(this.memory!.buffer);
  }

  private readStr(ptr: number, len: number): string {
    return utf8Decoder.decode(this.bytes().subarray(ptr, ptr + len));
  }

  private writeFilestat(ptr: number, node: VfsNode): void {
    const dv = this.view();
    dv.setBigUint64(ptr + 0, 1n, true); // dev
    dv.setBigUint64(ptr + 8, node.ino, true); // ino
    dv.setUint8(ptr + 16, node.kind === 'dir' ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
    dv.setBigUint64(ptr + 24, 1n, true); // nlink
    dv.setBigUint64(ptr + 32, BigInt(node.kind === 'file' ? (node.data?.byteLength ?? 0) : 0), true); // size
    dv.setBigUint64(ptr + 40, node.mtimeNs, true); // atim
    dv.setBigUint64(ptr + 48, node.mtimeNs, true); // mtim
    dv.setBigUint64(ptr + 56, node.mtimeNs, true); // ctim
  }

  private emitConsole(stream: 'stdout' | 'stderr', chunk: Uint8Array): void {
    const text = cp1251Decoder.decode(chunk);
    if (stream === 'stdout') {
      this.stdoutBuf += text;
      const lines = this.stdoutBuf.split(/\r?\n/);
      this.stdoutBuf = lines.pop() ?? '';
      for (const l of lines) this.callbacks.onLog?.('stdout', l);
    } else {
      this.stderrBuf += text;
      const lines = this.stderrBuf.split(/\r?\n/);
      this.stderrBuf = lines.pop() ?? '';
      for (const l of lines) this.callbacks.onLog?.('stderr', l);
    }
  }

  createImports(): Record<string, WebAssembly.ImportValue> {
    return {
      args_sizes_get: (argcPtr: number, argvBufSizePtr: number): number => {
        const dv = this.view();
        dv.setUint32(argcPtr, this.args.length, true);
        let total = 0;
        for (const a of this.args) total += utf8Encoder.encode(a).byteLength + 1;
        dv.setUint32(argvBufSizePtr, total, true);
        return ERRNO_SUCCESS;
      },

      args_get: (argvPtr: number, argvBufPtr: number): number => {
        const dv = this.view();
        const mem = this.bytes();
        let bufPos = argvBufPtr;
        for (let i = 0; i < this.args.length; i++) {
          dv.setUint32(argvPtr + i * 4, bufPos, true);
          const encoded = utf8Encoder.encode(this.args[i]);
          mem.set(encoded, bufPos);
          mem[bufPos + encoded.byteLength] = 0;
          bufPos += encoded.byteLength + 1;
        }
        return ERRNO_SUCCESS;
      },

      environ_sizes_get: (countPtr: number, bufSizePtr: number): number => {
        const dv = this.view();
        dv.setUint32(countPtr, this.env.length, true);
        let total = 0;
        for (const e of this.env) total += utf8Encoder.encode(e).byteLength + 1;
        dv.setUint32(bufSizePtr, total, true);
        return ERRNO_SUCCESS;
      },

      environ_get: (envPtr: number, envBufPtr: number): number => {
        const dv = this.view();
        const mem = this.bytes();
        let bufPos = envBufPtr;
        for (let i = 0; i < this.env.length; i++) {
          dv.setUint32(envPtr + i * 4, bufPos, true);
          const encoded = utf8Encoder.encode(this.env[i]);
          mem.set(encoded, bufPos);
          mem[bufPos + encoded.byteLength] = 0;
          bufPos += encoded.byteLength + 1;
        }
        return ERRNO_SUCCESS;
      },

      clock_time_get: (clockId: number, _precision: bigint, timePtr: number): number => {
        const dv = this.view();
        if (clockId === 0) {
          // REALTIME
          dv.setBigUint64(timePtr, BigInt(Date.now()) * 1_000_000n, true);
        } else {
          // MONOTONIC / PROCESS / THREAD
          const ns = BigInt(Math.floor(performance.now() * 1_000_000));
          dv.setBigUint64(timePtr, ns, true);
        }
        return ERRNO_SUCCESS;
      },

      random_get: (bufPtr: number, bufLen: number): number => {
        const target = this.bytes().subarray(bufPtr, bufPtr + bufLen);
        if (bufLen <= 65536) {
          crypto.getRandomValues(target);
        } else {
          for (let off = 0; off < bufLen; off += 65536) {
            crypto.getRandomValues(target.subarray(off, Math.min(off + 65536, bufLen)));
          }
        }
        return ERRNO_SUCCESS;
      },

      proc_exit: (code: number): never => {
        throw new WasiExit(code);
      },

      fd_prestat_get: (fd: number, bufPtr: number): number => {
        const entry = this.fds.get(fd);
        if (!entry || entry.preopenPath === undefined) return ERRNO_BADF;
        const dv = this.view();
        dv.setUint8(bufPtr, PREOPENTYPE_DIR);
        dv.setUint32(bufPtr + 4, utf8Encoder.encode(entry.preopenPath).byteLength, true);
        return ERRNO_SUCCESS;
      },

      fd_prestat_dir_name: (fd: number, pathPtr: number, pathLen: number): number => {
        const entry = this.fds.get(fd);
        if (!entry || entry.preopenPath === undefined) return ERRNO_BADF;
        const enc = utf8Encoder.encode(entry.preopenPath);
        this.bytes().set(enc.subarray(0, pathLen), pathPtr);
        return ERRNO_SUCCESS;
      },

      fd_fdstat_get: (fd: number, statPtr: number): number => {
        const dv = this.view();
        if (fd <= 2) {
          dv.setUint8(statPtr + 0, FILETYPE_CHARACTER_DEVICE);
          dv.setUint16(statPtr + 2, 0, true);
          dv.setBigUint64(statPtr + 8, 0xffffffffffffffffn, true);
          dv.setBigUint64(statPtr + 16, 0xffffffffffffffffn, true);
          return ERRNO_SUCCESS;
        }
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        dv.setUint8(statPtr + 0, entry.isDir ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
        dv.setUint16(statPtr + 2, entry.fdflags, true);
        dv.setBigUint64(statPtr + 8, 0xffffffffffffffffn, true);
        dv.setBigUint64(statPtr + 16, 0xffffffffffffffffn, true);
        return ERRNO_SUCCESS;
      },

      fd_close: (fd: number): number => {
        if (fd <= 2) return ERRNO_SUCCESS;
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        if (entry.dirty && entry.node.kind === 'file' && entry.node.data && shouldPersistPath(entry.path)) {
          const copy = new Uint8Array(entry.node.data.byteLength);
          copy.set(entry.node.data);
          this.callbacks.onPersistWrite?.(entry.path, copy);
        }
        this.fds.delete(fd);
        return ERRNO_SUCCESS;
      },

      fd_read: (fd: number, iovsPtr: number, iovsLen: number, nreadPtr: number): number => {
        const dv = this.view();
        if (fd === 0) {
          dv.setUint32(nreadPtr, 0, true);
          return ERRNO_SUCCESS;
        }
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        if (entry.isDir) return ERRNO_ISDIR;
        const data = entry.node.data ?? new Uint8Array(0);
        const mem = this.bytes();
        let totalRead = 0;
        for (let i = 0; i < iovsLen; i++) {
          const bufPtr = dv.getUint32(iovsPtr + i * 8, true);
          const bufLen = dv.getUint32(iovsPtr + i * 8 + 4, true);
          const avail = Math.max(0, data.byteLength - entry.offset);
          const toCopy = Math.min(bufLen, avail);
          if (toCopy > 0) {
            mem.set(data.subarray(entry.offset, entry.offset + toCopy), bufPtr);
            entry.offset += toCopy;
            totalRead += toCopy;
          }
          if (toCopy < bufLen) break;
        }
        dv.setUint32(nreadPtr, totalRead, true);
        return ERRNO_SUCCESS;
      },

      fd_write: (fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number => {
        const dv = this.view();
        const mem = this.bytes();
        if (fd === 1 || fd === 2) {
          let total = 0;
          for (let i = 0; i < iovsLen; i++) {
            const bufPtr = dv.getUint32(iovsPtr + i * 8, true);
            const bufLen = dv.getUint32(iovsPtr + i * 8 + 4, true);
            if (bufLen > 0) {
              this.emitConsole(fd === 1 ? 'stdout' : 'stderr', mem.subarray(bufPtr, bufPtr + bufLen));
              total += bufLen;
            }
          }
          dv.setUint32(nwrittenPtr, total, true);
          return ERRNO_SUCCESS;
        }
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        if (entry.isDir) return ERRNO_ISDIR;

        let cur = entry.node.data ?? new Uint8Array(0);
        if (entry.fdflags & FDFLAGS_APPEND) {
          entry.offset = cur.byteLength;
        }

        let total = 0;
        for (let i = 0; i < iovsLen; i++) {
          const bufPtr = dv.getUint32(iovsPtr + i * 8, true);
          const bufLen = dv.getUint32(iovsPtr + i * 8 + 4, true);
          if (bufLen === 0) continue;
          const endPos = entry.offset + bufLen;
          if (endPos > cur.byteLength) {
            const next = new Uint8Array(endPos);
            next.set(cur);
            cur = next;
          }
          cur.set(mem.subarray(bufPtr, bufPtr + bufLen), entry.offset);
          entry.offset += bufLen;
          total += bufLen;
        }
        entry.node.data = cur;
        entry.node.mtimeNs = this.nowNs();
        entry.dirty = true;
        dv.setUint32(nwrittenPtr, total, true);
        return ERRNO_SUCCESS;
      },

      fd_seek: (fd: number, offset: bigint, whence: number, newOffsetPtr: number): number => {
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        const size = entry.node.data?.byteLength ?? 0;
        let base = 0;
        if (whence === WHENCE_SET) base = 0;
        else if (whence === WHENCE_CUR) base = entry.offset;
        else if (whence === WHENCE_END) base = size;
        else return ERRNO_INVAL;

        const target = base + Number(offset);
        if (target < 0) return ERRNO_INVAL;
        entry.offset = target;
        this.view().setBigUint64(newOffsetPtr, BigInt(entry.offset), true);
        return ERRNO_SUCCESS;
      },

      fd_filestat_set_size: (fd: number, size: bigint): number => {
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        if (entry.isDir) return ERRNO_ISDIR;
        const newSize = Number(size);
        const old = entry.node.data ?? new Uint8Array(0);
        const next = new Uint8Array(newSize);
        next.set(old.subarray(0, Math.min(old.byteLength, newSize)));
        entry.node.data = next;
        entry.node.mtimeNs = this.nowNs();
        entry.dirty = true;
        return ERRNO_SUCCESS;
      },

      fd_filestat_get: (fd: number, bufPtr: number): number => {
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        this.writeFilestat(bufPtr, entry.node);
        return ERRNO_SUCCESS;
      },

      fd_readdir: (
        fd: number,
        bufPtr: number,
        bufLen: number,
        cookie: bigint,
        bufUsedPtr: number
      ): number => {
        const entry = this.fds.get(fd);
        if (!entry) return ERRNO_BADF;
        if (!entry.isDir || !entry.node.children) return ERRNO_NOTDIR;

        const items = Array.from(entry.node.children.values());
        const dv = this.view();
        const mem = this.bytes();
        let pos = 0;
        let idx = Number(cookie);

        while (idx < items.length) {
          const item = items[idx];
          const nameBytes = utf8Encoder.encode(item.name);
          const recSize = 24 + nameBytes.byteLength;
          if (pos + 24 > bufLen) {
            pos = bufLen;
            break;
          }
          dv.setBigUint64(bufPtr + pos + 0, BigInt(idx + 1), true); // d_next
          dv.setBigUint64(bufPtr + pos + 8, item.ino, true); // d_ino
          dv.setUint32(bufPtr + pos + 16, nameBytes.byteLength, true); // d_namlen
          dv.setUint8(
            bufPtr + pos + 20,
            item.kind === 'dir' ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE
          );
          if (pos + recSize > bufLen) {
            const fit = bufLen - (pos + 24);
            if (fit > 0) mem.set(nameBytes.subarray(0, fit), bufPtr + pos + 24);
            pos = bufLen;
            break;
          }
          mem.set(nameBytes, bufPtr + pos + 24);
          pos += recSize;
          idx++;
        }

        dv.setUint32(bufUsedPtr, pos, true);
        return ERRNO_SUCCESS;
      },

      path_filestat_get: (
        dirFd: number,
        _flags: number,
        pathPtr: number,
        pathLen: number,
        bufPtr: number
      ): number => {
        const dirEntry = this.fds.get(dirFd);
        if (!dirEntry || !dirEntry.isDir) return ERRNO_BADF;
        const rel = this.readStr(pathPtr, pathLen);
        const node = this.resolvePath(dirEntry.node, rel);
        if (!node) return ERRNO_NOENT;
        this.writeFilestat(bufPtr, node);
        return ERRNO_SUCCESS;
      },

      path_open: (
        dirFd: number,
        _dirflags: number,
        pathPtr: number,
        pathLen: number,
        oflags: number,
        _fsRightsBase: bigint,
        _fsRightsInheriting: bigint,
        fdflags: number,
        openedFdPtr: number
      ): number => {
        const dirEntry = this.fds.get(dirFd);
        if (!dirEntry || !dirEntry.isDir) return ERRNO_BADF;
        const rel = this.readStr(pathPtr, pathLen);
        const fullPath = normalizeVfsPath(rel.startsWith('/') ? rel : `${dirEntry.path}/${rel}`);

        let node = this.resolvePath(dirEntry.node, rel);
        if (node) {
          if ((oflags & OFLAGS_CREAT) && (oflags & OFLAGS_EXCL)) {
            return ERRNO_EXIST;
          }
          if ((oflags & OFLAGS_DIRECTORY) && node.kind !== 'dir') {
            return ERRNO_NOTDIR;
          }
          if (node.kind === 'file' && (oflags & OFLAGS_TRUNC)) {
            node.data = new Uint8Array(0);
            node.mtimeNs = this.nowNs();
          }
        } else {
          if (!(oflags & OFLAGS_CREAT)) {
            return ERRNO_NOENT;
          }
          const resolved = this.resolveParentAndName(dirEntry.path, rel);
          if (!resolved) return ERRNO_NOENT;
          node = this.makeFile(resolved.name, new Uint8Array(0));
          resolved.dir.children!.set(resolved.name, node);
        }

        const fd = this.nextFd++;
        this.fds.set(fd, {
          node,
          path: fullPath,
          offset: 0,
          isDir: node.kind === 'dir',
          dirty: Boolean(oflags & (OFLAGS_CREAT | OFLAGS_TRUNC)),
          fdflags,
        });
        this.view().setUint32(openedFdPtr, fd, true);
        return ERRNO_SUCCESS;
      },

      path_create_directory: (dirFd: number, pathPtr: number, pathLen: number): number => {
        const dirEntry = this.fds.get(dirFd);
        if (!dirEntry || !dirEntry.isDir) return ERRNO_BADF;
        const rel = this.readStr(pathPtr, pathLen);
        const resolved = this.resolveParentAndName(dirEntry.path, rel);
        if (!resolved) return ERRNO_NOENT;
        if (this.findChild(resolved.dir, resolved.name)) return ERRNO_EXIST;
        resolved.dir.children!.set(resolved.name, this.makeDir(resolved.name));
        return ERRNO_SUCCESS;
      },

      path_unlink_file: (dirFd: number, pathPtr: number, pathLen: number): number => {
        const dirEntry = this.fds.get(dirFd);
        if (!dirEntry || !dirEntry.isDir) return ERRNO_BADF;
        const rel = this.readStr(pathPtr, pathLen);
        const resolved = this.resolveParentAndName(dirEntry.path, rel);
        if (!resolved) return ERRNO_NOENT;
        const target = this.findChild(resolved.dir, resolved.name);
        if (!target) return ERRNO_NOENT;
        if (target.kind === 'dir') return ERRNO_ISDIR;
        for (const k of Array.from(resolved.dir.children!.keys())) {
          if (k.toLowerCase() === resolved.name.toLowerCase()) {
            resolved.dir.children!.delete(k);
            break;
          }
        }
        if (shouldPersistPath(resolved.fullPath)) {
          this.callbacks.onPersistDelete?.(resolved.fullPath);
        }
        return ERRNO_SUCCESS;
      },

      path_remove_directory: (dirFd: number, pathPtr: number, pathLen: number): number => {
        const dirEntry = this.fds.get(dirFd);
        if (!dirEntry || !dirEntry.isDir) return ERRNO_BADF;
        const rel = this.readStr(pathPtr, pathLen);
        const resolved = this.resolveParentAndName(dirEntry.path, rel);
        if (!resolved) return ERRNO_NOENT;
        const target = this.findChild(resolved.dir, resolved.name);
        if (!target) return ERRNO_NOENT;
        if (target.kind !== 'dir') return ERRNO_NOTDIR;
        if (target.children && target.children.size > 0) return ERRNO_NOTEMPTY;
        resolved.dir.children!.delete(target.name);
        return ERRNO_SUCCESS;
      },

      fd_sync: () => ERRNO_SUCCESS,
      fd_datasync: () => ERRNO_SUCCESS,
      sched_yield: () => ERRNO_SUCCESS,
      poll_oneoff: () => ERRNO_NOSYS,
    };
  }
}
