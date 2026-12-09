import assert from 'node:assert/strict';
import test from 'node:test';
import { selectReelCandidates } from '../src/services/reels-policy.js';
import { collectReelEvidence } from '../scripts/reels-evidence.mjs';
import { evaluateRankedCandidates, evaluateRecheck } from '../scripts/ranked-reel-evidence.mjs';

const hex = (ch) => ch.repeat(40);
const FIXED_NOW = () => new Date('2026-12-09T03:00:00Z');

function makeRepoFixture({
  id,
  fullName,
  commit,
  tree,
  license = 'MIT',
  archived = false,
  isFork = false,
  parent = null,
  readme = '# Demo\n\nA standalone open-source library.\n',
  releaseCount = 1,
}) {
  const readmeOid = hex('9');
  return {
    id,
    fullName,
    commit,
    tree,
    identityNode: {
      databaseId: id,
      nameWithOwner: fullName,
      isPrivate: false,
      visibility: 'PUBLIC',
      isArchived: archived,
      isFork,
      licenseInfo: license ? { spdxId: license } : null,
      defaultBranchRef: {
        name: 'main',
        target: { oid: commit, tree: { oid: tree } },
      },
      releases: { totalCount: releaseCount },
      parent,
    },
    treeListing: {
      sha: tree,
      truncated: false,
      tree: [
        { path: 'README.md', type: 'blob', sha: readmeOid, size: Buffer.byteLength(readme), mode: '100644' },
        { path: 'src/a.js', type: 'blob', sha: hex('1'), size: 3500, mode: '100644' },
        { path: 'src/b.js', type: 'blob', sha: hex('2'), size: 3500, mode: '100644' },
        { path: 'src/c.js', type: 'blob', sha: hex('3'), size: 3500, mode: '100644' },
        { path: 'src/d.js', type: 'blob', sha: hex('4'), size: 3500, mode: '100644' },
        { path: 'test/a.test.js', type: 'blob', sha: hex('5'), size: 600, mode: '100644' },
      ],
    },
    blobs: { [readmeOid]: readme },
  };
}

function makeEvidenceOptions(fixtures) {
  const byId = new Map(fixtures.map((f) => [f.id, f]));
  return {
    now: FIXED_NOW,
    async runGraphQL(_query, meta) {
      const data = {};
      if (meta.kind === 'identity') {
        for (const it of meta.items) {
          const fx = byId.get(it.id);
          data[it.alias] = fx ? fx.identityNode : null;
        }
      } else if (meta.kind === 'blob') {
        for (const it of meta.items) {
          const fx = byId.get(it.id);
          if (!fx) {
            data[it.alias] = null;
            continue;
          }
          const node = { databaseId: fx.id, isPrivate: false };
          for (const o of it.oids) {
            const text = fx.blobs[o.oid];
            node[o.alias] = typeof text === 'string'
              ? { byteSize: Buffer.byteLength(text), isTruncated: false, isBinary: false, text }
              : null;
          }
          data[it.alias] = node;
        }
      } else if (meta.kind === 'recheck') {
        for (const it of meta.items) {
          const fx = byId.get(it.id);
          data[it.alias] = fx
            ? { databaseId: fx.id, nameWithOwner: fx.fullName, isPrivate: false, visibility: 'PUBLIC' }
            : null;
        }
      }
      return { data };
    },
    async runTree(req, oid) {
      const fx = byId.get(req.id);
      if (!fx || fx.tree !== oid) return null;
      return fx.treeListing;
    },
  };
}

test('read-only contract: collectReelEvidence -> selectReelCandidates produces expected shape', async () => {
  const fxA = makeRepoFixture({ id: 101, fullName: 'acme/alpha', commit: hex('a'), tree: hex('b') });
  const fxB = makeRepoFixture({ id: 102, fullName: 'acme/beta', commit: hex('c'), tree: hex('d'), license: null });
  const ranked = [
    { id: fxA.id, fullName: fxA.fullName },
    { id: fxB.id, fullName: fxB.fullName },
  ];

  const facts = await collectReelEvidence(ranked, makeEvidenceOptions([fxA, fxB]));
  assert.equal(facts.length, 2);
  assert.equal(facts[0].id, 101);
  assert.equal(facts[0].commit, hex('a'));
  assert.equal(facts[0].tree, hex('b'));
  assert.equal(facts[0].archived, false);
  assert.equal(facts[0].license, 'MIT');
  assert.equal(facts[0].source, true);
  assert.equal(facts[0].projectProof, true);
  assert.deepEqual(facts[0].artifacts, []);
  assert.deepEqual(facts[0].installKeys, []);

  const selected = selectReelCandidates(ranked, facts, 8);
  assert.deepEqual(selected.aiCandidates, ['acme/alpha']);
  assert.equal(selected.cards.length, 2);
  assert.equal(selected.cards[0].ai, 'eligible');
  assert.equal(selected.cards[1].ai, 'hold');
  assert.deepEqual(selected.excluded, []);
});

test('evaluateRankedCandidates excludes manual/known/same-tree/fork/hold items and preserves rank order', async () => {
  const fxManual = makeRepoFixture({ id: 201, fullName: 'manual/reel', commit: hex('1'), tree: hex('a') });
  const fxKnownTree = makeRepoFixture({ id: 202, fullName: 'acme/dup-tree', commit: hex('2'), tree: hex('b') });
  const fxFork = makeRepoFixture({
    id: 203,
    fullName: 'forker/tool',
    commit: hex('3'),
    tree: hex('c'),
    isFork: true,
    parent: { nameWithOwner: 'upstream/tool', isFork: false, parent: null },
  });
  const fxGoodFirst = makeRepoFixture({ id: 204, fullName: 'acme/first-pick', commit: hex('4'), tree: hex('d') });
  const fxGoodSecond = makeRepoFixture({ id: 205, fullName: 'acme/second-pick', commit: hex('5'), tree: hex('e') });
  const fxKnownId = makeRepoFixture({ id: 206, fullName: 'acme/already-known', commit: hex('6'), tree: hex('f') });

  const rows = [fxManual, fxKnownTree, fxFork, fxGoodSecond, fxGoodFirst, fxKnownId].map((f) => ({
    id: f.id,
    fullName: f.fullName,
  }));

  const out = await evaluateRankedCandidates(
    {
      rows,
      manualIds: [201],
      manualRepos: ['manual/reel'],
      knownIds: [206],
      knownTrees: [hex('b')],
    },
    { evidenceOptions: makeEvidenceOptions([fxManual, fxKnownTree, fxFork, fxGoodFirst, fxGoodSecond, fxKnownId]), now: FIXED_NOW },
  );

  assert.deepEqual(
    out.eligible.map((c) => ({ id: c.id, fullName: c.fullName, commit: c.commit, tree: c.tree })),
    [
      { id: 205, fullName: 'acme/second-pick', commit: hex('5'), tree: hex('e') },
      { id: 204, fullName: 'acme/first-pick', commit: hex('4'), tree: hex('d') },
    ],
  );
  assert.deepEqual(
    out.skipped.map((s) => s.id),
    [201, 202, 203, 206],
  );
  assert.ok(out.skipped.find((s) => s.id === 201).reasons.some((r) => r.includes('수동')));
  assert.ok(out.skipped.find((s) => s.id === 202).reasons.some((r) => r.includes('동일 트리')));
  assert.ok(out.skipped.find((s) => s.id === 203).reasons.some((r) => r.includes('포크')));
  assert.ok(out.skipped.find((s) => s.id === 206).reasons.some((r) => r.includes('이미 처리')));
});

test('evaluateRecheck validates {id,commit,digest} contract without regenerating drafts', async () => {
  const fxMatch = makeRepoFixture({ id: 301, fullName: 'acme/stable', commit: hex('a'), tree: hex('1') });
  const fxChanged = makeRepoFixture({ id: 302, fullName: 'acme/moved', commit: hex('b'), tree: hex('2') });
  const fxArchived = makeRepoFixture({ id: 303, fullName: 'acme/old', commit: hex('c'), tree: hex('3'), archived: true });

  const rows = [fxMatch, fxChanged, fxArchived].map((f) => ({ id: f.id, fullName: f.fullName }));
  const recheck = [
    { id: 301, commit: hex('a'), digest: 'dig-301' },
    { id: 302, commit: hex('0'), digest: 'dig-302' },
    { id: 303, commit: hex('c'), digest: 'dig-303' },
    { id: 399, commit: hex('d'), digest: 'dig-399' },
  ];

  const out = await evaluateRecheck(
    { rows, recheck },
    { evidenceOptions: makeEvidenceOptions([fxMatch, fxChanged, fxArchived]), now: FIXED_NOW },
  );

  assert.equal(out.results.length, 4);
  const byId = new Map(out.results.map((r) => [r.id, r]));

  assert.equal(byId.get(301).eligible, true);
  assert.equal(byId.get(301).commit, hex('a'));
  assert.equal(byId.get(301).digest, 'dig-301');
  assert.equal('report' in byId.get(301), false);
  assert.equal('video' in byId.get(301), false);

  assert.equal(byId.get(302).eligible, false);
  assert.ok(byId.get(302).reasons.some((r) => r.includes('커밋 불일치')));

  assert.equal(byId.get(303).eligible, false);
  assert.ok(byId.get(303).reasons.some((r) => r.includes('보관')));

  assert.equal(byId.get(399).eligible, false);
  assert.ok(byId.get(399).reasons.some((r) => r.includes('현재 순위에 없는')));
});

test('후순위 수동 편과 동일한 트리 및 제작기가 거부하는 라이선스는 제외한다', async () => {
  const fixtures=[makeRepoFixture({id:1,fullName:'acme/first',commit:hex('a'),tree:hex('1')}),makeRepoFixture({id:2,fullName:'octo/manual',commit:hex('b'),tree:hex('1')}),makeRepoFixture({id:3,fullName:'octo/relicense',commit:hex('c'),tree:hex('3'),license:'Zlib'})];
  const rows=fixtures.map(({id,fullName})=>({id,fullName}));
  const options={evidenceOptions:makeEvidenceOptions(fixtures),now:FIXED_NOW};
  assert.deepEqual((await evaluateRankedCandidates({rows,manualIds:[2]},options)).eligible,[]);
  assert.equal((await evaluateRecheck({rows,recheck:[{id:3,commit:hex('c'),digest:'original'}]},options)).results[0].eligible,false);
});
