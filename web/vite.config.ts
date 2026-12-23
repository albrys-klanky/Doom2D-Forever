import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')
    ) as { version?: string };
    return (pkg.version || '1.0.0').trim();
  } catch {
    return '1.0.0';
  }
}

function normalizeVersionTag(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'v1.0.0';
  return /^[0-9]/.test(trimmed) ? `v${trimmed}` : trimmed;
}

function resolveAppVersion(): string {
  const envVer = (process.env.VITE_APP_VERSION || '').trim();
  if (envVer) return normalizeVersionTag(envVer);
  return normalizeVersionTag(readPackageVersion());
}

function resolveGitSha(): string {
  const envSha = (process.env.VITE_GIT_SHA || process.env.GITHUB_SHA || '').trim();
  if (envSha) return envSha;
  try {
    const sha = execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim();
    if (sha) return sha;
  } catch {
    // Git metadata unavailable (e.g. tarball build)
  }
  return 'local';
}

function resolveBuildId(command: 'build' | 'serve'): string {
  if (command === 'serve') {
    return 'dev';
  }
  const rawBuildId =
    process.env.VITE_BUILD_ID ||
    process.env.GITHUB_SHA ||
    new Date().toISOString();
  return rawBuildId.replace(/[^A-Za-z0-9._-]/g, '-');
}

function emitVersionJsonPlugin(meta: {
  version: string;
  gitSha: string;
  shortSha: string;
  buildId: string;
  builtAt: string;
}): Plugin {
  return {
    name: 'd2df-emit-version-json',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify(meta, null, 2),
      });
    },
  };
}

export default defineConfig(({ command }) => {
  const appVersion = resolveAppVersion();
  const gitSha = resolveGitSha();
  const shortSha = /^[0-9a-f]{7,40}$/i.test(gitSha) ? gitSha.slice(0, 7) : gitSha;
  const buildId = resolveBuildId(command);
  const builtAt = command === 'serve' ? 'dev' : new Date().toISOString();

  return {
    base: './',
    define: {
      __D2DF_ENABLE_TEST_HOOK__: JSON.stringify(process.env.VITE_ENABLE_TEST_HOOK === '1'),
      __D2DF_APP_VERSION__: JSON.stringify(appVersion),
      __D2DF_GIT_SHA__: JSON.stringify(gitSha),
      __D2DF_BUILD_ID__: JSON.stringify(buildId),
      __D2DF_BUILT_AT__: JSON.stringify(builtAt),
    },
    plugins: [
      tailwindcss(),
      emitVersionJsonPlugin({
        version: appVersion,
        gitSha,
        shortSha,
        buildId,
        builtAt,
      }),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['icon.svg', 'apple-touch-icon.png', 'pwa-192x192.png', 'pwa-512x512.png', 'pwa-maskable-512x512.png'],
        manifest: {
          id: './',
          lang: 'en',
          name: 'Web Doom 2D Forever',
          short_name: 'WebDoom2DF',
          description: 'WebAssembly port of Doom 2D Forever with offline PWA mode, WebRTC P2P, and bridge crossplay.',
          theme_color: '#14181e',
          background_color: '#0d0f12',
          display: 'standalone',
          orientation: 'landscape',
          start_url: './',
          scope: './',
          categories: ['games', 'entertainment'],
          icons: [
            {
              src: './pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: './pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: './pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          skipWaiting: true,
          clientsClaim: true,
          cleanupOutdatedCaches: true,
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
          globIgnores: ['**/version.json'],
          maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
          runtimeCaching: [
            {
              urlPattern: /\/version\.json(\?.*)?$/i,
              handler: 'NetworkOnly',
            },
            {
              urlPattern: /doom2df\.wasm(\?.*)?$/i,
              handler: 'NetworkFirst',
              options: {
                cacheName: 'd2df-wasm-engine',
                networkTimeoutSeconds: 5,
                expiration: {
                  maxEntries: 2,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /\/assets\/manifest\.json(\?.*)?$/i,
              handler: 'NetworkFirst',
              options: {
                cacheName: 'd2df-assets-manifest',
                networkTimeoutSeconds: 3,
                expiration: {
                  maxEntries: 4,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /\/assets\/.*\.(pk3|wad|dfz|txt)(\?.*)?$/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'd2df-assets-pack',
                expiration: {
                  maxEntries: 32,
                  maxAgeSeconds: 60 * 60 * 24 * 90,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'gstatic-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: true,
          type: 'module',
        },
      }),
    ],
    server: {
      host: '0.0.0.0',
      port: 3000,
    },
    build: {
      target: 'es2022',
      outDir: 'dist',
      sourcemap: false,
    },
    optimizeDeps: {
      exclude: ['@audio/decode-mod'],
    },
  };
});
