import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// 앱 화면이 쓰는 릴스 색인(virtual:reels-catalog). reel.json에서 저장소·검수 상태·순서만 꺼낸다.
// 문법이 깨진 편은 색인에서만 빠지고 빌드는 계속된다 — 피드 게이트(content.ts)가 편별로 격리하는 것과 같다.
function reelsCatalog(): Plugin {
  const publicId = 'virtual:reels-catalog';
  const resolvedId = `\0${publicId}`;
  const dir = fileURLToPath(new URL('./src/reels/content', import.meta.url));
  return {
    name: 'trendar-reels-catalog',
    resolveId: (id) => (id === publicId ? resolvedId : undefined),
    // 개발 서버에서 reel.json을 고치면 색인을 다시 만들고 화면을 새로 고친다.
    configureServer(server) {
      server.watcher.on('all', (_event, file) => {
        if (!normalizePath(file).startsWith(normalizePath(dir)) || !file.endsWith('reel.json')) return;
        const mod = server.moduleGraph.getModuleById(resolvedId);
        if (mod) server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: 'full-reload' });
      });
    },
    load(id) {
      if (id !== resolvedId) return undefined;
      this.addWatchFile(dir);
      const rows = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name, 'reel.json');
        if (!entry.isDirectory() || !existsSync(file)) continue;
        this.addWatchFile(file);
        try {
          const record = JSON.parse(readFileSync(file, 'utf8'));
          rows.push({ folder: entry.name, repo: record?.repo, status: record?.status, position: record?.position });
        } catch {
          this.warn(`reels-catalog: ${entry.name}/reel.json을 읽지 못해 색인에서 뺐어요`);
        }
      }
      return `export default ${JSON.stringify(rows)};`;
    },
  };
}

// 프론트는 상대경로 `/api/...`만 호출하고, dev 서버가 백엔드(4000)로 프록시한다.
// 공개 SSR 경로(트렌드·레포·OG·배지·/ko·sitemap)도 백엔드가 렌더하므로 함께 프록시한다. `/`는 SPA 유지.
// CLAUDE.md §4 규약.
export default defineConfig({
  plugins: [react(), reelsCatalog()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
      '^/(trending|repo|og|badge)(?:[/?]|$)': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
      '^/ko(?:[/?]|$)': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
      '^/sitemap\\.xml(?:\\?|$)': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
    },
  },
});
