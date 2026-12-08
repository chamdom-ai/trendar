import rows from 'virtual:reels-catalog';
import { buildCatalog, makeLookup } from './catalog-core';

export type { CatalogEntry } from './catalog-core';

// 앱 화면(대시보드·목록)이 릴스 편을 찾는 가벼운 색인. 저장소 이름·상태·순서만 빌드 때 꺼내
// 영상 주소·대본·정보 글은 메인 번들에 들어오지 않는다(그건 릴스 화면 청크의 content.ts 몫).
const posters = import.meta.glob<string>('./content/*/poster.webp', { eager: true, query: '?url', import: 'default' });

export const reelCatalog = buildCatalog(rows, posters);
export const reelIdFor = makeLookup(reelCatalog);
