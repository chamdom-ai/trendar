import rows from 'virtual:reels-catalog';
import { buildCatalog, makeLookup, rankedFirst } from './catalog-core';
import { useRankedFeed } from './ranked-feed';
import type { Reel } from './gate';

export type { CatalogEntry } from './catalog-core';

// 앱 화면(대시보드·목록)이 릴스 편을 찾는 가벼운 색인. 저장소 이름·상태·순서만 빌드 때 꺼내
// 영상 주소·대본·정보 글은 메인 번들에 들어오지 않는다(그건 릴스 화면 청크의 content.ts 몫).
const posters = import.meta.glob<string>('./content/*/poster.webp', { eager: true, query: '?url', import: 'default' });

const manual = buildCatalog(rows, posters);
const bundled = { entries: manual, lookup: makeLookup(manual) };
const cache = new WeakMap<Reel[], typeof bundled>();
export function useReelCatalog(enabled: boolean) {
  const { reels } = useRankedFeed(enabled);
  if (!enabled || !reels.length) return bundled;
  let result = cache.get(reels);
  if (!result) {
    const entries = rankedFirst(manual, reels.map(({id, repo, position, poster}) => ({id, repo, position, poster})));
    result = { entries, lookup: makeLookup(entries) };
    cache.set(reels, result);
  }
  return result;
}
