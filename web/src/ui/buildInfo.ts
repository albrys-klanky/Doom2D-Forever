// Build metadata (app version, git commit SHA, build ID) and active backend topology context
// (crossplay proxy, Cloudflare WARP egress routing, signaling server, and co-located hybrid server).

export const REPO_URL = 'https://github.com/albrys-klanky/Web-Doom2D-Forever';

export interface BuildInfoStorageLike {
  getItem(key: string): string | null;
}

export interface BuildInfoInput {
  appVersion?: string;
  gitSha?: string;
  buildId?: string;
  builtAt?: string;
  defaultBridgeUrl?: string;
  defaultSignalingUrl?: string;
  configuredBackendStack?: string;
  configuredWarpInfo?: string;
  configuredHybridServer?: string;
  storage?: BuildInfoStorageLike | null;
}

export interface BuildAndBackendInfo {
  version: string;
  gitSha: string;
  shortSha: string;
  commitUrl: string | null;
  buildId: string;
  builtAt: string;
  bridgeUrl: string;
  isCustomBridge: boolean;
  signalingUrl: string;
  isCustomSignaling: boolean;
  backendHost: string;
  backendStack: string;
  warpDetails: string;
  hybridServerDetails: string;
  compactSummary: string;
}

function readDefine(getter: () => string, fallback: string): string {
  try {
    const val = getter();
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  } catch {
    // Ignore outside Vite build-time define replacement
  }
  return fallback;
}

export function normalizeVersionLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'v1.0.0';
  return /^[0-9]/.test(trimmed) ? `v${trimmed}` : trimmed;
}

export function formatShortSha(gitSha: string): string {
  const trimmed = gitSha.trim();
  if (!trimmed) return 'local';
  return /^[0-9a-f]{7,40}$/i.test(trimmed) ? trimmed.slice(0, 7).toLowerCase() : trimmed;
}

export function formatCommitUrl(gitSha: string, repoUrl = REPO_URL): string | null {
  const trimmed = gitSha.trim();
  if (!/^[0-9a-f]{7,40}$/i.test(trimmed)) return null;
  return `${repoUrl.replace(/\/+$/, '')}/commit/${trimmed.toLowerCase()}`;
}

export function extractEndpointHost(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed;
  }
}

export function resolveBuildAndBackendInfo(input: BuildInfoInput = {}): BuildAndBackendInfo {
  const version = normalizeVersionLabel(
    input.appVersion ?? readDefine(() => __D2DF_APP_VERSION__, 'v1.0.0')
  );
  const gitSha = (input.gitSha ?? readDefine(() => __D2DF_GIT_SHA__, 'local')).trim() || 'local';
  const shortSha = formatShortSha(gitSha);
  const commitUrl = formatCommitUrl(gitSha);
  const buildId = (input.buildId ?? readDefine(() => __D2DF_BUILD_ID__, 'dev')).trim() || 'dev';
  const builtAt = (input.builtAt ?? readDefine(() => __D2DF_BUILT_AT__, 'dev')).trim() || 'dev';

  const env = (typeof import.meta !== 'undefined' && import.meta.env) || ({} as ImportMetaEnv);
  const defaultBridgeUrl = (input.defaultBridgeUrl ?? env.VITE_DEFAULT_BRIDGE_URL ?? '').trim();
  const defaultSignalingUrl = (input.defaultSignalingUrl ?? env.VITE_DEFAULT_SIGNALING_URL ?? '').trim();
  const configuredBackendStack = (input.configuredBackendStack ?? env.VITE_BACKEND_STACK ?? '').trim();
  const configuredWarpInfo = (input.configuredWarpInfo ?? env.VITE_BACKEND_WARP_INFO ?? '').trim();
  const configuredHybridServer = (
    input.configuredHybridServer ?? env.VITE_BACKEND_HYBRID_SERVER ?? ''
  ).trim();

  const storage =
    input.storage !== undefined
      ? input.storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;

  let storedBridgeUrl = '';
  let storedSignalingUrl = '';
  try {
    storedBridgeUrl = (storage?.getItem('d2df_bridge_url') || '').trim();
    storedSignalingUrl = (storage?.getItem('d2df_sig_url') || '').trim();
  } catch {
    // Ignore storage access errors in private sandboxes
  }

  const bridgeUrl = storedBridgeUrl || defaultBridgeUrl;
  const signalingUrl = storedSignalingUrl || defaultSignalingUrl;
  const isCustomBridge = Boolean(storedBridgeUrl && storedBridgeUrl !== defaultBridgeUrl);
  const isCustomSignaling = Boolean(storedSignalingUrl && storedSignalingUrl !== defaultSignalingUrl);
  const usingDefaultBackend = Boolean(bridgeUrl) && !isCustomBridge;
  const backendHost = extractEndpointHost(bridgeUrl || signalingUrl) || 'local';

  let backendStack: string;
  let warpDetails: string;
  let hybridServerDetails: string;

  if (isCustomBridge) {
    backendStack = `Custom Bridge Proxy (${backendHost})`;
    warpDetails = 'Custom bridge endpoint — egress routing depends on the remote host';
    hybridServerDetails = configuredHybridServer
      ? `Default hosted server: ${configuredHybridServer}`
      : 'Connect via in-game Server List or Network -> Native Bridge';
  } else if (usingDefaultBackend) {
    backendStack = configuredBackendStack || `d2df-bridge Proxy (${backendHost})`;
    warpDetails = configuredWarpInfo || 'Managed by bridge host';
    hybridServerDetails =
      configuredHybridServer || 'Not specified (use in-game Server List or Native Bridge)';
  } else {
    backendStack = 'Self-hosted / Local (no default proxy)';
    warpDetails = 'Not configured (direct local/browser networking)';
    hybridServerDetails = 'None configured (configure Bridge URL in Network drawer)';
  }

  const compactSummary = isCustomBridge
    ? `Custom Proxy (${backendHost})`
    : usingDefaultBackend
      ? configuredBackendStack
        ? `${configuredBackendStack} (${backendHost})`
        : `Proxy (${backendHost})`
      : 'Local / Self-hosted';

  return {
    version,
    gitSha,
    shortSha,
    commitUrl,
    buildId,
    builtAt,
    bridgeUrl,
    isCustomBridge,
    signalingUrl,
    isCustomSignaling,
    backendHost,
    backendStack,
    warpDetails,
    hybridServerDetails,
    compactSummary,
  };
}
