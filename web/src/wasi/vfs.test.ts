import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isDownloadedResourcePath, normalizeVfsPath, shouldPersistPath, WasiExit, WasiVfs } from './vfs';

describe('WASI VFS & Persistence Policy', () => {
  it('normalizes paths and prevents traversal above root', () => {
    expect(normalizeVfsPath('data\\saves//save0.dat')).toBe('/data/saves/save0.dat');
    expect(normalizeVfsPath('/a/b/../c/./d')).toBe('/a/c/d');
    expect(normalizeVfsPath('/../../../etc/passwd')).toBe('/etc/passwd');
    expect(normalizeVfsPath('')).toBe('/');
  });

  it('whitelists only user config, saves, screenshots, custom maps/wads for persistence', () => {
    expect(shouldPersistPath('/dfconfig.cfg')).toBe(true);
        expect(shouldPersistPath('/data/saves/save0.dat')).toBe(true);
    expect(shouldPersistPath('/screenshots/shot001.png')).toBe(true);
    expect(shouldPersistPath('/logs/doom2df.log')).toBe(true);
    expect(shouldPersistPath('/maps/downloads/dm_arena.wad')).toBe(true);
    expect(shouldPersistPath('/wads/downloads/extra_tex.pk3')).toBe(true);
    expect(shouldPersistPath('/data/cache/maphash.db')).toBe(true);
    expect(shouldPersistPath('/data/cache/reshash.db')).toBe(true);

    expect(isDownloadedResourcePath('/maps/downloads/dm_arena.wad')).toBe(true);
    expect(isDownloadedResourcePath('/wads/downloads/extra_tex.pk3')).toBe(true);
    expect(isDownloadedResourcePath('/data/cache/maphash.db')).toBe(false);
    expect(isDownloadedResourcePath('/dfconfig.cfg')).toBe(false);

    // Official read-only assets & system files must NOT persist to IndexedDB
    expect(shouldPersistPath('/data/game.pk3')).toBe(false);
    expect(shouldPersistPath('/data/models/doomer.pk3')).toBe(false);
    expect(shouldPersistPath('/wads/standart.pk3')).toBe(false);
    expect(shouldPersistPath('/maps/megawads/doom2d.pk3')).toBe(false);
    expect(shouldPersistPath('/autoexec.cfg')).toBe(false);
  });

  it('supports case-insensitive lookup, directory creation, deletion, and listing', () => {
    const onPersistWrite = vi.fn();
    const onPersistDelete = vi.fn();
    const vfs = new WasiVfs(['Doom2DF'], [], { onPersistWrite, onPersistDelete });

    vfs.writeFile('/data/saves/Save0.DAT', new Uint8Array([1, 2, 3, 4]), true);
    expect(onPersistWrite).toHaveBeenCalledTimes(1);

    // Case-insensitive lookup (matches Doom2DF WAD/save path behavior)
    const read = vfs.readFile('/DATA/SAVES/save0.dat');
    expect(read).toEqual(new Uint8Array([1, 2, 3, 4]));

    const files = vfs.listFiles('/data/saves');
    expect(files.length).toBe(1);
    expect(files[0].size).toBe(4);

    expect(vfs.deleteFile('/data/saves/save0.dat')).toBe(true);
    expect(vfs.readFile('/data/saves/Save0.DAT')).toBeNull();

    // Server-downloaded resources & hash databases auto-persist via pre-created dirs
    vfs.writeFile('/maps/downloads/test_srv.wad', new Uint8Array([7, 8, 9]), true);
    vfs.writeFile('/data/cache/maphash.db', new Uint8Array([1, 2]), true);
    expect(onPersistWrite).toHaveBeenCalledTimes(3);
  });

  it('executes WASI snapshot_preview1 file I/O, args, env, stdout, and proc_exit', () => {
    const logs: Array<[string, string]> = [];
    const onPersistWrite = vi.fn();
    const vfs = new WasiVfs(['Doom2DF', '--con-stdout'], ['HOME=/'], {
      onLog: (s, l) => logs.push([s, l]),
      onPersistWrite,
    });
    const mem = new WebAssembly.Memory({ initial: 2 });
    vfs.setMemory(mem);
    const imp = vfs.createImports() as Record<string, (...args: any[]) => any>;
    const dv = new DataView(mem.buffer);
    const u8 = new Uint8Array(mem.buffer);
    const enc = new TextEncoder();

    // args_sizes_get & args_get (verify pointer table and null-terminated strings)
    expect(imp.args_sizes_get(0, 4)).toBe(0);
    expect(dv.getUint32(0, true)).toBe(2);
    expect(imp.args_get(16, 64)).toBe(0);
    const dec = new TextDecoder();
    const readCStr = (ptr: number) => {
      let end = ptr;
      while (u8[end] !== 0) end++;
      return dec.decode(u8.subarray(ptr, end));
    };
    const arg0Ptr = dv.getUint32(16, true);
    const arg1Ptr = dv.getUint32(20, true);
    expect(arg0Ptr).toBe(64);
    expect(readCStr(arg0Ptr)).toBe('Doom2DF');
    expect(arg1Ptr).toBe(64 + 'Doom2DF'.length + 1);
    expect(readCStr(arg1Ptr)).toBe('--con-stdout');

    // fd_write to stdout (fd=1)
    const msg = enc.encode('CON: Hello WASI\n');
    u8.set(msg, 256);
    dv.setUint32(128, 256, true);
    dv.setUint32(132, msg.length, true);
    expect(imp.fd_write(1, 128, 1, 140)).toBe(0);
    expect(dv.getUint32(140, true)).toBe(msg.length);
    expect(logs).toEqual([['stdout', 'CON: Hello WASI']]);

    // path_open create + write + seek + read + close on /dfconfig.cfg
    const cfgName = enc.encode('dfconfig.cfg');
    u8.set(cfgName, 512);
    // OFLAGS_CREAT(1) | OFLAGS_TRUNC(8) = 9
    expect(imp.path_open(3, 0, 512, cfgName.length, 9, 0n, 0n, 0, 600)).toBe(0);
    const fd = dv.getUint32(600, true);
    expect(fd).toBeGreaterThanOrEqual(4);

    const payload = enc.encode('sv_public 0\n');
    u8.set(payload, 700);
    dv.setUint32(640, 700, true);
    dv.setUint32(644, payload.length, true);
    expect(imp.fd_write(fd, 640, 1, 650)).toBe(0);

    // Seek back to 0 and read
    expect(imp.fd_seek(fd, 0n, 0, 660)).toBe(0);
    expect(dv.getBigUint64(660, true)).toBe(0n);
    dv.setUint32(670, 800, true);
    dv.setUint32(674, 64, true);
    expect(imp.fd_read(fd, 670, 1, 680)).toBe(0);
    expect(dv.getUint32(680, true)).toBe(payload.length);
    expect(u8.subarray(800, 800 + payload.length)).toEqual(payload);

    // Closing a modified persistable file triggers persistence callback
    expect(imp.fd_close(fd)).toBe(0);
    expect(onPersistWrite).toHaveBeenCalledTimes(1);
    expect(imp.path_unlink_file(3, 512, cfgName.length)).toBe(0);

    // Path traversal must not escape the in-memory VFS root to a real sibling file on host OS
    const tmpHostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2df-vfs-escape-'));
    const hostSecret = path.join(tmpHostDir, 'secret.txt');
    fs.writeFileSync(hostSecret, 'TOP_SECRET_HOST_DATA', 'utf8');
    try {
      const relTraversal = enc.encode(`..${hostSecret}`);
      u8.set(relTraversal, 900);
      expect(imp.path_open(3, 0, 900, relTraversal.length, 0, 0n, 0n, 0, 600)).not.toBe(0);
      const absTraversal = enc.encode('../secret.txt');
      u8.set(absTraversal, 900);
      expect(imp.path_open(3, 0, 900, absTraversal.length, 0, 0n, 0n, 0, 600)).not.toBe(0);
    } finally {
      fs.rmSync(tmpHostDir, { recursive: true, force: true });
    }

    // proc_exit throws WasiExit with exact code
    expect(() => imp.proc_exit(42)).toThrow(WasiExit);
    try {
      imp.proc_exit(42);
    } catch (e) {
      expect((e as WasiExit).code).toBe(42);
    }
  });
});
