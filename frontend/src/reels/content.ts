import { screen, type ReelSource } from './gate';

// 폴더 하나가 한 편이다: content/<id>/reel.json + video.mp4 + poster.webp. 폴더를 더하면 코드 수정 없이 게이트를 거쳐 피드에 붙는다.
// reel.json은 문자열로 받아 직접 해석한다 — 한 편의 문법 오류가 빌드나 다른 편을 막지 않게.
const records = import.meta.glob<string>('./content/*/reel.json', { eager: true, query: '?raw', import: 'default' });
const videos = import.meta.glob<string>('./content/*/video.mp4', { eager: true, query: '?url', import: 'default' });
const posters = import.meta.glob<string>('./content/*/poster.webp', { eager: true, query: '?url', import: 'default' });

const folderOf = (path: string) => path.split('/')[2];

function sources(): ReelSource[] {
  const byFolder = (table: Record<string, string>) => new Map(Object.entries(table).map(([path, url]) => [folderOf(path), url]));
  const video = byFolder(videos);
  const poster = byFolder(posters);
  return Object.entries(records)
    .map(([path, raw]): ReelSource => {
      const folder = folderOf(path);
      const media = { folder, video: video.get(folder), poster: poster.get(folder) };
      try {
        return { ...media, record: JSON.parse(raw) };
      } catch (error) {
        return { ...media, record: null, parseError: error instanceof Error ? error.message : String(error) };
      }
    })
    .sort((a, b) => a.folder.localeCompare(b.folder));
}

export const feed = screen(sources());

if (feed.excluded.length) {
  console.info('[reels] 피드에서 뺀 편', feed.excluded);
}
