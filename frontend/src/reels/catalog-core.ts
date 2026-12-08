// 색인을 만드는 순수 함수. import.meta.glob이 없는 node 테스트에서도 읽는다.
export interface CatalogEntry {
  id: string;
  owner: string;
  name: string;
  poster?: string;
  position: number;
}

// 빌드 때 reel.json에서 꺼낸 행(vite.config.ts의 reels-catalog 플러그인). 값은 아직 검사 전이다.
export interface CatalogRow {
  folder: string;
  repo?: unknown;
  status?: unknown;
  position?: unknown;
}

const folderOf = (path: string) => path.split('/')[2];
const isRepo = (r: unknown): r is { owner: string; name: string } =>
  typeof r === 'object' && r !== null && typeof (r as { owner?: unknown }).owner === 'string' && typeof (r as { name?: unknown }).name === 'string';

// 검수 상태가 approved인 편만, 피드와 같은 순서(position → id). 게이트의 다른 검사는 다시 하지 않는다 —
// 게이트에서 빠진 편을 가리키는 링크는 릴스 화면이 첫 편으로 연다.
export function buildCatalog(rows: CatalogRow[], poster: Record<string, string>): CatalogEntry[] {
  const posterOf = new Map(Object.entries(poster).map(([path, url]) => [folderOf(path), url]));
  return rows
    .flatMap((row): CatalogEntry[] => (row.status === 'approved' && isRepo(row.repo)
      ? [{ id: row.folder, owner: row.repo.owner, name: row.repo.name, poster: posterOf.get(row.folder), position: typeof row.position === 'number' ? row.position : Number.MAX_SAFE_INTEGER }]
      : []))
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

export function makeLookup(entries: CatalogEntry[]): (fullName: string) => string | undefined {
  const byName = new Map(entries.map((e) => [`${e.owner}/${e.name}`.toLowerCase(), e.id]));
  return (fullName) => byName.get(fullName.trim().toLowerCase());
}
