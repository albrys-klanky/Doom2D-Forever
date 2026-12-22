import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  extractEndpointHost,
  formatCommitUrl,
  formatShortSha,
  normalizeVersionLabel,
  resolveBuildAndBackendInfo,
  type BuildInfoStorageLike,
} from './buildInfo';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');

function makeStorage(entries: Record<string, string>): BuildInfoStorageLike {
  const map = new Map<string, string>(Object.entries(entries));
  return {
    getItem(key: string): string | null {
      return map.has(key) ? map.get(key)! : null;
    },
  };
}

describe('buildInfo helpers', () => {
  it('normalizes version labels consistently', () => {
    expect(normalizeVersionLabel('1.0.0')).toBe('v1.0.0');
    expect(normalizeVersionLabel('v1.2.3')).toBe('v1.2.3');
    expect(normalizeVersionLabel('  2.0.0-beta.1  ')).toBe('v2.0.0-beta.1');
    expect(normalizeVersionLabel('')).toBe('v1.0.0');
  });

  it('formats short commit SHAs and GitHub commit links safely', () => {
    const sha = 'ABCDEF1234567890abcdef1234567890abcdef12';
    expect(formatShortSha(sha)).toBe('abcdef1');
    expect(formatCommitUrl(sha)).toBe(
      `https://github.com/albrys-klanky/Web-Doom2D-Forever/commit/${sha.toLowerCase()}`
    );
    expect(formatShortSha('local')).toBe('local');
    expect(formatCommitUrl('local')).toBeNull();
    expect(formatCommitUrl('not-a-hex-sha')).toBeNull();
  });

  it('extracts endpoint hosts cleanly', () => {
    expect(extractEndpointHost('wss://87-120-193-90.sslip.io/bridge')).toBe(
      '87-120-193-90.sslip.io'
    );
    expect(extractEndpointHost('http://localhost:8788')).toBe('localhost:8788');
    expect(extractEndpointHost('')).toBe('');
  });
});

describe('resolveBuildAndBackendInfo', () => {
  it('resolves full production GitHub Pages build and Proxy + WARP + Hybrid Server backend context', () => {
    const fullSha = '774d6fe9c1234567890abcdef1234567890abcde';
    const info = resolveBuildAndBackendInfo({
      appVersion: '1.0.0',
      gitSha: fullSha,
      buildId: '2475101-774d6fe',
      builtAt: '2026-12-22T02:00:00Z',
      defaultBridgeUrl: 'wss://87-120-193-90.sslip.io/bridge',
      defaultSignalingUrl: 'wss://87-120-193-90.sslip.io/signal',
      configuredBackendStack: 'd2df-bridge Proxy + Cloudflare WARP + Hybrid Server',
      configuredWarpInfo:
        'Cloudflare WARP (u-sing-box + nftables killswitch for bridge egress; hybrid server bypasses WARP)',
      configuredHybridServer:
        'Web-Doom2D-Forever Hybrid DM · 87.120.193.90:25666 (Native UDP + Web Bridge loopback)',
      storage: makeStorage({}),
    });

    expect(info.version).toBe('v1.0.0');
    expect(info.shortSha).toBe('774d6fe');
    expect(info.commitUrl).toBe(
      `https://github.com/albrys-klanky/Web-Doom2D-Forever/commit/${fullSha}`
    );
    expect(info.buildId).toBe('2475101-774d6fe');
    expect(info.isCustomBridge).toBe(false);
    expect(info.isCustomSignaling).toBe(false);
    expect(info.backendHost).toBe('87-120-193-90.sslip.io');
    expect(info.backendStack).toBe('d2df-bridge Proxy + Cloudflare WARP + Hybrid Server');
    expect(info.warpDetails).toContain('Cloudflare WARP');
    expect(info.hybridServerDetails).toContain('87.120.193.90:25666');
    expect(info.compactSummary).toBe(
      'd2df-bridge Proxy + Cloudflare WARP + Hybrid Server (87-120-193-90.sslip.io)'
    );
  });

  it('detects custom localStorage bridge overrides without falsely claiming default WARP routing', () => {
    const info = resolveBuildAndBackendInfo({
      appVersion: 'v1.0.0',
      gitSha: '1234567',
      defaultBridgeUrl: 'wss://87-120-193-90.sslip.io/bridge',
      defaultSignalingUrl: 'wss://87-120-193-90.sslip.io/signal',
      configuredBackendStack: 'd2df-bridge Proxy + Cloudflare WARP + Hybrid Server',
      configuredWarpInfo: 'Cloudflare WARP egress',
      configuredHybridServer: 'Web-Doom2D-Forever Hybrid DM · 87.120.193.90:25666',
      storage: makeStorage({
        d2df_bridge_url: 'wss://custom-bridge.example.com/ws',
        d2df_sig_url: 'wss://custom-sig.example.com/signal',
      }),
    });

    expect(info.isCustomBridge).toBe(true);
    expect(info.isCustomSignaling).toBe(true);
    expect(info.bridgeUrl).toBe('wss://custom-bridge.example.com/ws');
    expect(info.signalingUrl).toBe('wss://custom-sig.example.com/signal');
    expect(info.backendHost).toBe('custom-bridge.example.com');
    expect(info.backendStack).toBe('Custom Bridge Proxy (custom-bridge.example.com)');
    expect(info.warpDetails).toContain('Custom bridge endpoint');
    expect(info.hybridServerDetails).toContain('87.120.193.90:25666');
    expect(info.compactSummary).toBe('Custom Proxy (custom-bridge.example.com)');
  });

  it('falls back cleanly for local self-hosted builds without default proxy env vars', () => {
    const info = resolveBuildAndBackendInfo({
      appVersion: '1.0.0',
      gitSha: 'local',
      buildId: 'dev',
      builtAt: 'dev',
      defaultBridgeUrl: '',
      defaultSignalingUrl: '',
      configuredBackendStack: '',
      configuredWarpInfo: '',
      configuredHybridServer: '',
      storage: makeStorage({}),
    });

    expect(info.version).toBe('v1.0.0');
    expect(info.shortSha).toBe('local');
    expect(info.commitUrl).toBeNull();
    expect(info.isCustomBridge).toBe(false);
    expect(info.backendStack).toBe('Self-hosted / Local (no default proxy)');
    expect(info.compactSummary).toBe('Local / Self-hosted');
  });
});

describe('build metadata pipeline wiring', () => {
  it('defines version and git SHA constants and emits them in version.json via vite.config.ts', () => {
    const viteCfg = readFileSync(resolve(repoRoot, 'web/vite.config.ts'), 'utf8');
    expect(viteCfg).toContain('__D2DF_APP_VERSION__');
    expect(viteCfg).toContain('__D2DF_GIT_SHA__');
    expect(viteCfg).toContain('shortSha');
    expect(viteCfg).toContain("fileName: 'version.json'");
  });

  it('injects version, SHA, and Proxy + WARP + Hybrid Server backend context in pages.yml', () => {
    const pagesYml = readFileSync(resolve(repoRoot, '.github/workflows/pages.yml'), 'utf8');
    expect(pagesYml).toContain('VITE_APP_VERSION:');
    expect(pagesYml).toContain('VITE_GIT_SHA:');
    expect(pagesYml).toContain('VITE_BACKEND_STACK:');
    expect(pagesYml).toContain('VITE_BACKEND_WARP_INFO:');
    expect(pagesYml).toContain('VITE_BACKEND_HYBRID_SERVER:');
    expect(pagesYml).toContain('Cloudflare WARP');
    expect(pagesYml).toContain('Hybrid');
  });
});
