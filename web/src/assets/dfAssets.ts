import {
  clearCachedAssets,
  clearUserFiles,
  deleteUserFile,
  getAllUserFiles,
  getCachedAsset,
  getUserFile,
  putCachedAsset,
  putUserFile,
  type UserFileRecord,
} from '../wasi/idb';
import {
  isDownloadedResourcePath,
  normalizeVfsPath,
  shouldPersistPath,
  type WasiVfs,
} from '../wasi/vfs';

export interface AssetManifestEntry {
  vfsPath: string;
  url: string;
  size: number;
  sha256: string;
  entries?: number;
}

export interface AssetManifest {
  version: number;
  source: string;
  totalBytes: number;
  files: AssetManifestEntry[];
}

export interface AssetLoadProgress {
  loadedBytes: number;
  totalBytes: number;
  currentFile: string;
  completedFiles: number;
  totalFiles: number;
  fromCache: boolean;
}

export interface SaveExportBundle {
  format: 'doom2df-web-saves-v1';
  exportedAt: string;
  files: Array<{ path: string; base64: string }>;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export async function fetchManifest(): Promise<AssetManifest> {
  const res = await fetch('./assets/manifest.json', { cache: 'no-cache' });
  if (!res.ok) {
    throw new Error(`Failed to load assets/manifest.json (HTTP ${res.status})`);
  }
  return (await res.json()) as AssetManifest;
}

export async function loadOfficialAssetsIntoVfs(
  vfs: WasiVfs,
  onProgress?: (p: AssetLoadProgress) => void
): Promise<AssetManifest> {
  const manifest = await fetchManifest();
  const totalBytes = manifest.totalBytes || manifest.files.reduce((s, f) => s + f.size, 0);
  let loadedBytes = 0;
  let completedFiles = 0;

  for (const entry of manifest.files) {
    const cached = await getCachedAsset(entry.vfsPath);
    if (cached && cached.sha256 === entry.sha256 && cached.bytes.byteLength === entry.size) {
      vfs.writeFile(entry.vfsPath, cached.bytes, false);
      loadedBytes += entry.size;
      completedFiles++;
      onProgress?.({
        loadedBytes,
        totalBytes,
        currentFile: entry.vfsPath,
        completedFiles,
        totalFiles: manifest.files.length,
        fromCache: true,
      });
      continue;
    }

    onProgress?.({
      loadedBytes,
      totalBytes,
      currentFile: entry.vfsPath,
      completedFiles,
      totalFiles: manifest.files.length,
      fromCache: false,
    });

    const versionQuery = entry.sha256 ? `?v=${encodeURIComponent(entry.sha256)}` : '';
    const resp = await fetch(`./assets/${entry.url}${versionQuery}`);
    if (!resp.ok) {
      throw new Error(`Failed to download ${entry.url} (HTTP ${resp.status})`);
    }

    let bytes: Uint8Array;
    if (resp.body) {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let fileLoaded = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          fileLoaded += value.byteLength;
          onProgress?.({
            loadedBytes: loadedBytes + fileLoaded,
            totalBytes,
            currentFile: entry.vfsPath,
            completedFiles,
            totalFiles: manifest.files.length,
            fromCache: false,
          });
        }
      }
      bytes = new Uint8Array(fileLoaded);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
    } else {
      bytes = new Uint8Array(await resp.arrayBuffer());
    }

    await putCachedAsset({
      path: entry.vfsPath,
      sha256: entry.sha256,
      bytes,
      updatedAt: Date.now(),
    });
    vfs.writeFile(entry.vfsPath, bytes, false);
    loadedBytes += bytes.byteLength;
    completedFiles++;
    onProgress?.({
      loadedBytes,
      totalBytes,
      currentFile: entry.vfsPath,
      completedFiles,
      totalFiles: manifest.files.length,
      fromCache: false,
    });
  }

  return manifest;
}

export async function hydrateUserFilesIntoVfs(vfs: WasiVfs): Promise<UserFileRecord[]> {
  const records = await getAllUserFiles();
  for (const rec of records) {
    vfs.writeFile(rec.path, rec.bytes, false);
  }
  return records;
}

export type WadTargetDir = '/maps' | '/maps/megawads' | '/data/models' | '/wads' | '/data';

export async function saveCustomWadFile(
  file: File,
  targetDir: WadTargetDir,
  vfs?: WasiVfs | null
): Promise<UserFileRecord> {
  const safeName = file.name.replace(/[/\\]/g, '_');
  const vfsPath = normalizeVfsPath(`${targetDir}/${safeName}`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const rec: UserFileRecord = {
    path: vfsPath,
    bytes,
    isCustomWad: true,
    updatedAt: Date.now(),
  };
  await putUserFile(rec);
  vfs?.writeFile(vfsPath, bytes, false);
  return rec;
}

export async function removePersistedFile(path: string, vfs?: WasiVfs | null): Promise<void> {
  const norm = normalizeVfsPath(path);
  await deleteUserFile(norm);
  vfs?.deleteFile(norm);
}

export function isSaveArchiveFile(rec: UserFileRecord): boolean {
  const p = normalizeVfsPath(rec.path).toLowerCase();
  if (rec.isCustomWad || isDownloadedResourcePath(p) || p.startsWith('/data/cache/')) {
    return false;
  }
  return true;
}

export function extractConfigLanguage(bytes: Uint8Array): 'Russian' | 'English' | null {
  try {
    const text = new TextDecoder('windows-1251').decode(bytes);
    const m = text.match(/^\s*g_language\s+(russian|english)\b/im);
    if (!m) return null;
    return m[1].toLowerCase() === 'russian' ? 'Russian' : 'English';
  } catch {
    return null;
  }
}

export async function updatePersistedConfigLanguage(
  lang: 'Russian' | 'English',
  vfs?: WasiVfs | null
): Promise<boolean> {
  const cfgPath = '/dfconfig.cfg';
  const rec = await getUserFile(cfgPath);
  if (!rec) {
    const vfsBytes = vfs?.readFile(cfgPath);
    if (!vfsBytes) return false;
    const updated = patchLanguageInConfigBytes(vfsBytes, lang);
    await putUserFile({
      path: cfgPath,
      bytes: updated,
      isCustomWad: false,
      updatedAt: Date.now(),
    });
    vfs?.writeFile(cfgPath, updated, false);
    return true;
  }
  const updated = patchLanguageInConfigBytes(rec.bytes, lang);
  await putUserFile({
    path: cfgPath,
    bytes: updated,
    isCustomWad: false,
    updatedAt: Date.now(),
  });
  vfs?.writeFile(cfgPath, updated, false);
  return true;
}

function patchLanguageInConfigBytes(bytes: Uint8Array, lang: 'Russian' | 'English'): Uint8Array {
  let text = '';
  for (let i = 0; i < bytes.length; i++) {
    text += String.fromCharCode(bytes[i]);
  }
  const lineEnding = text.includes('\r\n') ? '\r\n' : '\n';
  const hasLang = /^\s*g_language\s+\S+/im.test(text);
  const nextText = hasLang
    ? text.replace(/^(\s*g_language\s+)\S+/im, `$1${lang}`)
    : `${text.replace(/[\r\n]+$/, '')}${text.length > 0 ? lineEnding : ''}g_language ${lang}${lineEnding}`;
  const out = new Uint8Array(nextText.length);
  for (let i = 0; i < nextText.length; i++) {
    out[i] = nextText.charCodeAt(i) & 0xff;
  }
  return out;
}

export async function clearAllSavedData(opts: { includeAssetsCache?: boolean; vfs?: WasiVfs | null } = {}): Promise<void> {
  const existing = await getAllUserFiles();
  for (const rec of existing) {
    opts.vfs?.deleteFile(rec.path);
  }
  if (opts.vfs) {
    for (const f of opts.vfs.listFiles('/')) {
      if (shouldPersistPath(f.path)) {
        opts.vfs.deleteFile(f.path);
      }
    }
  }
  await clearUserFiles();
  if (opts.includeAssetsCache) {
    await clearCachedAssets();
  }
  if (typeof localStorage !== 'undefined') {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('d2df_')) {
        localStorage.removeItem(k);
      }
    }
  }
}

export async function exportSavesJson(): Promise<SaveExportBundle> {
  const all = await getAllUserFiles();
  const files = all
    .filter((f) => isSaveArchiveFile(f))
    .map((f) => ({
      path: f.path,
      base64: bytesToBase64(f.bytes),
    }));
  return {
    format: 'doom2df-web-saves-v1',
    exportedAt: new Date().toISOString(),
    files,
  };
}

export async function importSavesJson(jsonText: string, vfs?: WasiVfs | null): Promise<number> {
  const parsed = JSON.parse(jsonText) as Partial<SaveExportBundle>;
  if (parsed.format !== 'doom2df-web-saves-v1' || !Array.isArray(parsed.files)) {
    throw new Error('Invalid save archive format');
  }
  let count = 0;
  for (const item of parsed.files) {
    if (typeof item.path !== 'string' || typeof item.base64 !== 'string') continue;
    const norm = normalizeVfsPath(item.path);
    if (!shouldPersistPath(norm)) continue;
    const bytes = base64ToBytes(item.base64);
    await putUserFile({
      path: norm,
      bytes,
      isCustomWad: false,
      updatedAt: Date.now(),
    });
    vfs?.writeFile(norm, bytes, false);
    count++;
  }
  return count;
}
