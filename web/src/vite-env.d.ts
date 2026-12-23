/// <reference types="vite/client" />

declare const __D2DF_APP_VERSION__: string;
declare const __D2DF_GIT_SHA__: string;
declare const __D2DF_BUILD_ID__: string;
declare const __D2DF_BUILT_AT__: string;

interface ImportMetaEnv {
  readonly VITE_ENABLE_TEST_HOOK?: string;
  readonly VITE_APP_VERSION?: string;
  readonly VITE_GIT_SHA?: string;
  readonly VITE_BUILD_ID?: string;
  readonly VITE_DEFAULT_SIGNALING_URL?: string;
  readonly VITE_DEFAULT_BRIDGE_URL?: string;
  readonly VITE_BACKEND_STACK?: string;
  readonly VITE_BACKEND_WARP_INFO?: string;
  readonly VITE_BACKEND_HYBRID_SERVER?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
