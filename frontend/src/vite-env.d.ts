/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_USE_MOCK?: string;
  readonly VITE_ENABLE_REELS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
