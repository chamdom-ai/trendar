/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_USE_MOCK?: string;
  readonly VITE_ENABLE_REELS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

// vite.config.ts의 reels-catalog 플러그인이 만드는 릴스 색인.
declare module 'virtual:reels-catalog' {
  const rows: import('./reels/catalog-core').CatalogRow[];
  export default rows;
}
