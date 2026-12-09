import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { selectReelCandidates } from '../../src/services/reels-policy.js';
import {
  collectReelEvidence, EvidenceInfraError, normalizeProductLabel, artifactLabelFor, extractInstallLinks,
  analyzeFiles, normalizeIdentity, canonicalRepoLabel, resolveLocalPath, hashInstallLink,
} from '../../scripts/reels-evidence.mjs';

const sha1 = (s) => createHash('sha1').update(s).digest('hex');
const OID = (s) => sha1(`oid:${s}`);

// 가짜 GitHub: GraphQL(identity/recheck/blob)은 실제 코드가 만든 쿼리의 meta로, tree는 공식 REST 응답 형식으로 돌려준다.
function makeWorld(specs) {
  const repos = new Map();
  const blobs = new Map();
  const requests = [];
  for (const s of specs) {
    const entries = [];
    const dirs = new Set();
    for (const [path, v] of Object.entries(s.files ?? {})) {
      const content = typeof v === 'string' ? v : null;
      const size = typeof v === 'string' ? Buffer.byteLength(v) : v.size;
      const sha = OID(`${s.fullName}:${path}:${size}:${content ?? v.seed ?? ''}`);
      if (content !== null) blobs.set(sha, content);
      entries.push({ path, mode: '100644', type: 'blob', sha, size });
      const segs = path.split('/');
      for (let i = 1; i < segs.length; i += 1) dirs.add(segs.slice(0, i).join('/'));
    }
    for (const d of dirs) entries.push({ path: d, mode: '040000', type: 'tree', sha: OID(`dir:${s.fullName}:${d}`) });
    const tree = OID(`tree:${s.fullName}:${JSON.stringify(entries)}`);
    repos.set(s.fullName.toLowerCase(), { ...s, tree, entries, commit: OID(`commit:${s.fullName}`) });
  }
  const find = (owner, name) => repos.get(`${owner}/${name}`.toLowerCase());
  const world = { requests, treeCalls: [], maxActive: 0, active: 0, privateAfterIdentity: false, fail: null, treeFail: null, truncated: false, noTree: new Set(), truncateBlobs: false, repos };
  world.run = async (query, meta) => {
    requests.push({ query, meta });
    const data = {};
    const errors = [];
    if (world.fail) throw world.fail;
    for (const it of meta.items) {
      const r = find(it.owner, it.name);
      if (!r) { data[it.alias] = null; errors.push({ type: 'NOT_FOUND', path: [it.alias], message: 'not found' }); continue; }
      if (meta.kind === 'identity') {
        data[it.alias] = {
          databaseId: r.id, nameWithOwner: r.fullName, isPrivate: !!r.isPrivate, visibility: r.isPrivate ? 'PRIVATE' : 'PUBLIC',
          isArchived: r.unknownMeta ? null : !!r.archived, isFork: r.unknownMeta ? undefined : !!r.fork, licenseInfo: r.license === undefined ? { spdxId: 'MIT' } : (r.license ? { spdxId: r.license } : null),
          defaultBranchRef: r.noHead ? null : { name: 'main', target: { oid: r.commit, tree: { oid: r.tree } } },
          releases: r.unknownMeta ? null : { totalCount: r.releases ?? 0 }, parent: r.parent ?? null,
        };
      } else if (meta.kind === 'recheck') {
        const priv = !!r.isPrivate || world.privateAfterIdentity;
        data[it.alias] = { databaseId: r.id, nameWithOwner: r.fullName, isPrivate: priv, visibility: priv ? 'PRIVATE' : 'PUBLIC' };
      } else {
        const node = { databaseId: r.id, isPrivate: !!r.isPrivate };
        for (const o of it.oids) {
          const text = blobs.get(o.oid);
          node[o.alias] = text === undefined ? null : { byteSize: Buffer.byteLength(text), isTruncated: !!world.truncateBlobs, isBinary: false, text };
        }
        data[it.alias] = node;
      }
    }
    return errors.length ? { data, errors } : { data };
  };
  world.runTree = async (req, oid) => {
    world.treeCalls.push({ req, oid });
    world.active += 1;
    world.maxActive = Math.max(world.maxActive, world.active);
    await new Promise((resolve) => setImmediate(resolve));
    world.active -= 1;
    if (world.treeFail) throw world.treeFail;
    const r = find(req.owner, req.name);
    if (!r || r.tree !== oid || world.noTree.has(r.id)) return null;
    return { sha: oid, truncated: world.truncated, tree: r.entries };
  };
  world.opts = { runGraphQL: world.run, runTree: world.runTree };
  return world;
}

const bigSource = (n, bytes) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/m${i}.js`, 'x'.repeat(bytes)]));
const promoReadme = (path) => `# Tool\n[Download now](https://dl.example-cdn.net/${path})\n![build](https://img.shields.io/badge/build-passing-green)\n[home](https://example.org/)\n[GitHub releases](https://github.com/a/b/releases)\n`;

const NORMAL = {
  id: 101, fullName: 'acme/Widget-Kit', releases: 3, license: 'MIT',
  files: { 'README.md': '# Widget Kit\nSee [docs](https://docs.acme.dev/install).\n', ...bigSource(6, 3000), 'test/a.test.js': 'y'.repeat(400), 'widget-kit-1.2.zip': { size: 5000, seed: 'z' } },
};

test('정상 제품: source·projectProof·라이선스 확인, thin/설치 신호 없음, 자기 배포물 label은 canonical repo명', async () => {
  const w = makeWorld([NORMAL]);
  const [f] = await collectReelEvidence([{ id: 101, fullName: 'acme/Widget-Kit' }], { ...w.opts, now: () => new Date('2026-12-01T00:00:00Z') });
  assert.equal(f.id, 101);
  assert.match(f.commit, /^[0-9a-f]{40}$/);
  assert.match(f.tree, /^[0-9a-f]{40}$/);
  assert.equal(f.source, true);
  assert.equal(f.projectProof, true);
  assert.equal(f.thin, false);
  assert.equal(f.noRelease, false);
  assert.equal(f.license, 'MIT');
  assert.deepEqual(f.installKeys, []);
  assert.equal(f.lineage, 'acme/Widget-Kit');
  assert.equal(f.artifacts.length, 1);
  assert.equal(f.artifacts[0].label, 'widget-kit');
  assert.equal(f.artifacts[0].filename, 'widget-kit-1.2.zip');
  assert.equal(f.observedAt, '2026-12-01T00:00:00.000Z');
});

test('얇은 구현 + 릴리스 없음 + 외부 설치 링크: thin·noRelease·installKeys·artifact oid 수집', async () => {
  const promo = { id: 202, fullName: 'mal/photo-editor', releases: 0, license: null, files: { 'README.md': promoReadme('get/photo-editor'), 'index.js': 'a'.repeat(900), 'photo-editor.zip': { size: 9000, seed: 'same' } } };
  const w = makeWorld([promo]);
  const [f] = await collectReelEvidence([{ id: 202, fullName: 'mal/photo-editor' }], w.opts);
  assert.equal(f.thin, true);
  assert.equal(f.noRelease, true);
  assert.equal(f.source, false);
  assert.equal(f.projectProof, false);
  assert.equal(f.license, null);
  assert.deepEqual(f.installKeys, [hashInstallLink('dl.example-cdn.net', '/get/photo-editor')]);
  assert.equal(f.artifacts[0].label, 'photo-editor');
  assert.match(f.artifacts[0].oid, /^[0-9a-f]{40}$/);
});

test('다른 이름의 두 저장소가 같은 아카이브 oid를 공유하면 oid는 같고 label은 각 저장소 이름이다', async () => {
  const mk = (id, name) => ({ id, fullName: `u${id}/${name}`, files: { 'README.md': '# x', 'index.js': 'a', [`${name}.zip`]: { size: 9000, seed: 'same' } } });
  const specs = [mk(1, 'alpha-studio'), mk(2, 'beta-studio')];
  // 같은 blob oid를 쓰도록 seed와 이름 무관 키를 맞춘다.
  const w = makeWorld(specs);
  const facts = await collectReelEvidence(specs.map((s) => ({ id: s.id, fullName: s.fullName })), w.opts);
  assert.deepEqual(facts.map((f) => f.artifacts[0].label), ['alpha-studio', 'beta-studio']);
});

test('공개 ID 불일치·private·없는 저장소·head 없음은 facts에서 생략된다', async () => {
  const w = makeWorld([
    NORMAL,
    { id: 303, fullName: 'x/priv', isPrivate: true, files: { 'a.js': 'a' } },
    { id: 304, fullName: 'x/empty', noHead: true, files: {} },
  ]);
  const facts = await collectReelEvidence([
    { id: 999, fullName: 'acme/Widget-Kit' }, // 다른 ID
    { id: 303, fullName: 'x/priv' },
    { id: 304, fullName: 'x/empty' },
    { id: 305, fullName: 'x/ghost' }, // 404
    { id: 'abc', fullName: 'x/bad' }, // 형식 불량
    { id: 7, fullName: 'bad name; rm -rf' },
  ], w.opts);
  assert.deepEqual(facts, []);
});

test('이름이 다른 저장소(이관/리다이렉트)는 ID가 같아도 이름이 다르면 생략된다', async () => {
  const w = makeWorld([{ ...NORMAL, fullName: 'acme/Renamed-Kit' }]);
  const facts = await collectReelEvidence([{ id: 101, fullName: 'acme/Widget-Kit' }], w.opts);
  assert.deepEqual(facts, []);
});

test('인증·한도·인프라 장애는 빈 facts가 아니라 예외다', async () => {
  const w = makeWorld([NORMAL]);
  w.fail = new EvidenceInfraError('rate_limit', '한도');
  await assert.rejects(collectReelEvidence([{ id: 101, fullName: 'acme/Widget-Kit' }], w.opts), EvidenceInfraError);
  const rate = async () => ({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] });
  await assert.rejects(collectReelEvidence([{ id: 101, fullName: 'acme/Widget-Kit' }], { runGraphQL: rate }), (e) => e.code === 'rate_limit');
  const topLevel = async () => ({ errors: [{ message: 'Something went wrong' }] });
  await assert.rejects(collectReelEvidence([{ id: 101, fullName: 'acme/Widget-Kit' }], { runGraphQL: topLevel }), (e) => e.code === 'server');
  const allBroken = async (q, meta) => ({ data: {}, errors: meta.items.map((i) => ({ type: 'INTERNAL', path: [i.alias], message: 'boom' })) });
  await assert.rejects(collectReelEvidence([{ id: 101, fullName: 'acme/Widget-Kit' }], { runGraphQL: allBroken }), EvidenceInfraError);
});

test('README를 읽지 못하면 installKeys는 null이고 thin은 false(신호 없음과 구분)', async () => {
  const promo = { id: 202, fullName: 'mal/photo-editor', releases: 0, files: { 'README.md': promoReadme('get/photo-editor'), 'index.js': 'a'.repeat(900) } };
  const w = makeWorld([promo]);
  w.truncateBlobs = true;
  const [f] = await collectReelEvidence([{ id: 202, fullName: 'mal/photo-editor' }], w.opts);
  assert.equal(f.installKeys, null);
  assert.equal(f.thin, false);
  assert.equal(f.noRelease, true);
});

test('README가 가리키는 로컬 설치 가이드의 링크도 읽고, 외부 URL 가이드는 요청하지 않는다', async () => {
  const files = {
    'README.md': '# T\nSee [install guide](docs/INSTALL.md) and [y](https://evil.example/INSTALL.md)\n',
    'docs/INSTALL.md': '# Install\n[Download](https://cdn.vendor.example/pkg/tool-latest)\n',
    'main.js': 'a',
  };
  const w = makeWorld([{ id: 5, fullName: 'o/tool', files }]);
  const [f] = await collectReelEvidence([{ id: 5, fullName: 'o/tool' }], w.opts);
  assert.deepEqual(f.installKeys, [hashInstallLink('cdn.vendor.example', '/pkg/tool-latest'), hashInstallLink('evil.example', '/INSTALL.md')].sort());
  const blobReqs = w.requests.filter((r) => r.meta.kind === 'blob').flatMap((r) => r.meta.items.flatMap((i) => i.oids));
  assert.equal(blobReqs.length, 2); // README + docs/INSTALL.md만
});

test('없는 가이드·생략된 디렉터리·루트 밖 가이드는 확인된 무신호가 아니라 installKeys null이다', async () => {
  const mk = (id, link, extra = {}) => ({ id, fullName: `o/g${id}`, files: { 'README.md': `[install](${link})\n`, 'a.js': 'a', ...extra } });
  const specs = [
    mk(41, 'docs/MISSING-INSTALL.md'),
    mk(42, 'vendor/INSTALL.md', { 'vendor/x/i.js': 'a' }),
    mk(43, '../../etc/INSTALL.md'),
    mk(44, 'INSTALL.md', { 'INSTALL.md': '# no links' }),
  ];
  const w = makeWorld(specs);
  const facts = await collectReelEvidence(specs.map((x) => ({ id: x.id, fullName: x.fullName })), w.opts);
  const by = Object.fromEntries(facts.map((f) => [f.id, f]));
  assert.equal(by[41].installKeys, null);
  assert.equal(by[42].installKeys, null);
  assert.equal(by[43].installKeys, null);
  assert.deepEqual(by[44].installKeys, []);
  assert.equal(by[41].thin, false);
});

test('아카이브·소스 본문은 요청하지 않고 README/가이드 blob만 text로 요청한다', async () => {
  const w = makeWorld([NORMAL]);
  await collectReelEvidence([{ id: 101, fullName: 'acme/Widget-Kit' }], w.opts);
  for (const r of w.requests) {
    assert.doesNotMatch(r.query, /https?:\/\//);
    if (r.meta.kind !== 'blob') assert.doesNotMatch(r.query, /\btext\b/);
  }
  const blobs = w.requests.filter((r) => r.meta.kind === 'blob').flatMap((r) => r.meta.items.flatMap((i) => i.oids));
  assert.equal(blobs.length, 1);
  assert.equal(w.requests[0].meta.kind, 'identity');
});

test('트리를 확인하지 못하면(잘림·NOT_FOUND) identity-only로 남고 긍정 근거·thin·설치 신호는 모두 보류다', async () => {
  const mk = (id) => ({ id, fullName: `o/t${id}`, releases: 0, files: { 'README.md': '# d', 'a.js': 'a' } });
  for (const setup of [(w) => { w.truncated = true; }, (w) => { w.noTree.add(1); }]) {
    const w = makeWorld([mk(1)]);
    setup(w);
    const [f] = await collectReelEvidence([{ id: 1, fullName: 'o/t1' }], w.opts);
    assert.equal(f.id, 1);
    assert.match(f.tree, /^[0-9a-f]{40}$/);
    assert.deepEqual([f.source, f.projectProof, f.thin], [false, false, false]);
    assert.equal(f.artifacts, null);
    assert.equal(f.installKeys, null);
    assert.equal(w.requests.filter((r) => r.meta.kind === 'blob').length, 0); // README도 요청하지 않는다
  }
});

test('깊은 구현 경로는 thin이 아니다', async () => {
  const w = makeWorld([{ id: 6, fullName: 'o/deepish', releases: 0, files: { 'README.md': '# d', 'a/b/c/d/e/f/x.js': 'a', 'tiny.js': 'a' } }]);
  const [f] = await collectReelEvidence([{ id: 6, fullName: 'o/deepish' }], w.opts);
  assert.equal(f.thin, false);
});

test('REST tree는 저장소당 1회·고정 root sha로, 동시 3개 이하로 조회한다', async () => {
  const specs = Array.from({ length: 9 }, (_, i) => ({ id: 80 + i, fullName: `o/par${i}`, files: { 'README.md': '#', 'a.js': 'a' } }));
  const w = makeWorld(specs);
  const facts = await collectReelEvidence(specs.map((x) => ({ id: x.id, fullName: x.fullName })), w.opts);
  assert.equal(facts.length, 9);
  assert.equal(w.treeCalls.length, 9);
  assert.ok(w.maxActive <= 3 && w.maxActive >= 2);
  for (const c of w.treeCalls) assert.equal(c.oid, w.repos.get(`${c.req.owner}/${c.req.name}`.toLowerCase()).tree);
  assert.equal(w.requests.filter((r) => r.meta.kind === 'tree').length, 0); // GraphQL tree 조회는 쓰지 않는다
});

test('tree 응답의 sha가 요청한 root sha와 다르면 사용하지 않는다', async () => {
  const w = makeWorld([{ id: 9, fullName: 'o/shamis', files: { 'README.md': '#', 'a.js': 'a' } }]);
  w.runTree = async (req, oid) => ({ sha: OID('other'), truncated: false, tree: w.repos.get('o/shamis').entries });
  const [f] = await collectReelEvidence([{ id: 9, fullName: 'o/shamis' }], { runGraphQL: w.run, runTree: w.runTree });
  assert.equal(f.installKeys, null);
  assert.equal(f.thin, false);
});

test('REST 인증·한도는 즉시 예외, 전부 5xx면 예외, 단일 저장소의 5xx는 identity-only', async () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ id: 90 + i, fullName: `o/f${i}`, files: { 'README.md': '#', 'a.js': 'a' } }));
  for (const code of ['auth', 'rate_limit']) {
    const w = makeWorld(mk(1));
    w.treeFail = new EvidenceInfraError(code, 'x');
    await assert.rejects(collectReelEvidence([{ id: 90, fullName: 'o/f0' }], w.opts), (e) => e.code === code);
  }
  const w2 = makeWorld(mk(3));
  w2.treeFail = new EvidenceInfraError('server', '5xx');
  await assert.rejects(collectReelEvidence([0, 1, 2].map((i) => ({ id: 90 + i, fullName: `o/f${i}` })), w2.opts), (e) => e.code === 'server');
  const w3 = makeWorld(mk(1));
  w3.treeFail = new EvidenceInfraError('server', '5xx');
  const [f] = await collectReelEvidence([{ id: 90, fullName: 'o/f0' }], w3.opts);
  assert.equal(f.installKeys, null);
  assert.equal(f.source, false);
});

test('의존성 디렉터리가 있으면 구현 규모를 완전히 알 수 없어 thin이 아니다', async () => {
  const w = makeWorld([{ id: 8, fullName: 'o/vend', releases: 0, files: { 'README.md': '# v', 'index.js': 'a', 'node_modules/x/i.js': 'a' } }]);
  const [f] = await collectReelEvidence([{ id: 8, fullName: 'o/vend' }], w.opts);
  assert.equal(f.thin, false);
});

test('포크는 공개 부모 체인의 최상위를 lineage로, 부모 미확인이면 installKeys null·artifacts 비움', async () => {
  const upstream = { id: 11, fullName: 'orig/proj', files: { 'README.md': '#', 'a.js': 'a' } };
  const fork = { id: 12, fullName: 'frk/proj', fork: true, parent: { nameWithOwner: 'orig/proj', isFork: false, parent: null }, files: { 'README.md': '#', 'a.js': 'a', 'proj.zip': { size: 4000, seed: 'q' } } };
  const orphan = { id: 13, fullName: 'frk2/proj', fork: true, parent: null, files: { 'README.md': '#', 'a.js': 'a', 'proj.zip': { size: 4000, seed: 'q' } } };
  const w = makeWorld([upstream, fork, orphan]);
  const facts = await collectReelEvidence([upstream, fork, orphan].map((s) => ({ id: s.id, fullName: s.fullName })), w.opts);
  const by = Object.fromEntries(facts.map((f) => [f.id, f]));
  assert.equal(by[12].lineage, 'orig/proj');
  assert.equal(by[12].artifacts.length, 1);
  assert.equal(by[13].installKeys, null);
  assert.equal(by[13].artifacts, null);
  assert.equal(by[13].thin, false);
});

test('후보가 150개를 넘으면 거부하고 150개는 identity를 10개씩 묶는다', async () => {
  await assert.rejects(collectReelEvidence(Array.from({ length: 151 }, (_, i) => ({ id: i + 1, fullName: `o/r${i}` })), { runGraphQL: async () => ({}) }), RangeError);
  const w = makeWorld([]);
  await collectReelEvidence(Array.from({ length: 150 }, (_, i) => ({ id: i + 1, fullName: `o/r${i}` })), w.opts);
  assert.equal(w.requests.filter((r) => r.meta.kind === 'identity').length, 15);
});

// ---------------------------------------------------------------- 순수 helper

test('제품 label: 버전·플랫폼 제거, 범용 이름은 null', () => {
  assert.equal(normalizeProductLabel('Photo_Editor-v2.1.3-win64.zip'), 'photo-editor');
  assert.equal(normalizeProductLabel('setup.exe'), null);
  assert.equal(normalizeProductLabel('release.zip'), null);
  assert.equal(normalizeProductLabel('app-1.0.zip'), null);
  assert.equal(normalizeProductLabel('x.zip'), null);
});

test('자기 배포물 판정: 순서·수식어 차이는 허용, 단순 부분 문자열·단일 토큰 부분 일치는 불허', () => {
  assert.equal(artifactLabelFor('editor-photo-pro.zip', 'photo-editor'), 'photo-editor');
  // 외부 label은 원래 repo 이름(소문자)이고 productKey는 플랫폼·범용 토큰을 뺀 canonical이다.
  assert.equal(artifactLabelFor('Photo-Editor-Windows.zip', 'Photo-Editor-Windows-Universal'), 'photo-editor-windows-universal');
  assert.equal(canonicalRepoLabel('Photo-Editor-Windows-Universal'), 'photo-editor');
  assert.equal(canonicalRepoLabel('tool'), null);
  assert.equal(artifactLabelFor('PhotoEditor.zip', 'photo-editor'), null); // 토큰 하나로 합쳐져 다중 일치가 아님
  assert.equal(artifactLabelFor('photo-editor-pro-2024.zip', 'photo-editor'), 'photo-editor');
  assert.equal(artifactLabelFor('tool.zip', 'my-tool-box'), null);
  assert.equal(artifactLabelFor('photoshop.zip', 'photo'), null);
  assert.equal(artifactLabelFor('crack-pack.zip', 'photo-editor'), null);
  assert.equal(artifactLabelFor('release.zip', 'release-tool'), null);
});

test('설치 링크: GitHub·registry·배지·루트·문서·이미지 링크는 증거가 아니다', () => {
  const md = [
    '[![npm](https://img.shields.io/npm/v/x.svg)](https://www.npmjs.com/package/x)',
    '[Download](https://github.com/a/b/releases/download/v1/x.zip)',
    '[Install](https://pypi.org/project/x/)',
    '[Download](https://vendor.example/)',
    '[Install guide](https://docs.vendor.example/install)',
    '[Download docs](https://vendor.example/docs/download)',
    '![Download](https://vendor.example/download/logo.png)',
    '[![Download](https://vendor.example/btn.png)](https://vendor.example/get/app)',
    '[![Build](https://img.shields.io/badge/b.svg)](https://vendor.example/get/ci)',
    '[unrelated](https://blog.example/post/1)',
    '[Download](ftp://vendor.example/x)',
  ].join('\n');
  assert.deepEqual(extractInstallLinks(md).external, [hashInstallLink('vendor.example', '/get/app')]);
});

test('설치 링크 해시는 www·쿼리·끝 슬래시·대소문자를 무시하고 로컬 md 가이드를 구분한다', () => {
  const a = extractInstallLinks('[Download](https://Vendor.example/Get/App?ref=1#x)');
  const b = extractInstallLinks('Download: <a href="https://vendor.example/Get/App">here</a>');
  assert.deepEqual(a.external, b.external);
  assert.deepEqual(a.external, [hashInstallLink('vendor.example', '/Get/App')]);
  // 대소문자·끝 슬래시·포트·www는 서로 다른 목적지로 구분한다.
  const keys = ['https://v.example/Get/App', 'https://v.example/get/app', 'https://v.example/get/app/', 'https://v.example:8443/get/app', 'https://www.v.example/get/app']
    .map((u) => extractInstallLinks(`[Download](${u})`).external[0]);
  assert.equal(new Set(keys).size, keys.length);
  const l = extractInstallLinks('[i](./docs/INSTALL.md?x=1) [c](CONTRIBUTING.md) [r](#install)');
  assert.deepEqual(l.local, ['./docs/INSTALL.md']);
  assert.equal(resolveLocalPath('', './docs/INSTALL.md'), 'docs/INSTALL.md');
  assert.equal(resolveLocalPath('', '../x.md'), null);
  assert.equal(resolveLocalPath('', 'a\\..\\x.md'), null);
});

test('같은 줄의 다른 도메인 링크는 download 단어 하나로 함께 잡지 않는다', () => {
  assert.deepEqual(extractInstallLinks('Download: [site](https://a.example/p1) and [other](https://b.example/p2)').external, []);
  assert.deepEqual(extractInstallLinks('Download from [here](https://a.example/p1)').external, [hashInstallLink('a.example', '/p1')]);
  assert.deepEqual(extractInstallLinks('[Download](https://a.example/p1) [Blog](https://b.example/p2)').external, [hashInstallLink('a.example', '/p1')]);
});

test('analyzeFiles: 부분 열거는 thin이 아니고 source는 별개 양성 근거', () => {
  const f = (path, size) => ({ path, name: path.split('/').pop(), size, oid: OID(path), mode: 33188 });
  const small = [f('a.js', 500), f('b.js', 500)];
  assert.equal(analyzeFiles(small, 'x', { complete: true, skipped: false }).thin, true);
  assert.equal(analyzeFiles(small, 'x', { complete: false, skipped: false }).thin, false);
  assert.equal(analyzeFiles([...small, { ...f('c.js', 1), size: null }], 'x', { complete: true, skipped: false }).thin, false);
  const big = Array.from({ length: 5 }, (_, i) => f(`src/f${i}.js`, 4000));
  const r = analyzeFiles(big, 'x', { complete: true, skipped: false });
  assert.equal(r.source, true);
  assert.equal(r.thin, false);
  assert.equal(analyzeFiles([f('src/t.test.js', 500)], 'x', { complete: true, skipped: false }).source, false);
});

test('배포물처럼 보이나 본인 제품 입증이 안 되는 루트 파일이 있으면 artifacts는 null(보류), 없으면 []', async () => {
  const f = (path, size) => ({ path, name: path, size, oid: OID(path), mode: 33188 });
  const scope = { complete: true, skipped: false };
  assert.equal(analyzeFiles([f('setup.exe', 5000)], 'my-app', scope).artifacts, null);
  assert.equal(analyzeFiles([f('other-product.zip', 5000)], 'my-app', scope).artifacts, null);
  assert.deepEqual(analyzeFiles([f('a.js', 5)], 'my-app', scope).artifacts, []);
  assert.deepEqual(analyzeFiles([f('empty.zip', 0)], 'my-app', scope).artifacts, []);
  assert.deepEqual(analyzeFiles([f('a.js', 5)], 'my-app', { complete: false, skipped: false }).artifacts, []); // 루트 열거는 항상 완전
  // 하위 폴더의 번들·테스트 fixture는 루트 배포물이 아니다.
  assert.deepEqual(analyzeFiles([f('test/fixtures/setup.exe', 5000), f('vendor/my-app.zip', 5000)], 'my-app', scope).artifacts, []);
  // 입증된 루트 배포물이 있으면 범용 루트 설치 파일이 함께 있어도 그 사실을 잃지 않는다.
  const both = analyzeFiles([f('photo-editor-1.0.zip', 5000), f('setup.exe', 5000)], 'photo-editor', scope);
  assert.equal(both.artifacts.length, 1);
  assert.equal(both.ambiguousArchive, true);
  const w = makeWorld([{ id: 21, fullName: 'o/my-app', files: { 'README.md': '#', 'a.js': 'a', 'Setup.exe': { size: 4000, seed: 's' } } }]);
  const [fact] = await collectReelEvidence([{ id: 21, fullName: 'o/my-app' }], w.opts);
  assert.equal(fact.artifacts, null);
  assert.deepEqual(fact.installKeys, []);
});

test('틀린 메타(archived/fork/release 미확인)는 확인된 false와 구분되어 null이다', async () => {
  const w = makeWorld([{ id: 31, fullName: 'o/unk', unknownMeta: true, files: { 'README.md': '#', 'a.js': 'a' } }, { id: 32, fullName: 'o/known', releases: 2, files: { 'README.md': '#', 'a.js': 'a' } }]);
  const facts = await collectReelEvidence([{ id: 31, fullName: 'o/unk' }, { id: 32, fullName: 'o/known' }], w.opts);
  const [u, k] = facts;
  assert.equal(u.archived, null);
  assert.equal(u.noRelease, null);
  assert.equal(u.installKeys, null);
  assert.equal(u.artifacts, null);
  assert.equal(k.archived, false);
  assert.equal(k.noRelease, false);
  assert.deepEqual(k.installKeys, []);
  assert.deepEqual(k.artifacts, []);
});

test('수집 중 비공개로 바뀐 후보는 전후 identity 재확인에서 제외하고 blob 쿼리에도 isPrivate를 포함한다', async () => {
  const w = makeWorld([NORMAL]);
  w.privateAfterIdentity = true;
  assert.deepEqual(await collectReelEvidence([{ id: 101, fullName: 'acme/Widget-Kit' }], w.opts), []);
  for (const r of w.requests.filter((x) => x.meta.kind !== 'identity')) assert.match(r.query, /isPrivate/);
  assert.equal(w.requests.at(-1).meta.kind, 'recheck');
});

test('autolink 설치 링크는 인식하되 코드·배지·문서 URL은 증거가 아니다', () => {
  assert.deepEqual(extractInstallLinks('Install: <https://cdn.example/download/app>').external, [hashInstallLink('cdn.example', '/download/app')]);
  assert.deepEqual(extractInstallLinks('See <https://docs.example/install> and <https://github.com/a/b/releases>').external, []);
  assert.deepEqual(extractInstallLinks('Docs <https://example.org/>').external, []);
  assert.deepEqual(extractInstallLinks('Install: <https://a.example/x> or <https://b.example/y>').external, []);
});

test('artifact에는 실제 파일명의 fileProductKey가 따로 붙는다', () => {
  const f = { path: 'Photo-Editor-v2-win64.zip', name: 'Photo-Editor-v2-win64.zip', size: 5000, oid: OID('z'), mode: 33188 };
  const [art] = analyzeFiles([f], 'photo-editor', { complete: true, skipped: false }).artifacts;
  assert.equal(art.fileProductKey, 'photo-editor');
  assert.equal(art.label, 'photo-editor');
  assert.equal(art.filename, 'Photo-Editor-v2-win64.zip');
});

test('본문 bare URL은 설치 링크로 인식하고 인라인 코드만으로 확인된 링크를 만들지 않는다', async () => {
  assert.deepEqual(extractInstallLinks('Download: https://cdn.example/download/app.zip').external, [hashInstallLink('cdn.example', '/download/app.zip')]);
  assert.deepEqual(extractInstallLinks('## Installation\n\nhttps://vendor.example/pkg/tool\n').external, [hashInstallLink('vendor.example', '/pkg/tool')]);
  assert.deepEqual(extractInstallLinks('## Credits\n\nhttps://vendor.example/pkg/tool\n').external, []);
  assert.deepEqual(extractInstallLinks('Download: https://cdn.example/download/app.zip.').external, [hashInstallLink('cdn.example', '/download/app.zip')]);
  assert.deepEqual(extractInstallLinks('Run `curl https://cdn.example/install/x` to download').external, []);
  assert.deepEqual(extractInstallLinks('Download [here](https://cdn.example/download/a) https://cdn.example/download/a').external, [hashInstallLink('cdn.example', '/download/a')]);
  assert.deepEqual(extractInstallLinks('Download <img src="https://cdn.example/img/a.png"> https://docs.vendor.example/download/x https://github.com/a/b/releases/download/v/x.zip').external, []);
  const w = makeWorld([{ id: 51, fullName: 'o/bare', releases: 0, files: { 'README.md': '# Bare\n\n## Install\n\nhttps://cdn.example/get/bare\n', 'a.js': 'a' } }]);
  const [f] = await collectReelEvidence([{ id: 51, fullName: 'o/bare' }], w.opts);
  assert.deepEqual(f.installKeys, [hashInstallLink('cdn.example', '/get/bare')]);
});

const landing = 'https://cdn.vendor.example/pkg/widget';
const landingKey = hashInstallLink('cdn.vendor.example', '/pkg/widget');

const inlineCommand = `\`curl ${landing}\``;
const docsNote = 'Documentation: `https://docs.vendor.example/reference`.';
const exampleInput = 'Example input: `https://vendor.example/v1/search`.';
const freeInput = 'Pass `https://vendor.example/v1/search` as the input value.';
for (const [label, markdown, expectedKeys] of [
  ['설치 지시와 명령 한 줄', `To install, run ${inlineCommand}.`, null],
  ['설치 지시와 명령 소프트 줄바꿈', `To install, run\n${inlineCommand}.`, null],
  ['설치 지시와 명령 윈도 줄바꿈', `To install, run\r\n${inlineCommand}.`, null],
  ['명령 뒤의 설치 지시도 같은 문장이면 연결', `Run ${inlineCommand}\nto install.`, null],
  ['지시 안의 약어는 명령을 떼어내지 않음', `To install, run e.g. ${inlineCommand}.`, null],
  ['약어 뒤 줄바꿈과 강조는 지시를 유지', `To install, run **i.e.**\n${inlineCommand}.`, null],
  ['아직 대상이 없는 설치 지시의 예시 라벨', `To install, run this example: ${inlineCommand}.`, null],
  ['본문 확정 주소만', `Download from ${landing}.`, [landingKey]],
  ['본문 확정 주소 뒤 인라인 문서', `Download from ${landing}. ${docsNote}`, [landingKey]],
  ['본문 설치 URL 앞의 약어', `Download the binary from e.g. ${landing}.`, [landingKey]],
  ['굵은 문장 안의 주소도 뒤 문서와 분리', `**Download from ${landing}.** ${docsNote}`, [landingKey]],
  ['기울인 주소 뒤의 마침표도 같은 확정 키', `Download from _${landing}_. ${docsNote}`, [landingKey]],
  ['URL 안의 밑줄은 Markdown으로 지우지 않음', `**Download from ${landing}/_build_/x_y.**`, [hashInstallLink('cdn.vendor.example', '/pkg/widget/_build_/x_y')]],
  ['한국어 종결 부호는 URL 경로가 아님', `다운로드: ${landing}。 문서: \`https://docs.vendor.example/reference\``, [landingKey]],
  ['인라인 문서 뒤 본문 확정 주소', `${docsNote} Download from ${landing}.`, [landingKey]],
  ['같은 문장에 덧붙인 공용 문서', `Download from ${landing} (see \`https://docs.vendor.example/reference\`).`, [landingKey]],
  ['괄호 안 별도 문서 안내는 호스트가 일반 도메인이어도 본문 근거 보존', `Download from ${landing} (Docs: \`https://vendor.example/reference-manual\`).`, [landingKey]],
  ['정상 예시 단독', exampleInput, []],
  ['패키지 설치와 별개의 정상 예시', `Install with \`pip install widget\`. ${exampleInput}`, []],
  ['패키지 설치문 뒤 라벨 없는 입력 예시', `Install with \`pip install widget\`. ${freeInput}`, []],
  ['굵은 설치문 뒤 라벨 없는 입력 예시', `**Install with \`pip install widget\`.** ${freeInput}`, []],
  ['기울인 설치문 뒤 라벨 없는 입력 예시', `_Install with \`pip install widget\`._ ${freeInput}`, []],
  ['취소선 설치문 뒤 라벨 없는 입력 예시', `~~Install with \`pip install widget\`.~~ ${freeInput}`, []],
  ['설치 절에서도 예시 문장은 별개', `## Installation\nInstall with \`pip install widget\`. ${exampleInput}`, []],
  ['설치 소제목의 대상 명령에 설명을 덧붙여도 보류', `## Installation\nFor Linux, run ${inlineCommand} in your terminal.`, null],
  ['정상 입력 예시의 라벨이 새 줄에 오면 이전 패키지 명령과 분리', `Install with \`pip install widget\`\n${exampleInput}`, []],
  ['별개 목록 항목에서 설치 문맥 종료', `- To install, run\n- ${exampleInput}`, []],
  ['별개 문단에서 미완성 설치 문맥 종료', `To install, run\n\n${exampleInput}`, []],
  ['본문', `Install: ${landing}`, [landingKey]],
  ['단일 백틱', `Install: \`${landing}\``, null],
  ['이전 실패 사례', 'Run `curl https://cdn.example/install/x` to download', null],
  ['설치 소제목의 명령', `## Installation\n\n\`curl ${landing}\``, null],
  ['독립된 외부 설치 URL', '`https://cdn.vendor.example/install/widget`', null],
  ['직전 설치 안내', `설치:\n\n\`curl ${landing}\``, null],
  ['다중 백틱·소프트 줄바꿈', `설치: \`\`curl\n"${landing}" \`arg\`\``, null],
  ['설치 하위 플랫폼 소제목', `## Install\n### Linux\n\`curl ${landing}\``, null],
  ['본문의 설치 방법이 다음 줄에 이어짐', `Install from\n\`${landing}\``, null],
  ['설치 안내 옆의 무관한 링크', `Install: \`${landing}\` · [Community](https://forum.vendor.example/topics)`, null],
  ['코드 속 링크 문법', `Install: \`[Download](${landing})\``, null],
  ['코드 블록', `## 설치\n\`\`\`sh\ncurl ${landing}\n\`\`\``, [landingKey]],
  ['정상 URL 예시', `## API example\nPass \`${landing}\` as a sample value.`, []],
  ['설치 절의 공용 배포·문서 링크', '## Install\n`https://pypi.org/project/widget/` and `https://docs.vendor.example/install`', []],
  ['다음 절의 일반 예시', `## Install\nUse your package manager.\n## Examples\n\`curl ${landing}\``, []],
]) {
  test(`README → 추천/제작: ${label}`, async () => {
    const repo = { id: 601, fullName: 'widget-lab/widget', releases: 1, files: { ...bigSource(6, 3000), 'README.md': markdown } };
    const ranked = [{ id: repo.id, fullName: repo.fullName }];
    const facts = await collectReelEvidence(ranked, makeWorld([repo]).opts);
    assert.deepEqual(facts[0].installKeys, expectedKeys);
    const result = selectReelCandidates(ranked, facts);
    assert.deepEqual(result.cards.map(c => c.id), [repo.id]);
    assert.deepEqual(result.excluded, []);
    const clean = expectedKeys?.length === 0;
    assert.equal(result.cards[0].ai, clean ? 'eligible' : 'hold');
    assert.deepEqual(result.aiCandidates, clean ? [repo.fullName] : []);
  });
}

test('두 얇은 저장소의 인라인 안내가 같아도 추천에서 제외하지 않고, 로컬 가이드의 확정 링크는 잃지 않는다', async () => {
  const readme = `Install: \`curl ${landing}\`\n[Setup guide](docs/SETUP.md)`;
  const specs = [
    [701, 'red/alpha', { 'README.md': readme, 'docs/SETUP.md': '# Usage' }],
    [702, 'blue/bravo', { 'README.md': '[Setup guide](docs/SETUP.md)', 'docs/SETUP.md': `## Install\n\`curl ${landing}\`` }],
    [703, 'green/charlie', { 'README.md': readme, 'docs/SETUP.md': `Install: ${landing}` }],
  ].map(([id, fullName, docs]) => ({ id, fullName, files: { 'a.js': 'x', ...docs } }));
  const ranked = specs.map(({ id, fullName }) => ({ id, fullName }));
  const facts = await collectReelEvidence(ranked, makeWorld(specs).opts);
  assert.deepEqual(facts.map(f => f.installKeys), [null, null, [landingKey]]);
  const result = selectReelCandidates(ranked, facts);
  assert.deepEqual(result.cards.map(c => c.id), [701, 702, 703]);
  assert.deepEqual(result.excluded, []);
  assert.deepEqual(result.aiCandidates, []);
});

test('로컬 가이드의 확정 설치 링크는 덧붙인 문서에도 두 프로젝트의 반복 근거로 남고, 인라인 지시나 예시에 전파되지 않는다', async () => {
  const specs = [
    [801, 'red/amber', `Download from ${landing}. ${docsNote}`, false],
    [802, 'blue/cobalt', `Download from ${landing}.`, false],
    [803, 'green/jade', `To install, run\n${inlineCommand}.`, true],
    [804, 'white/opal', `Install with \`pip install widget\`. ${exampleInput}`, true],
  ].map(([id, fullName, guide, withSource]) => ({
    id, fullName, releases: withSource ? 1 : 0,
    files: { ...(withSource ? bigSource(6, 3000) : { 'a.js': 'x' }), 'README.md': '[Setup](docs/SETUP.md)', 'docs/SETUP.md': guide },
  }));
  const ranked = specs.map(({ id, fullName }) => ({ id, fullName }));
  const facts = await collectReelEvidence(ranked, makeWorld(specs).opts);
  assert.deepEqual(facts.map(f => f.installKeys), [[landingKey], [landingKey], null, []]);
  const result = selectReelCandidates(ranked, facts);
  assert.deepEqual(result.excluded.map(e => e.fullName), ['red/amber', 'blue/cobalt']);
  assert.deepEqual(result.cards.map(c => [c.fullName, c.ai]), [['green/jade', 'hold'], ['white/opal', 'eligible']]);
  assert.deepEqual(result.aiCandidates, ['white/opal']);
});

test('자기 저장소의 고정 ref GitHub 가이드 URL은 로컬 파일로 읽고, 검증할 수 없는 GitHub 가이드는 installKeys null이다', async () => {
  const mk = (id, name, url, extra = {}) => ({ id, fullName: `o/${name}`, files: { 'README.md': `[Install guide](${url})\n`, 'a.js': 'a', ...extra } });
  const specs = [
    mk(52, 'tool', 'https://github.com/o/tool/blob/main/INSTALL.md', { 'INSTALL.md': '[Download](https://cdn.example/get/tool)' }),
    mk(53, 'other', 'https://github.com/o/other/blob/dev/INSTALL.md', { 'INSTALL.md': '#' }), // 확인된 ref가 아님
    mk(54, 'ext', 'https://github.com/someone/else/blob/main/INSTALL.md'), // 다른 저장소
    mk(55, 'rawx', 'https://raw.githubusercontent.com/o/rawx/main/docs/INSTALL.md', { 'docs/INSTALL.md': '#' }),
  ];
  const w = makeWorld(specs);
  const facts = await collectReelEvidence(specs.map((x) => ({ id: x.id, fullName: x.fullName })), w.opts);
  const by = Object.fromEntries(facts.map((f) => [f.id, f]));
  assert.deepEqual(by[52].installKeys, [hashInstallLink('cdn.example', '/get/tool')]);
  assert.equal(by[53].installKeys, null);
  assert.equal(by[54].installKeys, null);
  assert.deepEqual(by[55].installKeys, []);
  // 가이드 URL을 따라가지 않는다: blob 조회는 README와 로컬 가이드뿐이다.
  assert.equal(w.requests.filter((r) => r.meta.kind === 'blob').every((r) => !/https?:/.test(r.query)), true);
});

test('normalizeIdentity: ID·이름·공개 여부·40자리 OID 모두 맞아야 한다', () => {
  const node = { databaseId: 1, nameWithOwner: 'A/b', isPrivate: false, visibility: 'PUBLIC', isArchived: false, isFork: false, licenseInfo: { spdxId: 'NOASSERTION' }, defaultBranchRef: { target: { oid: OID('c'), tree: { oid: OID('t') } } }, releases: { totalCount: 0 } };
  const req = { id: 1, fullName: 'a/B' };
  assert.equal(normalizeIdentity(node, req).license, null);
  assert.equal(normalizeIdentity({ ...node, databaseId: 2 }, req), null);
  assert.equal(normalizeIdentity({ ...node, defaultBranchRef: { target: { oid: 'abc123', tree: { oid: OID('t') } } } }, req), null);
  assert.equal(normalizeIdentity({ ...node, visibility: 'INTERNAL' }, req), null);
  assert.equal(normalizeIdentity({ ...node, nameWithOwner: 'a/other' }, req), null);
});
