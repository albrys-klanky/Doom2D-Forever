// Automatic full-site cache invalidation & reload on new deployment.
// Compares the running bundle's __D2DF_BUILD_ID__ against ./version.json (fetched no-store).
// On mismatch, purges all Cache API entries, clears cached official DF-Assets (leaving
// IndexedDB userdata saves, custom WADs, and config untouched), unregisters all Service Workers,
// and reloads once with a cache-busting query param so players never get stuck on stale code.

export const RELOAD_GUARD_KEY = 'd2df_reloaded_for_build';
export const LAST_BUILD_KEY = 'd2df_build_id';
export const CACHE_BUST_PARAM = '_v';

export interface SiteVersionManifest {
  buildId: string;
  builtAt?: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CacheStorageLike {
  keys(): Promise<string[]>;
  delete(cacheName: string): Promise<boolean>;
}

export interface ServiceWorkerContainerLike {
  getRegistrations(): Promise<ReadonlyArray<{ unregister(): Promise<boolean> }>>;
}

export interface PurgeSiteCachesDeps {
  caches?: CacheStorageLike | null;
  cacheNameFilter?: (name: string) => boolean;
  serviceWorker?: ServiceWorkerContainerLike | null;
  clearAssetsCache?: () => Promise<void>;
}

export interface SiteUpdateCheckOptions {
  currentBuildId?: string;
  versionUrl?: string;
  fetchFn?: typeof fetch;
  caches?: CacheStorageLike | null;
  serviceWorker?: ServiceWorkerContainerLike | null;
  sessionStorage?: StorageLike | null;
  localStorage?: StorageLike | null;
  clearAssetsCache?: () => Promise<void>;
  currentHref?: string;
  canReloadNow?: () => boolean;
  onUpdateDeferred?: (remoteBuildId: string) => void;
  reload?: (nextUrl: string) => void;
  onBeforeReload?: (remoteBuildId: string) => void;
  now?: () => number;
}

export type SiteUpdateResult =
  | { updated: true; remoteBuildId: string }
  | { updated: false; reason: 'deferred'; remoteBuildId: string }
  | { updated: false; reason: 'up-to-date' | 'already-reloaded' | 'unavailable' | 'dev-mode' };

export function getCurrentBuildId(): string {
  try {
    if (typeof __D2DF_BUILD_ID__ === 'string' && __D2DF_BUILD_ID__.length > 0) {
      return __D2DF_BUILD_ID__;
    }
  } catch {
    // Ignore when running outside Vite's define substitution
  }
  return 'dev';
}

export function buildVersionedAssetUrl(path: string, buildId = getCurrentBuildId()): string {
  if (!buildId || buildId === 'dev') return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}v=${encodeURIComponent(buildId)}`;
}

export function buildCacheBustedReloadUrl(href: string, buildId: string): string {
  const url = new URL(href);
  url.searchParams.set(CACHE_BUST_PARAM, buildId);
  return url.toString();
}

export function stripCacheBustParam(
  loc: Pick<Location, 'href'> | undefined = typeof window !== 'undefined' ? window.location : undefined,
  hist: Pick<History, 'replaceState'> | undefined = typeof window !== 'undefined' ? window.history : undefined
): boolean {
  if (!loc || !hist || typeof hist.replaceState !== 'function') return false;
  try {
    const url = new URL(loc.href);
    if (!url.searchParams.has(CACHE_BUST_PARAM)) return false;
    url.searchParams.delete(CACHE_BUST_PARAM);
    hist.replaceState(null, '', url.toString());
    return true;
  } catch {
    return false;
  }
}

export async function purgeAllSiteCaches(deps: PurgeSiteCachesDeps = {}): Promise<{
  deletedCaches: number;
  unregisteredWorkers: number;
}> {
  let deletedCaches = 0;
  let unregisteredWorkers = 0;

  const cacheStore =
    deps.caches !== undefined
      ? deps.caches
      : typeof globalThis !== 'undefined' && 'caches' in globalThis
        ? (globalThis as unknown as { caches: CacheStorageLike }).caches
        : null;

  if (cacheStore && typeof cacheStore.keys === 'function') {
    try {
      const names = await cacheStore.keys();
      const targetNames = deps.cacheNameFilter ? names.filter(deps.cacheNameFilter) : names;
      await Promise.all(
        targetNames.map(async (name) => {
          try {
            if (await cacheStore.delete(name)) deletedCaches++;
          } catch {
            // Best-effort cache deletion
          }
        })
      );
    } catch {
      // Ignore Cache API errors in restricted contexts
    }
  }

  if (deps.clearAssetsCache) {
    try {
      await deps.clearAssetsCache();
    } catch {
      // Ignore IDB errors so reload still proceeds
    }
  }

  const sw =
    deps.serviceWorker !== undefined
      ? deps.serviceWorker
      : typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? (navigator.serviceWorker as unknown as ServiceWorkerContainerLike)
        : null;

  if (sw && typeof sw.getRegistrations === 'function') {
    try {
      const regs = await sw.getRegistrations();
      await Promise.all(
        regs.map(async (reg) => {
          try {
            if (await reg.unregister()) unregisteredWorkers++;
          } catch {
            // Best-effort SW unregister
          }
        })
      );
    } catch {
      // Ignore SW errors in restricted contexts
    }
  }

  return { deletedCaches, unregisteredWorkers };
}

/**
 * When the browser directly loaded a newer HTML/JS bundle (bypassing a stale SW check),
 * wipe only app runtime caches (`d2df-*`) and cached official assets from the previous build
 * while preserving Workbox's active precache (`workbox-precache-*`) and user saves.
 */
export async function syncLocalBuildVersion(opts: {
  currentBuildId?: string;
  localStorage?: StorageLike | null;
  caches?: CacheStorageLike | null;
  clearAssetsCache?: () => Promise<void>;
} = {}): Promise<boolean> {
  const currentBuildId = opts.currentBuildId ?? getCurrentBuildId();
  if (!currentBuildId || currentBuildId === 'dev') return false;

  const ls =
    opts.localStorage !== undefined
      ? opts.localStorage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  if (!ls) return false;

  try {
    const prev = ls.getItem(LAST_BUILD_KEY);
    if (prev && prev !== currentBuildId) {
      await purgeAllSiteCaches({
        caches: opts.caches,
        cacheNameFilter: (name) => name.startsWith('d2df-'),
        serviceWorker: null,
        clearAssetsCache: opts.clearAssetsCache,
      });
      ls.setItem(LAST_BUILD_KEY, currentBuildId);
      return true;
    }
    if (!prev) {
      ls.setItem(LAST_BUILD_KEY, currentBuildId);
    }
  } catch {
    // Ignore storage failures
  }
  return false;
}

export async function checkAndRefreshForSiteUpdate(
  opts: SiteUpdateCheckOptions = {}
): Promise<SiteUpdateResult> {
  const currentBuildId = opts.currentBuildId ?? getCurrentBuildId();
  if (!currentBuildId || currentBuildId === 'dev') {
    return { updated: false, reason: 'dev-mode' };
  }

  const fetchFn =
    opts.fetchFn ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchFn) return { updated: false, reason: 'unavailable' };

  const now = opts.now ?? (() => Date.now());
  const baseVersionUrl = opts.versionUrl ?? './version.json';
  const sep = baseVersionUrl.includes('?') ? '&' : '?';
  const url = `${baseVersionUrl}${sep}_=${now()}`;

  let remoteBuildId = '';
  try {
    const res = await fetchFn(url, { cache: 'no-store' });
    if (!res.ok) return { updated: false, reason: 'unavailable' };
    const data = (await res.json()) as Partial<SiteVersionManifest>;
    if (typeof data?.buildId !== 'string' || data.buildId.trim().length === 0) {
      return { updated: false, reason: 'unavailable' };
    }
    remoteBuildId = data.buildId.trim();
  } catch {
    return { updated: false, reason: 'unavailable' };
  }

  const ss =
    opts.sessionStorage !== undefined
      ? opts.sessionStorage
      : typeof window !== 'undefined'
        ? window.sessionStorage
        : null;
  const ls =
    opts.localStorage !== undefined
      ? opts.localStorage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;

  if (remoteBuildId === currentBuildId) {
    try {
      ss?.removeItem(RELOAD_GUARD_KEY);
      ls?.setItem(LAST_BUILD_KEY, currentBuildId);
    } catch {
      // Ignore storage failures
    }
    stripCacheBustParam();
    return { updated: false, reason: 'up-to-date' };
  }

  if (opts.canReloadNow && !opts.canReloadNow()) {
    opts.onUpdateDeferred?.(remoteBuildId);
    return { updated: false, reason: 'deferred', remoteBuildId };
  }

  try {
    if (ss?.getItem(RELOAD_GUARD_KEY) === remoteBuildId) {
      return { updated: false, reason: 'already-reloaded' };
    }
    ss?.setItem(RELOAD_GUARD_KEY, remoteBuildId);
    ls?.setItem(LAST_BUILD_KEY, remoteBuildId);
  } catch {
    // Proceed even if storage is unavailable; still only triggers once per invocation
  }

  opts.onBeforeReload?.(remoteBuildId);

  await purgeAllSiteCaches({
    caches: opts.caches,
    serviceWorker: opts.serviceWorker,
    clearAssetsCache: opts.clearAssetsCache,
  });

  const href = opts.currentHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost/');
  const nextUrl = buildCacheBustedReloadUrl(href, remoteBuildId);
  const reload =
    opts.reload ??
    ((target: string) => {
      if (typeof window !== 'undefined') {
        window.location.replace(target);
      }
    });
  reload(nextUrl);

  return { updated: true, remoteBuildId };
}
