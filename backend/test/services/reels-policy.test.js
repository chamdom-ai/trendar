import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectReelCandidates } from '../../src/services/reels-policy.js';

const oid = (n) => String(n).padStart(40, '0');
const h = (n) => `${String(n).padStart(2, '0')}`.padEnd(40, 'a');

/** 모든 제작 조건을 갖춘 사실. 필요한 필드만 덮어쓴다. */
function fact(id, fullName, over = {}) {
  return {
    id, fullName, commit: h(id), tree: h(id + 50), lineage: null, archived: false, license: 'MIT',
    source: true, projectProof: true, thin: false, noRelease: false, artifacts: [], installKeys: [], ...over,
  };
}
const rk = (id, fullName) => ({ id, fullName });

test('같은 tree는 한 카드로 묶고 한도 밖 뒤 순위 별칭도 대표의 also에 남긴다', () => {
  const ranked = [rk(1, 'a/one'), rk(2, 'b/two'), rk(3, 'c/three'), rk(4, 'd/one-copy')];
  const facts = [
    fact(1, 'a/one', { tree: oid(7) }),
    fact(2, 'b/two'),
    fact(3, 'c/three'),
    fact(4, 'd/one-copy', { tree: oid(7) }),
  ];
  const r = selectReelCandidates(ranked, facts, 2);
  assert.equal(r.cards.length, 2);
  assert.deepEqual(r.cards.map((c) => c.fullName), ['a/one', 'b/two']);
  assert.deepEqual(r.cards[0].also, [{ id: 4, fullName: 'd/one-copy', originalRank: 4 }]);
  assert.deepEqual(r.cards[1].also, []);
  assert.deepEqual(r.before.map((b) => b.rank), [1, 2]); // before는 화면 한도까지만
});

test('이름이 같거나 포크여도 tree가 다르면 합치지 않고, ID·이름이 불일치하면 합치지 않는다', () => {
  const ranked = [rk(1, 'a/tool'), rk(2, 'b/tool'), rk(3, 'c/tool')];
  const facts = [
    fact(1, 'a/tool', { tree: oid(1) }),
    fact(2, 'b/tool', { tree: oid(2), lineage: 'a/tool' }),
    fact(3, 'x/other-name', { tree: oid(1) }), // ID 3의 이름이 순위와 다름
  ];
  const r = selectReelCandidates(ranked, facts);
  assert.equal(r.cards.length, 3);
  assert.ok(r.cards.every((c) => c.also.length === 0));
  const c3 = r.cards.find((c) => c.id === 3);
  assert.equal(c3.ai, 'hold');
  assert.match(c3.reasons.join(), /불일치/);
});

test('빈 tree와 짧은/잘못된 OID는 동일성 근거가 아니다', () => {
  const empty = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  const r = selectReelCandidates(
    [rk(1, 'a/x'), rk(2, 'b/y'), rk(3, 'c/z'), rk(4, 'd/w')],
    [
      fact(1, 'a/x', { tree: empty }), fact(2, 'b/y', { tree: empty }),
      fact(3, 'c/z', { tree: 'abc123' }), fact(4, 'd/w', { tree: 'abc123' }),
    ],
  );
  assert.equal(r.cards.length, 4);
  assert.equal(r.cards[2].ai, 'hold');
  assert.match(r.cards[2].reasons.join(), /OID/);
});

test('서로 다른 게시자·계보·루트가 제품별 label로 같은 배포물을 내면 둘 다 추천에서 제외하고 증인은 peers로 남는다', () => {
  const shared = oid(99);
  const facts = [
    fact(1, 'a/alpha', { artifacts: [{ oid: shared, label: 'alpha', fileProductKey: 'alpha' }] }),
    fact(2, 'b/beta', { artifacts: [{ oid: shared, label: 'beta', fileProductKey: 'beta' }] }),
    fact(3, 'c/gamma', { artifacts: [{ oid: shared, label: 'gamma', fileProductKey: 'gamma' }] }), // 순위 밖 증인
    fact(4, 'd/clean'),
  ];
  const r = selectReelCandidates([rk(1, 'a/alpha'), rk(2, 'b/beta'), rk(4, 'd/clean')], facts);
  assert.deepEqual(r.cards.map((c) => c.fullName), ['d/clean']);
  assert.equal(r.excluded.length, 2);
  assert.deepEqual(r.excluded[0].peers.sort(), ['b/beta', 'c/gamma']);
  assert.equal(r.excluded[0].originalRank, 1);
  assert.deepEqual(r.aiCandidates, ['d/clean']);
});

test('후순위·순위 밖 하나의 증인만으로도 앞 순위 후보의 반복 배포가 확정된다', () => {
  const shared = oid(5);
  const facts = [
    fact(1, 'a/alpha', { artifacts: [{ oid: shared, label: 'alpha', fileProductKey: 'alpha' }] }),
    fact(2, 'b/beta', { artifacts: [{ oid: shared, label: 'beta', fileProductKey: 'beta' }] }),
  ];
  const r = selectReelCandidates([rk(1, 'a/alpha')], facts);
  assert.equal(r.cards.length, 0);
  assert.deepEqual(r.excluded.map((e) => e.peers), [['b/beta']]);
});

test('배포물 oid가 같아도 같은 label·같은 소유자·같은 계보·같은 tree·본인 배포물 아님이면 제외하지 않고 제작은 보류한다', () => {
  const shared = oid(42);
  const cases = {
    '범용 ZIP(같은 label)': [
      fact(1, 'a/alpha', { artifacts: [{ oid: shared, label: 'alpha' }] }),
      fact(2, 'b/beta', { artifacts: [{ oid: shared, label: 'alpha' }] }),
    ],
    '본인 배포물 아님': [
      fact(1, 'a/alpha', { artifacts: [{ oid: shared, label: 'other' }] }),
      fact(2, 'b/beta', { artifacts: [{ oid: shared, label: 'beta' }] }),
    ],
  };
  for (const [name, facts] of Object.entries(cases)) {
    const r = selectReelCandidates([rk(1, facts[0].fullName), rk(2, facts[1].fullName)], facts);
    assert.equal(r.excluded.length, 0, name);
    assert.equal(r.cards.length, 2, name);
    assert.ok(r.cards.every((c) => c.ai === 'hold'), name);
  }

  const forks = [
    fact(1, 'a/alpha', { artifacts: [{ oid: shared, label: 'alpha' }] }),
    fact(2, 'b/beta', { lineage: 'A/Alpha', artifacts: [{ oid: shared, label: 'beta' }] }),
  ];
  const sameOwner = [
    fact(3, 'a/alpha', { artifacts: [{ oid: shared, label: 'alpha' }] }),
    fact(4, 'a/beta', { artifacts: [{ oid: shared, label: 'beta' }] }),
  ];
  const sameTree = [
    fact(5, 'a/alpha', { tree: oid(8), artifacts: [{ oid: shared, label: 'alpha' }] }),
    fact(6, 'b/beta', { tree: oid(8), artifacts: [{ oid: shared, label: 'beta' }] }),
  ];
  for (const fs of [forks, sameOwner, sameTree]) {
    const r = selectReelCandidates(fs.map((f) => rk(f.id, f.fullName)), fs);
    assert.equal(r.excluded.length, 0);
    assert.ok(r.cards.length >= 1);
  }
});

test('설치 홍보는 서로 다른 게시자·계보의 같은 키와 양쪽 thin·자체 릴리스 없음이 모두 있을 때만 제외한다', () => {
  const weak = (id, name, over = {}) => fact(id, name, { thin: true, noRelease: true, installKeys: ['host/x/get'], ...over });
  const pair = [weak(1, 'a/alpha'), weak(2, 'b/beta')];
  let r = selectReelCandidates([rk(1, 'a/alpha'), rk(2, 'b/beta')], pair);
  assert.equal(r.excluded.length, 2);
  assert.equal(r.cards.length, 0);

  // 한쪽에 자체 릴리스, 한쪽만 thin, 키 불일치, 포크 계보, 같은 tree, 같은 게시자는 모두 제외하지 않는다.
  const negatives = [
    [weak(1, 'a/alpha'), weak(2, 'b/beta', { noRelease: false })],
    [weak(1, 'a/alpha'), weak(2, 'b/beta', { thin: false })],
    [weak(1, 'a/alpha'), weak(2, 'b/beta', { installKeys: ['host/y/get'] })],
    [weak(1, 'a/alpha'), weak(2, 'b/beta', { lineage: 'a/alpha' })],
    [weak(1, 'a/alpha', { tree: oid(3) }), weak(2, 'b/beta', { tree: oid(3) })],
    [weak(1, 'a/alpha'), weak(2, 'a/beta')],
    [weak(1, 'a/alpha'), weak(2, 'b/beta', { noRelease: null })],
    [weak(1, 'a/alpha'), weak(2, 'b/alpha')], // 게시자만 다른 동일 제품명 wrapper/미러
    [weak(1, 'a/Alpha-App'), weak(2, 'b/alpha_app')],
  ];
  for (const fs of negatives) {
    r = selectReelCandidates(fs.map((f) => rk(f.id, f.fullName)), fs);
    assert.equal(r.excluded.length, 0);
    assert.ok(r.cards.every((c) => c.ai === 'hold'));
  }
});

test('외부 설치 링크 단독·thin 단독은 제외 없이 제작만 보류한다', () => {
  const r = selectReelCandidates(
    [rk(1, 'a/alpha'), rk(2, 'b/beta')],
    [fact(1, 'a/alpha', { installKeys: ['h/p'], noRelease: true }), fact(2, 'b/beta', { thin: true })],
  );
  assert.equal(r.excluded.length, 0);
  assert.match(r.cards[0].reasons.join(), /설치 링크/);
  assert.match(r.cards[1].reasons.join(), /얇은/);
});

test('모든 긍정 근거가 있을 때만 제작 후보이고 하나라도 빠지면 보류한다', () => {
  const ok = selectReelCandidates([rk(1, 'a/alpha')], [fact(1, 'a/alpha')]);
  assert.equal(ok.cards[0].ai, 'eligible');
  assert.deepEqual(ok.aiCandidates, ['a/alpha']);

  const breaks = {
    archived: { archived: true },
    archivedUnknown: { archived: null },
    noLicense: { license: null },
    nonOss: { license: 'NOASSERTION' },
    proprietary: { license: 'Other' },
    compound: { license: 'MIT OR Apache-2.0' },
    lowerSpdx: { license: 'mit' },
    noSource: { source: false },
    sourceUnknown: { source: null },
    noProof: { projectProof: false },
    shortCommit: { commit: 'abc' },
    noTree: { tree: null },
    artifactsUnknown: { artifacts: null },
    installKeysUnknown: { installKeys: null },
    installLinkEvenWithRelease: { installKeys: ['h/p'], noRelease: false },
    unverifiedArtifactEvenWithRelease: { artifacts: [{ oid: 'abc', label: 'alpha' }], noRelease: false },
    validArtifactAlone: { artifacts: [{ oid: oid(3), label: 'alpha' }], noRelease: false },
  };
  for (const [name, over] of Object.entries(breaks)) {
    const r = selectReelCandidates([rk(1, 'a/alpha')], [fact(1, 'a/alpha', over)]);
    assert.equal(r.cards.length, 1, name);
    assert.equal(r.cards[0].ai, 'hold', name);
    assert.deepEqual(r.aiCandidates, [], name);
  }
});

test('사실 누락·알 수 없는 ID·충돌하는 사실은 안전 단정 없이 카드와 보류로 남는다', () => {
  const ranked = [rk(null, 'a/nullid'), rk(2, 'b/nofact'), rk(3, 'c/conflict'), rk(4, 'd/mismatch')];
  const facts = [
    fact(3, 'c/conflict', { tree: oid(1) }),
    fact(3, 'c/conflict', { tree: oid(2) }),
    fact(4, 'd/someone-else'),
    null,
    { id: 'x' },
  ];
  const r = selectReelCandidates(ranked, facts);
  assert.equal(r.cards.length, 4);
  assert.ok(r.cards.every((c) => c.ai === 'hold'));
  assert.equal(r.cards[0].id, null);
  assert.equal(selectReelCandidates(ranked, undefined).cards.length, 4);
  assert.equal(selectReelCandidates(ranked, null).aiCandidates.length, 0);
});

test('ID가 맞지 않는 증인은 제외 근거가 되지 않는다', () => {
  const shared = oid(11);
  const r = selectReelCandidates(
    [rk(1, 'a/alpha')],
    [
      fact(1, 'a/alpha', { artifacts: [{ oid: shared, label: 'alpha', fileProductKey: 'alpha' }] }),
      fact(2, 'b/beta', { commit: 'short', artifacts: [{ oid: shared, label: 'beta', fileProductKey: 'beta' }] }),
      fact('2', 'c/gamma', { artifacts: [{ oid: shared, label: 'gamma', fileProductKey: 'gamma' }] }),
    ],
  );
  assert.equal(r.excluded.length, 0);
  assert.equal(r.cards.length, 1);
});

test('제외된 카드는 슬롯을 차지하지 않고 다음 순위가 채우며 후보 부족 시 빈자리는 그대로 둔다', () => {
  const shared = oid(77);
  const facts = [
    fact(1, 'a/alpha', { artifacts: [{ oid: shared, label: 'alpha', fileProductKey: 'alpha' }] }),
    fact(2, 'b/beta', { artifacts: [{ oid: shared, label: 'beta', fileProductKey: 'beta' }] }),
    fact(3, 'c/three'),
    fact(4, 'd/four'),
  ];
  const ranked = facts.map((f) => rk(f.id, f.fullName));
  const r = selectReelCandidates(ranked, facts, 3);
  assert.deepEqual(r.cards.map((c) => [c.rank, c.originalRank]), [[1, 3], [2, 4]]);
  assert.equal(r.cards.length, 2); // 8장·3장 한도에 못 미치면 빈자리
  assert.deepEqual(r.excluded.map((e) => e.originalRank), [1, 2]);
});

test('제외된 대표의 같은 tree 출처는 따로 카드가 되지 않고 사유에 남는다', () => {
  const shared = oid(61);
  const facts = [
    fact(1, 'a/alpha', { tree: oid(9), artifacts: [{ oid: shared, label: 'alpha', fileProductKey: 'alpha' }] }),
    fact(2, 'b/beta', { artifacts: [{ oid: shared, label: 'beta', fileProductKey: 'beta' }] }),
    fact(3, 'c/mirror', { tree: oid(9) }),
  ];
  const r = selectReelCandidates(facts.map((f) => rk(f.id, f.fullName)), facts);
  assert.equal(r.cards.length, 0);
  assert.match(r.excluded[0].reason, /c\/mirror/);
});

test('같은 저장소가 순위에 두 번 나와도 한 번만 카드가 된다', () => {
  const r = selectReelCandidates([rk(1, 'a/alpha'), rk(1, 'a/alpha')], [fact(1, 'a/alpha')]);
  assert.equal(r.cards.length, 1);
});

test('입력을 변경하지 않고 순위를 이름·스타로 재정렬하지 않는다', () => {
  const ranked = [rk(2, 'b/zzz'), rk(1, 'a/aaa')];
  const facts = [fact(1, 'a/aaa'), fact(2, 'b/zzz')];
  const snap = JSON.stringify([ranked, facts]);
  const r = selectReelCandidates(ranked, facts);
  assert.deepEqual(r.cards.map((c) => c.fullName), ['b/zzz', 'a/aaa']);
  assert.equal(JSON.stringify([ranked, facts]), snap);
});

test('잘못된 인자는 거부한다', () => {
  assert.throws(() => selectReelCandidates(null, []), TypeError);
  assert.throws(() => selectReelCandidates([], [], 0), RangeError);
  assert.throws(() => selectReelCandidates([], [], 1.5), RangeError);
  assert.deepEqual(selectReelCandidates([], []).cards, []);
});

test('전체 OID가 아닌 artifact.oid는 제외 근거가 되지 않는다', () => {
  const facts = [
    fact(1, 'a/alpha', { artifacts: [{ oid: 'abc', label: 'alpha' }] }),
    fact(2, 'b/beta', { artifacts: [{ oid: 'abc', label: 'beta' }] }),
  ];
  const r = selectReelCandidates(facts.map((f) => rk(f.id, f.fullName)), facts);
  assert.equal(r.excluded.length, 0);
  assert.equal(r.cards.length, 2);
  assert.ok(r.cards.every((c) => c.ai === 'hold'));
});

test('제외는 한도 밖 순위까지 원위치별로 남기고 카드만 한도로 자른다', () => {
  const shared = oid(31);
  const facts = [
    fact(1, 'a/one'), fact(2, 'b/two'),
    fact(3, 'c/alpha', { artifacts: [{ oid: shared, label: 'alpha', fileProductKey: 'alpha' }] }),
    fact(4, 'd/beta', { artifacts: [{ oid: shared, label: 'beta', fileProductKey: 'beta' }] }),
  ];
  const r = selectReelCandidates(facts.map((f) => rk(f.id, f.fullName)), facts, 2);
  assert.deepEqual(r.cards.map((c) => c.originalRank), [1, 2]);
  assert.deepEqual(r.excluded.map((e) => e.originalRank), [3, 4]);
  assert.deepEqual(r.before.map((b) => b.rank), [1, 2]);
});

test('같은 tree의 순위 밖 별칭이 직접 반복 배포로 확인되면 순서와 무관하게 앞 이름도 제외하고 피어를 전달한다', () => {
  const shared = oid(21);
  const tree = oid(22);
  const original = fact(1, 'a/orig', { tree });
  const flaggedCopy = fact(2, 'b/copy', { tree, artifacts: [{ oid: shared, label: 'copy', fileProductKey: 'copy' }] });
  const peer = fact(3, 'c/peer', { artifacts: [{ oid: shared, label: 'peer', fileProductKey: 'peer' }] });
  for (const facts of [[original, flaggedCopy, peer], [peer, flaggedCopy, original]]) {
    const r = selectReelCandidates([rk(1, 'a/orig')], facts);
    assert.equal(r.cards.length, 0);
    assert.equal(r.excluded.length, 1);
    assert.deepEqual(r.excluded[0].peers.sort(), ['b/copy', 'c/peer']);
  }
});

test('근거 없는 별칭은 같은 tree의 정상 프로젝트를 연좌시키지 않는다', () => {
  const tree = oid(23);
  const facts = [fact(1, 'a/orig', { tree }), fact(2, 'b/plain-copy', { tree })];
  const r = selectReelCandidates([rk(1, 'a/orig'), rk(2, 'b/plain-copy')], facts);
  assert.equal(r.excluded.length, 0);
  assert.equal(r.cards.length, 1);
  assert.equal(r.cards[0].ai, 'eligible');
  assert.equal(r.cards[0].also.length, 1);
});

test('전체 slug label은 본인 배포물로 인정하며 같은 productKey 변형은 다른 제품명이어도 제외하지 않는다', () => {
  const shared = oid(41);
  const mk = (productA, productB) => [
    fact(1, 'a/alpha-windows', { artifacts: [{ oid: shared, label: 'a/alpha-windows', productKey: productA, fileProductKey: 'alpha-win' }] }),
    fact(2, 'b/alpha-linux', { artifacts: [{ oid: shared, label: 'b/alpha-linux', productKey: productB, fileProductKey: 'alpha-lin' }] }),
  ];
  const run = (facts) => selectReelCandidates(facts.map((f) => rk(f.id, f.fullName)), facts);
  assert.equal(run(mk('alpha', 'alpha')).excluded.length, 0);
  assert.equal(run(mk('alpha', 'alpha')).cards.length, 2);
  assert.equal(run(mk('alpha', 'beta')).excluded.length, 2);
});

test('실물 파일명 지문이 같거나 어느 한쪽이라도 없으면 같은 oid여도 재명명 증거가 아니라 보류만 한다', () => {
  const shared = oid(51);
  const run = (a, b) => {
    const facts = [
      fact(1, 'a/photo-editor', { artifacts: [{ oid: shared, label: 'a/photo-editor', ...a }] }),
      fact(2, 'b/photo-editor-classic', { artifacts: [{ oid: shared, label: 'b/photo-editor-classic', ...b }] }),
    ];
    return selectReelCandidates(facts.map((f) => rk(f.id, f.fullName)), facts);
  };
  const sameFile = run({ fileProductKey: 'photo-editor' }, { fileProductKey: 'Photo_Editor' });
  assert.equal(sameFile.excluded.length, 0);
  assert.ok(sameFile.cards.every((c) => c.ai === 'hold'));
  const bothMissing = run({}, {});
  assert.equal(bothMissing.excluded.length, 0);
  assert.ok(bothMissing.cards.every((c) => c.ai === 'hold'));
  assert.equal(run({ fileProductKey: 'photo-editor' }, {}).excluded.length, 0);
  assert.equal(run({ fileProductKey: 'photo-editor' }, { fileProductKey: 'classic-studio' }).excluded.length, 2);
});

test('같은 설치 키라도 최상위 productKey가 같은 플랫폼 래퍼는 제외하지 않는다', () => {
  const weak = (id, name, productKey) =>
    fact(id, name, { thin: true, noRelease: true, installKeys: ['h/get'], productKey });
  const run = (pa, pb) => {
    const fs = [weak(1, 'a/atlas-windows', pa), weak(2, 'b/atlas-linux', pb)];
    return selectReelCandidates(fs.map((f) => rk(f.id, f.fullName)), fs);
  };
  assert.equal(run('Atlas', 'atlas').excluded.length, 0);
  assert.ok(run('Atlas', 'atlas').cards.every((c) => c.ai === 'hold'));
  assert.equal(run('atlas', 'orbit').excluded.length, 2);
  assert.equal(run(undefined, undefined).excluded.length, 2); // 필드 없는 기존 facts는 repo명 기준
});

test('JSDoc 타입 가드: 공개 ID가 아닌 값(null·문자열·0)의 사실은 부분 사실로도 쓰이지 않는다', () => {
  const r = selectReelCandidates([rk(1, 'a/x')], [fact(null, 'a/x'), fact('1', 'a/x'), fact(0, 'a/x')]);
  assert.equal(r.cards[0].ai, 'hold');
});
