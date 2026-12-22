import { defineConfig, type Plugin } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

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

function emitVersionJsonPlugin(buildId: string): Plugin {
  return {
    name: 'd2df-emit-version-json',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify(
          {
            buildId,
            builtAt: new Date().toISOString(),
          },
          null,
          2
        ),
      });
    },
  };
}

export default defineConfig(({ command }) => {
  const buildId = resolveBuildId(command);
  return {
    base: './',
    define: {
      __D2DF_ENABLE_TEST_HOOK__: JSON.stringify(process.env.VITE_ENABLE_TEST_HOOK === '1'),
      __D2DF_BUILD_ID__: JSON.stringify(buildId),
    },
    plugins: [
      tailwindcss(),
      emitVersionJsonPlugin(buildId),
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
