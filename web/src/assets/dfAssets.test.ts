import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserFileRecord } from '../wasi/idb';
import { WasiVfs } from '../wasi/vfs';

const userStore = new Map<string, UserFileRecord>();
const assetClearSpy = vi.fn(async () => {});

vi.mock('../wasi/idb', () => ({
  getAllUserFiles: vi.fn(async () => Array.from(userStore.values())),
  getUserFile: vi.fn(async (path: string) => userStore.get(path)),
  putUserFile: vi.fn(async (rec: UserFileRecord) => {
    userStore.set(rec.path, rec);
  }),
  deleteUserFile: vi.fn(async (path: string) => {
    userStore.delete(path);
  }),
  clearUserFiles: vi.fn(async () => {
    userStore.clear();
  }),
  clearCachedAssets: (...args: any[]) => assetClearSpy(...args),
  getCachedAsset: vi.fn(async () => undefined),
  putCachedAsset: vi.fn(async () => {}),
}));

import {
  clearAllSavedData,
  exportSavesJson,
  extractConfigLanguage,
  isSaveArchiveFile,
  updatePersistedConfigLanguage,
} from './dfAssets';

describe('dfAssets Persistence, Language Sync & Reset', () => {
  beforeEach(() => {
    userStore.clear();
    assetClearSpy.mockClear();
  });

  it('extracts and updates g_language in dfconfig.cfg while preserving CP1251 bytes', async () => {
    // Include raw Windows-1251 Cyrillic name ("Игрок" -> C8 E3 F0 EE EA)
    const header = Buffer.from('// cfg\np1_name "', 'ascii');
    const cp1251Name = Buffer.from([0xc8, 0xe3, 0xf0, 0xee, 0xea]);
    const tail = Buffer.from('"\ng_language Russian\n', 'ascii');
    const initialBytes = new Uint8Array(Buffer.concat([header, cp1251Name, tail]));

    expect(extractConfigLanguage(initialBytes)).toBe('Russian');
    expect(extractConfigLanguage(new TextEncoder().encode('g_language ask\n'))).toBeNull();

    userStore.set('/dfconfig.cfg', {
      path: '/dfconfig.cfg',
      bytes: initialBytes,
      isCustomWad: false,
      updatedAt: 1,
    });
    const vfs = new WasiVfs(['Doom2DF']);

    const ok = await updatePersistedConfigLanguage('English', vfs);
    expect(ok).toBe(true);

    const updated = userStore.get('/dfconfig.cfg')!;
    expect(extractConfigLanguage(updated.bytes)).toBe('English');
    // Original Windows-1251 bytes for player name must remain untouched
    expect(Buffer.from(updated.bytes).includes(cp1251Name)).toBe(true);
    expect(vfs.readFile('/dfconfig.cfg')).toEqual(updated.bytes);
  });

  it('filters save archives vs downloaded server resources & wipes all saved data for first launch', async () => {
    const cfgRec: UserFileRecord = {
      path: '/dfconfig.cfg',
      bytes: new TextEncoder().encode('g_language English\n'),
      isCustomWad: false,
      updatedAt: 1,
    };
    const saveRec: UserFileRecord = {
      path: '/data/saves/slot1.sav',
      bytes: new Uint8Array([1, 2, 3]),
      isCustomWad: false,
      updatedAt: 2,
    };
    const dlMapRec: UserFileRecord = {
      path: '/maps/downloads/srv_map.wad',
      bytes: new Uint8Array([4, 5]),
      isCustomWad: false,
      updatedAt: 3,
    };
    const cacheRec: UserFileRecord = {
      path: '/data/cache/maphash.db',
      bytes: new Uint8Array([6, 7]),
      isCustomWad: false,
      updatedAt: 4,
    };
    const customWadRec: UserFileRecord = {
      path: '/maps/my_custom.wad',
      bytes: new Uint8Array([8, 9]),
      isCustomWad: true,
      updatedAt: 5,
    };

    for (const r of [cfgRec, saveRec, dlMapRec, cacheRec, customWadRec]) {
      userStore.set(r.path, r);
    }

    expect(isSaveArchiveFile(cfgRec)).toBe(true);
    expect(isSaveArchiveFile(saveRec)).toBe(true);
    expect(isSaveArchiveFile(dlMapRec)).toBe(false);
    expect(isSaveArchiveFile(cacheRec)).toBe(false);
    expect(isSaveArchiveFile(customWadRec)).toBe(false);

    const exported = await exportSavesJson();
    expect(exported.files.map((f) => f.path).sort()).toEqual(['/data/saves/slot1.sav', '/dfconfig.cfg']);

    const storageMap = new Map<string, string>([
      ['d2df_lang', 'English'],
      ['d2df_scale', '2x'],
      ['unrelated_key', 'keep_me'],
    ]);
    const prevLS = (globalThis as any).localStorage;
    (globalThis as any).localStorage = {
      get length() { return storageMap.size; },
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
      clear: () => { storageMap.clear(); },
      [Symbol.iterator]: () => storageMap.keys(),
    };
    // Object.keys(localStorage) compatibility for mock
    Object.defineProperty((globalThis as any).localStorage, 'd2df_lang', {
      enumerable: true,
      configurable: true,
      get: () => storageMap.get('d2df_lang'),
    });
    Object.defineProperty((globalThis as any).localStorage, 'd2df_scale', {
      enumerable: true,
      configurable: true,
      get: () => storageMap.get('d2df_scale'),
    });
    Object.defineProperty((globalThis as any).localStorage, 'unrelated_key', {
      enumerable: true,
      configurable: true,
      get: () => storageMap.get('unrelated_key'),
    });

    try {
      const vfs = new WasiVfs(['Doom2DF']);
      vfs.writeFile('/dfconfig.cfg', cfgRec.bytes, false);
      vfs.writeFile('/maps/downloads/srv_map.wad', dlMapRec.bytes, false);
      vfs.writeFile('/data/cache/maphash.db', cacheRec.bytes, false);

      await clearAllSavedData({ includeAssetsCache: false, vfs });

      expect(userStore.size).toBe(0);
      expect(vfs.readFile('/dfconfig.cfg')).toBeNull();
      expect(vfs.readFile('/maps/downloads/srv_map.wad')).toBeNull();
      expect(vfs.readFile('/data/cache/maphash.db')).toBeNull();
      expect(assetClearSpy).not.toHaveBeenCalled();
      expect(storageMap.has('d2df_lang')).toBe(false);
      expect(storageMap.has('d2df_scale')).toBe(false);
      expect(storageMap.get('unrelated_key')).toBe('keep_me');
    } finally {
      (globalThis as any).localStorage = prevLS;
    }
  });
});
