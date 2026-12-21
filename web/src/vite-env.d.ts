/// <reference types="vite/client" />

declare const __D2DF_BUILD_ID__: string;

interface ImportMetaEnv {
  readonly VITE_ENABLE_TEST_HOOK?: string;
  readonly VITE_DEFAULT_SIGNALING_URL?: string;
  readonly VITE_DEFAULT_BRIDGE_URL?: string;
  readonly VITE_BUILD_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
