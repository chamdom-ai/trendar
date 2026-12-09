// @ts-check

/**
 * 릴스 후보 그림자 선별 (IF-001). 순위·근거 배열만 받는 순수 함수이며 I/O, 네트워크, 전역 목록을 쓰지 않는다.
 *
 * 추천 노출(cards/excluded)과 AI 제작 후보(ai)는 별개다. 어느 분류도 악성·라이선스 보증 판정이 아니다.
 * 제작 후보는 보수적 화이트리스트다: 모든 긍정 근거가 확인되고 배포 파일·설치 링크 유무가 "없음"으로 확인된 경우만.
 *
 * @typedef {{ id: number | null, fullName: string }} RankedRepo
 * @typedef {{
 *   id: number | null, fullName: string, commit?: string | null, tree?: string | null, lineage?: string | null,
 *   archived?: boolean | null, license?: string | null, source?: boolean | null, projectProof?: boolean | null,
 *   thin?: boolean | null, noRelease?: boolean | null, productKey?: string | null,
 *   artifacts?: Array<{ oid: string, label: string, productKey?: string, fileProductKey?: string }> | null,
 *   installKeys?: string[] | null
 * }} RepoFact
 * @typedef {{
 *   f: RepoFact, id: number, fullName: string, tree: string, lineage: string, owner: string, product: string,
 *   mergeable: boolean, artifactsKnown: boolean, artifactCount: number, keysKnown: boolean, keyCount: number
 * }} Usable
 */

const OID = /^[0-9a-f]{40}$/;
/** 비어 있는 tree는 내용 동일성의 근거가 아니다(Git 상수). */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const OSS_SPDX = new Set([
  'MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MPL-2.0', '0BSD', 'Zlib', 'BSL-1.0',
  'Unlicense', 'EPL-2.0', 'EUPL-1.2', 'Artistic-2.0',
  'GPL-2.0', 'GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0', 'GPL-3.0-only', 'GPL-3.0-or-later',
  'LGPL-2.1', 'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0', 'LGPL-3.0-only', 'LGPL-3.0-or-later',
  'AGPL-3.0', 'AGPL-3.0-only', 'AGPL-3.0-or-later',
]);

/** @param {unknown} v @returns {v is number} */
const isId = (v) => Number.isSafeInteger(v) && /** @type {number} */ (v) > 0;
const lower = (/** @type {string} */ s) => s.trim().toLowerCase();
const oidOf = (v) => (typeof v === 'string' && OID.test(v.toLowerCase()) ? v.toLowerCase() : null);
const squash = (/** @type {string} */ s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** 근거로 쓸 수 있는 사실(공개 ID·이름·전체 commit/tree)만 정규화한다. 아니면 null. */
function usable(/** @type {any} */ f) {
  if (!f || !isId(f.id) || typeof f.fullName !== 'string' || !f.fullName.includes('/')) return null;
  const tree = oidOf(f.tree);
  if (!oidOf(f.commit) || !tree) return null;
  const [owner, ...rest] = f.fullName.split('/');
  return /** @type {Usable} */ ({
    f, id: f.id, fullName: f.fullName, tree,
    lineage: typeof f.lineage === 'string' && f.lineage.trim() ? lower(f.lineage) : lower(f.fullName),
    owner: lower(owner),
    product: squash(rest.join('/')),
    mergeable: tree !== EMPTY_TREE,
    artifactsKnown: Array.isArray(f.artifacts),
    artifactCount: Array.isArray(f.artifacts) ? f.artifacts.length : 0,
    keysKnown: Array.isArray(f.installKeys),
    keyCount: Array.isArray(f.installKeys) ? f.installKeys.length : 0,
  });
}

/** 서로 다른 게시자·계보·루트인 독립 근거인가(동일 tree·미러는 하나의 증인). 제품 구분은 항목의 제품 키로 별도 비교한다. */
const independent = (/** @type {Usable} */ a, /** @type {Usable} */ b) =>
  a.id !== b.id && a.owner !== b.owner && a.lineage !== b.lineage && a.tree !== b.tree;

/** 키별 목록에서 독립이고 제품 키가 다른 쌍만 골라 양쪽을 표시한다. 같은 제품 키(공식 플랫폼 변형·wrapper)는 제외하지 않는다. */
/** @typedef {{ u: Usable, pk: string, fk: string | null }} Entry 제품 키(pk)와 실물 파일명 제품 지문(fk, 설치 키 항목은 null) */
function markPairs(/** @type {Map<string, Entry[]>} */ index, /** @type {Map<number, { reason: string, peers: Set<string> }>} */ flagged, /** @type {string} */ reason) {
  for (const list of index.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const { u: a, pk: pa, fk: fa } = list[i];
        const { u: b, pk: pb, fk: fb } = list[j];
        if (pa === pb || !independent(a, b)) continue;
        // 배포물 항목은 실물 파일명 지문이 있을 때만 인덱스에 들어간다. 지문이 같으면(같은 파일명·플랫폼 변형) 재명명이 아니다.
        if (fa !== null && fa === fb) continue;
        for (const [x, y] of [[a, b], [b, a]]) {
          const cur = flagged.get(x.id) ?? { reason, peers: new Set() };
          cur.peers.add(y.fullName);
          flagged.set(x.id, cur);
        }
      }
    }
  }
}

const pushTo = (/** @type {Map<string, Usable[]>} */ map, /** @type {string} */ key, /** @type {Usable} */ u) => {
  const list = map.get(key);
  if (list) list.push(u);
  else map.set(key, [u]);
};

/**
 * @param {RankedRepo[]} ranked 기존 순위 순서의 후보(순위는 배열 위치).
 * @param {RepoFact[] | null | undefined} facts 같은 관측 구간의 사실. 순위에 없는 추가 증인 포함 가능.
 * @param {number} [limit]
 */
export function selectReelCandidates(ranked, facts, limit = 8) {
  if (!Array.isArray(ranked)) throw new TypeError('ranked는 배열이어야 합니다.');
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('limit는 1 이상의 정수여야 합니다.');

  // 공개 ID별 사실. 같은 ID의 서로 다른 사실은 어느 쪽도 믿지 않는다. 불완전한 사실은 partial 표시만 남긴다.
  /** @type {Map<number, Usable | { partial: true }>} */
  const byId = new Map();
  /** @type {Set<number>} */
  const conflicted = new Set();
  for (const raw of Array.isArray(facts) ? facts : []) {
    const u = usable(raw);
    const rid = raw?.id;
    if (!u) {
      if (isId(rid) && !byId.has(rid) && !conflicted.has(rid)) byId.set(rid, { partial: true });
      continue;
    }
    const prev = /** @type {any} */ (byId.get(u.id));
    if (prev && (prev.partial || prev.tree !== u.tree || prev.f.commit !== u.f.commit || lower(prev.fullName) !== lower(u.fullName))) {
      conflicted.add(u.id);
      byId.delete(u.id);
    } else if (!conflicted.has(u.id)) byId.set(u.id, u);
  }
  /** @type {Usable[]} */
  const pool = [];
  for (const u of byId.values()) if (!('partial' in u)) pool.push(u);

  // 직접 확인된 반복 배포 정황(저장소 단위). 순위 밖 증인과 후순위도 근거다. 인덱스로 필요한 쌍만 비교한다.
  /** @type {Map<string, Entry[]>} */ const byOid = new Map();
  /** @type {Map<string, Entry[]>} */ const byKey = new Map();
  const addEntry = (/** @type {typeof byOid} */ map, /** @type {string} */ key, /** @type {Usable} */ u, /** @type {string} */ pk, /** @type {string | null} */ fk = null) => {
    const list = map.get(key);
    if (!list) map.set(key, [{ u, pk, fk }]);
    else if (!list.some((e) => e.u === u && e.pk === pk && e.fk === fk)) list.push({ u, pk, fk });
  };
  for (const u of pool) {
    const arts = u.artifactCount ? u.f.artifacts ?? [] : [];
    for (const a of arts) {
      // 전체 OID이고 label이 본인 저장소(전체 slug 또는 제품명)와 대응하는 본인 배포물만 제외 근거로 쓴다.
      const o = oidOf(a?.oid);
      const lab = typeof a?.label === 'string' ? squash(a.label) : '';
      if (!o || !lab || (lab !== u.product && lab !== squash(u.fullName))) continue;
      const pk = typeof a.productKey === 'string' && squash(a.productKey) ? squash(a.productKey) : u.product;
      // 실물 파일명 지문(fileProductKey)이 없으면 이름표만으로 "다른 이름 배포"를 만들지 않는다(보류만).
      const fk = typeof a.fileProductKey === 'string' ? squash(a.fileProductKey) : '';
      if (fk) addEntry(byOid, o, u, pk, fk);
    }
    if (u.keyCount && u.f.thin === true && u.f.noRelease === true) {
      const pk = typeof u.f.productKey === 'string' && squash(u.f.productKey) ? squash(u.f.productKey) : u.product;
      for (const k of new Set(u.f.installKeys)) if (typeof k === 'string' && k) addEntry(byKey, k, u, pk);
    }
  }
  /** @type {Map<number, { reason: string, peers: Set<string> }>} */
  const flagged = new Map();
  markPairs(byOid, flagged, '반복 배포 홍보: 서로 다른 게시자가 서로 다른 제품명으로 같은 배포물을 제공');
  markPairs(byKey, flagged, '반복 설치 홍보: 서로 다른 게시자의 얇은 구현·자체 릴리스 없음·같은 설치 링크 반복');

  // 같은 tree의 어느 멤버든 직접 확인되면 같은 콘텐츠로 보고 순서와 무관하게 전달한다. 근거 없는 별칭은 영향이 없다.
  /** @type {Map<string, Usable[]>} */
  const treeMembers = new Map();
  for (const u of pool) if (u.mergeable && flagged.has(u.id)) pushTo(treeMembers, u.tree, u);
  const flagFor = (/** @type {Usable} */ u) => {
    const own = flagged.get(u.id);
    const members = u.mergeable ? treeMembers.get(u.tree) : undefined;
    if (!members) return own;
    const peers = new Set();
    for (const m of members) {
      for (const p of flagged.get(m.id)?.peers ?? []) peers.add(p);
      if (m.id !== u.id) peers.add(m.fullName);
    }
    peers.delete(u.fullName);
    const first = /** @type {{ reason: string }} */ (flagged.get(members[0].id));
    return { reason: own ? first.reason : `${first.reason} (같은 트리의 다른 출처에서 직접 확인)`, peers };
  };

  // 순위 항목을 검증된 사실에 대응시킨다(ID와 이름 모두 일치해야 함).
  const items = ranked.map((r, index) => {
    const rid = isId(r?.id) ? r.id : null;
    const name = typeof r?.fullName === 'string' ? r.fullName : '';
    const u = rid !== null ? byId.get(rid) : undefined;
    /** @type {Usable | null} */
    let verified = null;
    let why = '';
    if (rid === null) why = '공개 GitHub ID 미확인';
    else if (conflicted.has(rid)) why = '같은 ID의 사실이 서로 충돌';
    else if (!u) why = '확인된 사실 없음';
    else if ('partial' in u) why = 'commit/tree 전체 OID 미확인';
    else if (lower(u.fullName) !== lower(name)) why = '공개 ID와 이름 불일치';
    else verified = u;
    return { originalRank: index + 1, id: rid, fullName: name, u: verified, why };
  });

  // 같은 tree는 한 카드. 대표는 가장 앞선 순위, 뒤 순위의 별칭도 모두 유지.
  /** @type {Map<string, number>} */ const repByTree = new Map();
  /** @type {Map<number, typeof items>} */ const aliases = new Map();
  /** @type {Set<number>} */ const seenIds = new Set();
  const reps = [];
  for (const it of items) {
    if (it.u && it.id !== null) {
      if (seenIds.has(it.id)) continue; // 같은 저장소의 중복 행
      seenIds.add(it.id);
    }
    if (it.u?.mergeable) {
      const first = repByTree.get(it.u.tree);
      if (first !== undefined) {
        aliases.set(first, [...(aliases.get(first) ?? []), it]);
        continue;
      }
      repByTree.set(it.u.tree, it.originalRank);
    }
    reps.push(it);
  }

  const cards = [];
  const excluded = [];
  for (const it of reps) {
    const als = (aliases.get(it.originalRank) ?? []).map((a) => ({ id: a.id, fullName: a.fullName, originalRank: a.originalRank }));
    const u = it.u;
    const flag = u ? flagFor(u) : undefined;
    if (flag) {
      // 제외는 한도와 무관하게 전체 입력에서 원위치별로 남긴다.
      const same = als.length ? ` (같은 트리 출처: ${als.map((a) => a.fullName).join(', ')})` : '';
      excluded.push({ originalRank: it.originalRank, fullName: it.fullName, reason: flag.reason + same, peers: [...flag.peers] });
      continue;
    }
    if (cards.length >= limit) continue;
    /** @type {string[]} */
    const holds = [];
    if (!u) holds.push(it.why);
    else {
      const f = u.f;
      if (f.archived !== false) holds.push('보관(archived) 상태이거나 상태 미확인');
      if (typeof f.license !== 'string' || !f.license) holds.push('라이선스 미확인');
      else if (!OSS_SPDX.has(f.license)) holds.push(`인정 OSS SPDX 아님(${f.license})`);
      if (f.source !== true) holds.push('실물 소스 미확인');
      if (f.projectProof !== true) holds.push('프로젝트 검증 자료 미확인');
      if (f.thin === true) holds.push('얇은 구현 신호');
      if (!u.artifactsKnown) holds.push('배포 파일 정보 미확인');
      else if (u.artifactCount) holds.push('미검증 배포 파일 존재(자체 릴리스만으로 해소되지 않음)');
      if (!u.keysKnown) holds.push('설치 링크 정보 미확인');
      else if (u.keyCount) holds.push('외부 설치 링크 존재(자체 릴리스만으로 해소되지 않음)');
    }
    cards.push({
      rank: cards.length + 1,
      originalRank: it.originalRank,
      id: it.id,
      fullName: it.fullName,
      also: als,
      ai: holds.length ? 'hold' : 'eligible',
      reasons: holds.length ? holds : ['제작 후보 조건 충족(악성 판정·라이선스 보증 아님)'],
    });
  }

  return {
    before: items.slice(0, limit).map((it) => ({ rank: it.originalRank, fullName: it.fullName })),
    cards,
    excluded,
    aiCandidates: cards.filter((c) => c.ai === 'eligible').map((c) => c.fullName),
  };
}
