// node --test src/reels/catalog.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalog, makeLookup, type CatalogRow } from './catalog-core.ts';

const rows: CatalogRow[] = [
  { folder: 'uv', repo: { owner: 'astral-sh', name: 'uv' }, status: 'approved', position: 20 },
  { folder: 'held', repo: { owner: 'x', name: 'held' }, status: 'held', position: 1 },
  { folder: 'pawn', repo: { owner: 'd3xvn', name: 'pawn' }, status: 'approved', position: 10 },
  { folder: 'broken', repo: 'not-an-object', status: 'approved', position: 5 },
];
const poster = { './content/uv/poster.webp': '/assets/uv.webp' };

test('approved이고 저장소가 온전한 편만 피드 순서대로 담고 포스터를 붙인다', () => {
  const entries = buildCatalog(rows, poster);
  assert.deepEqual(entries.map((e) => e.id), ['pawn', 'uv']);
  assert.equal(entries[1].poster, '/assets/uv.webp');
  assert.equal(entries[0].poster, undefined);
});

test('owner/name을 대소문자 구분 없이 찾고, 보류·없는 저장소는 찾지 않는다', () => {
  const find = makeLookup(buildCatalog(rows, poster));
  assert.equal(find('Astral-SH/UV'), 'uv');
  assert.equal(find(' d3xvn/pawn '), 'pawn');
  assert.equal(find('x/held'), undefined);
  assert.equal(find('astral-sh/ruff'), undefined);
  assert.equal(find('astral-sh'), undefined);
});
