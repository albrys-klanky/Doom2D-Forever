import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCacheBustedReloadUrl,
  buildVersionedAssetUrl,
  CACHE_BUST_PARAM,
  checkAndRefreshForSiteUpdate,
  LAST_BUILD_KEY,
  purgeAllSiteCaches,
  RELOAD_GUARD_KEY,
  stripCacheBustParam,
  syncLocalBuildVersion,
  type CacheStorageLike,
  type StorageLike,
} from './siteUpdater';

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makeFakeCaches(initial: string[]): CacheStorageLike & { store: Set<string> } {
  const store = new Set(initial);
  return {
    store,
    keys: vi.fn(async () => [...store]),
    delete: vi.fn(async (name: string) => store.delete(name)),
  };
}

describe('siteUpdater (automatic full-site cache refresh on deploy)', () => {
  it('does nothing and clears reload guard when remote buildId matches current build', async () => {
    const caches = makeFakeCaches(['workbox-precache-v2', 'd2df-wasm-engine']);
    const ss = makeMemoryStorage();
    ss.setItem(RELOAD_GUARD_KEY, 'build-100');
    const ls = makeMemoryStorage();
    const unregister = vi.fn(async () => true);
    const clearAssetsCache = vi.fn(async () => {});
    const reload = vi.fn();
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ buildId: 'build-100' }), { status: 200 }));

    const result = await checkAndRefreshForSiteUpdate({
      currentBuildId: 'build-100',
      fetchFn: fetchFn as unknown as typeof fetch,
      caches,
      serviceWorker: { getRegistrations: vi.fn(async () => [{ unregister }]) },
      sessionStorage: ss,
      localStorage: ls,
      clearAssetsCache,
      currentHref: 'https://example.github.io/Web-Doom2D-Forever/',
      reload,
      now: () => 12345,
    });

    expect(result).toEqual({ updated: false, reason: 'up-to-date' });
    expect(fetchFn).toHaveBeenCalledWith('./version.json?_=12345', { cache: 'no-store' });
    expect(caches.store.size).toBe(2);
    expect(unregister).not.toHaveBeenCalled();
    expect(clearAssetsCache).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(ss.getItem(RELOAD_GUARD_KEY)).toBeNull();
    expect(ls.getItem(LAST_BUILD_KEY)).toBe('build-100');
  });

  it('purges all caches, clears official asset cache, unregisters SWs, and reloads with _v on deploy', async () => {
    const caches = makeFakeCaches(['workbox-precache-v2', 'd2df-wasm-engine', 'd2df-assets-pack']);
    const ss = makeMemoryStorage();
    const ls = makeMemoryStorage();
    const unregister1 = vi.fn(async () => true);
    const unregister2 = vi.fn(async () => true);
    const clearAssetsCache = vi.fn(async () => {});
    const onBeforeReload = vi.fn();
    let reloadedUrl = '';

    const result = await checkAndRefreshForSiteUpdate({
      currentBuildId: 'build-100',
      fetchFn: (async () =>
        new Response(JSON.stringify({ buildId: 'build-200' }), { status: 200 })) as unknown as typeof fetch,
      caches,
      serviceWorker: {
        getRegistrations: vi.fn(async () => [{ unregister: unregister1 }, { unregister: unregister2 }]),
      },
      sessionStorage: ss,
      localStorage: ls,
      clearAssetsCache,
      currentHref: 'https://example.github.io/Web-Doom2D-Forever/?foo=1#play',
      onBeforeReload,
      reload: (u) => {
        reloadedUrl = u;
      },
    });

    expect(result).toEqual({ updated: true, remoteBuildId: 'build-200' });
    expect(onBeforeReload).toHaveBeenCalledWith('build-200');
    expect(caches.store.size).toBe(0);
    expect(clearAssetsCache).toHaveBeenCalledTimes(1);
    expect(unregister1).toHaveBeenCalledTimes(1);
    expect(unregister2).toHaveBeenCalledTimes(1);
    expect(ss.getItem(RELOAD_GUARD_KEY)).toBe('build-200');
    expect(ls.getItem(LAST_BUILD_KEY)).toBe('build-200');
    expect(reloadedUrl).toBe(
      `https://example.github.io/Web-Doom2D-Forever/?foo=1&${CACHE_BUST_PARAM}=build-200#play`
    );
  });

  it('prevents infinite reload loops when already reloaded for the target buildId', async () => {
    const caches = makeFakeCaches(['d2df-wasm-engine']);
    const ss = makeMemoryStorage();
    ss.setItem(RELOAD_GUARD_KEY, 'build-200');
    const clearAssetsCache = vi.fn(async () => {});
    const reload = vi.fn();

    const result = await checkAndRefreshForSiteUpdate({
      currentBuildId: 'build-100',
      fetchFn: (async () =>
        new Response(JSON.stringify({ buildId: 'build-200' }), { status: 200 })) as unknown as typeof fetch,
      caches,
      serviceWorker: { getRegistrations: vi.fn(async () => []) },
      sessionStorage: ss,
      localStorage: makeMemoryStorage(),
      clearAssetsCache,
      reload,
    });

    expect(result).toEqual({ updated: false, reason: 'already-reloaded' });
    expect(caches.store.size).toBe(1);
    expect(clearAssetsCache).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('fails gracefully when offline, HTTP error, or malformed version.json', async () => {
    const reload = vi.fn();
    for (const fetchFn of [
      async () => {
        throw new TypeError('Failed to fetch');
      },
      async () => new Response('Not found', { status: 404 }),
      async () => new Response(JSON.stringify({ wrong: true }), { status: 200 }),
    ]) {
      const res = await checkAndRefreshForSiteUpdate({
        currentBuildId: 'build-100',
        fetchFn: fetchFn as unknown as typeof fetch,
        sessionStorage: makeMemoryStorage(),
        localStorage: makeMemoryStorage(),
        reload,
      });
      expect(res).toEqual({ updated: false, reason: 'unavailable' });
    }
    expect(reload).not.toHaveBeenCalled();
  });

  it('purges only d2df-* runtime caches and IDB assets when a newer HTML buildId arrived directly, keeping Workbox precache', async () => {
    const caches = makeFakeCaches([
      'workbox-precache-v2-https://example.github.io/',
      'google-fonts-cache',
      'd2df-assets-pack',
      'd2df-wasm-engine',
    ]);
    const ls = makeMemoryStorage();
    ls.setItem(LAST_BUILD_KEY, 'build-100');
    const clearAssetsCache = vi.fn(async () => {});

    const wiped = await syncLocalBuildVersion({
      currentBuildId: 'build-200',
      localStorage: ls,
      caches,
      clearAssetsCache,
    });

    expect(wiped).toBe(true);
    expect(caches.store.has('d2df-assets-pack')).toBe(false);
    expect(caches.store.has('d2df-wasm-engine')).toBe(false);
    expect(caches.store.has('workbox-precache-v2-https://example.github.io/')).toBe(true);
    expect(caches.store.has('google-fonts-cache')).toBe(true);
    expect(clearAssetsCache).toHaveBeenCalledTimes(1);
    expect(ls.getItem(LAST_BUILD_KEY)).toBe('build-200');

    // Subsequent boot on same buildId does not wipe caches again
    caches.store.add('fresh-cache');
    const wipedAgain = await syncLocalBuildVersion({
      currentBuildId: 'build-200',
      localStorage: ls,
      caches,
      clearAssetsCache,
    });
    expect(wipedAgain).toBe(false);
    expect(caches.store.has('fresh-cache')).toBe(true);
  });

  it('handles URL cache-bust helpers and stripCacheBustParam cleanly', () => {
    expect(buildVersionedAssetUrl('./doom2df.wasm', 'abc123')).toBe('./doom2df.wasm?v=abc123');
    expect(buildVersionedAssetUrl('./doom2df.wasm?foo=1', 'abc123')).toBe('./doom2df.wasm?foo=1&v=abc123');
    expect(buildVersionedAssetUrl('./doom2df.wasm', 'dev')).toBe('./doom2df.wasm');
    expect(buildCacheBustedReloadUrl('https://host/app/?a=1#h', 'v9')).toBe(
      'https://host/app/?a=1&_v=v9#h'
    );

    const replaceState = vi.fn();
    expect(
      stripCacheBustParam(
        { href: 'https://host/app/?a=1&_v=v9#h' },
        { replaceState }
      )
    ).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://host/app/?a=1#h');

    expect(stripCacheBustParam({ href: 'https://host/app/?a=1#h' }, { replaceState })).toBe(false);
  });

  it('returns accurate deletion counts from purgeAllSiteCaches', async () => {
    const caches = makeFakeCaches(['c1', 'c2']);
    const clearAssetsCache = vi.fn(async () => {});
    const res = await purgeAllSiteCaches({
      caches,
      serviceWorker: {
        getRegistrations: vi.fn(async () => [{ unregister: async () => true }]),
      },
      clearAssetsCache,
    });
    expect(res).toEqual({ deletedCaches: 2, unregisteredWorkers: 1 });
    expect(clearAssetsCache).toHaveBeenCalledTimes(1);
  });

  it('defers reload while an active game is running and refreshes once idle', async () => {
    const caches = makeFakeCaches(['workbox-precache-v2', 'd2df-wasm-engine']);
    const ss = makeMemoryStorage();
    const ls = makeMemoryStorage();
    const clearAssetsCache = vi.fn(async () => {});
    const onUpdateDeferred = vi.fn();
    const reload = vi.fn();
    let gameActive = true;

    const deferred = await checkAndRefreshForSiteUpdate({
      currentBuildId: 'build-100',
      fetchFn: (async () =>
        new Response(JSON.stringify({ buildId: 'build-200' }), { status: 200 })) as unknown as typeof fetch,
      caches,
      serviceWorker: { getRegistrations: vi.fn(async () => []) },
      sessionStorage: ss,
      localStorage: ls,
      clearAssetsCache,
      canReloadNow: () => !gameActive,
      onUpdateDeferred,
      reload,
    });

    expect(deferred).toEqual({ updated: false, reason: 'deferred', remoteBuildId: 'build-200' });
    expect(onUpdateDeferred).toHaveBeenCalledWith('build-200');
    expect(caches.store.size).toBe(2);
    expect(clearAssetsCache).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(ss.getItem(RELOAD_GUARD_KEY)).toBeNull();

    // Once game exits, the next check purges caches and reloads cleanly
    gameActive = false;
    const applied = await checkAndRefreshForSiteUpdate({
      currentBuildId: 'build-100',
      fetchFn: (async () =>
        new Response(JSON.stringify({ buildId: 'build-200' }), { status: 200 })) as unknown as typeof fetch,
      caches,
      serviceWorker: { getRegistrations: vi.fn(async () => []) },
      sessionStorage: ss,
      localStorage: ls,
      clearAssetsCache,
      canReloadNow: () => !gameActive,
      currentHref: 'https://example.github.io/Web-Doom2D-Forever/',
      reload,
    });

    expect(applied).toEqual({ updated: true, remoteBuildId: 'build-200' });
    expect(caches.store.size).toBe(0);
    expect(clearAssetsCache).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith(
      `https://example.github.io/Web-Doom2D-Forever/?${CACHE_BUST_PARAM}=build-200`
    );
  });

  it('configures VitePWA to never precache version.json, use NetworkFirst for doom2df.wasm, and emit dev buildId in serve mode', () => {
    const viteCfg = fs.readFileSync(path.resolve(__dirname, '../../vite.config.ts'), 'utf8');
    expect(viteCfg).toContain('defineConfig(({ command }) =>');
    expect(viteCfg).toContain("if (command === 'serve')");
    expect(viteCfg).toContain("return 'dev'");
    expect(viteCfg).toContain('skipWaiting: true');
    expect(viteCfg).toContain('clientsClaim: true');
    expect(viteCfg).toContain('cleanupOutdatedCaches: true');
    expect(viteCfg).toContain("globIgnores: ['**/version.json']");
    expect(viteCfg).toContain("handler: 'NetworkOnly'");
    expect(viteCfg).toMatch(/doom2df\\.wasm[\s\S]{0,120}handler: 'NetworkFirst'/);
    expect(viteCfg).toContain('emitVersionJsonPlugin');
  });
});
