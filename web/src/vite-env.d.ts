/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_ENABLE_TEST_HOOK?: string;
  readonly VITE_DEFAULT_SIGNALING_URL?: string;
  readonly VITE_DEFAULT_BRIDGE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
