const DB_NAME = 'd2df_web_v1';
const DB_VERSION = 1;
const STORE_ASSETS = 'assets';
const STORE_USER = 'userdata';

export interface CachedAssetRecord {
  path: string;
  sha256: string;
  bytes: Uint8Array;
  updatedAt: number;
}

export interface UserFileRecord {
  path: string;
  bytes: Uint8Array;
  isCustomWad: boolean;
  updatedAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ASSETS)) {
        db.createObjectStore(STORE_ASSETS, { keyPath: 'path' });
      }
      if (!db.objectStoreNames.contains(STORE_USER)) {
        db.createObjectStore(STORE_USER, { keyPath: 'path' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error('IndexedDB open blocked by another tab'));
    };
  });
  return dbPromise;
}

export async function getCachedAsset(path: string): Promise<CachedAssetRecord | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASSETS, 'readonly');
    const req = tx.objectStore(STORE_ASSETS).get(path);
    req.onsuccess = () => resolve(req.result as CachedAssetRecord | undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function putCachedAsset(rec: CachedAssetRecord): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASSETS, 'readwrite');
    tx.objectStore(STORE_ASSETS).put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAllUserFiles(): Promise<UserFileRecord[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USER, 'readonly');
    const req = tx.objectStore(STORE_USER).getAll();
    req.onsuccess = () => resolve((req.result as UserFileRecord[]) ?? []);
    req.onerror = () => reject(req.error);
  });
}

export async function putUserFile(rec: UserFileRecord): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USER, 'readwrite');
    tx.objectStore(STORE_USER).put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getUserFile(path: string): Promise<UserFileRecord | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USER, 'readonly');
    const req = tx.objectStore(STORE_USER).get(path);
    req.onsuccess = () => resolve(req.result as UserFileRecord | undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteUserFile(path: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USER, 'readwrite');
    tx.objectStore(STORE_USER).delete(path);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearUserFiles(): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USER, 'readwrite');
    tx.objectStore(STORE_USER).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearCachedAssets(): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASSETS, 'readwrite');
    tx.objectStore(STORE_ASSETS).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
