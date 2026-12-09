// 순위 릴스 작업자용 증거 수집·후보 선별·재검증 래퍼 (IF-03).
// 기존 reels-evidence.mjs(collectReelEvidence)와 reels-policy.js(selectReelCandidates)를 읽기 전용으로 재사용한다.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { selectReelCandidates } from '../src/services/reels-policy.js';
import { collectReelEvidence } from './reels-evidence.mjs';
import { licenseAllowed } from '../../frontend/src/reels/gate.ts';

const OID_RE = /^[0-9a-f]{40}$/;
const FULL_NAME_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100})$/;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const isId = (v) => Number.isSafeInteger(v) && v > 0;
const lower = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');
const oidOf = (v) => (typeof v === 'string' && OID_RE.test(v.toLowerCase()) ? v.toLowerCase() : null);

function normalizeRows(rows) {
  if (!Array.isArray(rows)) throw new TypeError('rows는 배열이어야 합니다.');
  const out = [];
  for (const r of rows) {
    if (!r || !isId(r.id) || typeof r.fullName !== 'string' || !FULL_NAME_RE.test(r.fullName)) {
      throw new TypeError('rows 항목은 유효한 { id, fullName }이어야 합니다.');
    }
    out.push({ id: r.id, fullName: r.fullName });
  }
  return out;
}

function normalizeRecheckItems(items) {
  if (!Array.isArray(items)) throw new TypeError('recheck는 배열이어야 합니다.');
  return items.map((item) => {
    const commit = oidOf(item?.commit);
    const digest = typeof item?.digest === 'string' && item.digest.trim() ? item.digest.trim() : null;
    if (!item || !isId(item.id) || !commit || !digest) {
      throw new TypeError('recheck 항목은 유효한 { id, commit, digest }이어야 합니다.');
    }
    const fullName = typeof item.fullName === 'string' && FULL_NAME_RE.test(item.fullName) ? item.fullName : null;
    return { id: item.id, fullName, commit, digest };
  });
}

function indexFacts(facts) {
  const byId = new Map();
  const conflicted = new Set();
  for (const fact of Array.isArray(facts) ? facts : []) {
    if (!fact || !isId(fact.id) || typeof fact.fullName !== 'string') continue;
    const commit = oidOf(fact.commit);
    const tree = oidOf(fact.tree);
    if (!commit || !tree) continue;
    const prev = byId.get(fact.id);
    if (prev && (prev.commit !== commit || prev.tree !== tree || lower(prev.fullName) !== lower(fact.fullName))) {
      conflicted.add(fact.id);
      byId.delete(fact.id);
      continue;
    }
    if (!conflicted.has(fact.id)) {
      byId.set(fact.id, { ...fact, commit, tree });
    }
  }
  return byId;
}

function isForkFact(fact) {
  return typeof fact.lineage === 'string' && fact.lineage.trim() !== '' && lower(fact.lineage) !== lower(fact.fullName);
}

/**
 * 순위 스냅샷 행에서 제작 가능한 릴스 후보를 선별한다.
 * @param {{
 *   rows: Array<{ id: number, fullName: string }>,
 *   limit?: number,
 *   manualIds?: number[],
 *   manualRepos?: string[],
 *   knownIds?: number[],
 *   knownTrees?: string[],
 *   facts?: object[],
 * }} input
 * @param {{
 *   collectEvidence?: (repos: Array<{ id: number, fullName: string }>, opts?: object) => Promise<object[]>,
 *   evidenceOptions?: object,
 *   now?: () => Date,
 * }} [options]
 */
export async function evaluateRankedCandidates(input, options = {}) {
  const rows = normalizeRows(input?.rows ?? []);
  const now = options.now || (() => new Date());
  const limit = Number.isSafeInteger(input?.limit) && input.limit >= 1 ? input.limit : Math.max(1, rows.length);
  const manualIds = new Set((input?.manualIds ?? []).filter(isId));
  const manualRepos = new Set((input?.manualRepos ?? []).map(lower).filter(Boolean));
  const knownIds = new Set((input?.knownIds ?? []).filter(isId));
  const knownTrees = new Set((input?.knownTrees ?? []).map(oidOf).filter((t) => t && t !== EMPTY_TREE));

  if (rows.length === 0) {
    return {
      version: 1,
      observedAt: now().toISOString(),
      eligible: [],
      skipped: [],
      excluded: [],
      cards: [],
      factsCount: 0,
    };
  }

  const collect = options.collectEvidence || collectReelEvidence;
  const facts = Array.isArray(input?.facts) ? input.facts : await collect(rows, options.evidenceOptions);
  const selected = selectReelCandidates(rows, facts, limit);
  const factById = indexFacts(facts);

  const eligible = [];
  const skipped = [];
  const seenTrees = new Set(knownTrees);
  for (const f of factById.values()) {
    if (manualIds.has(f.id) || knownIds.has(f.id) || manualRepos.has(lower(f.fullName))) seenTrees.add(f.tree);
  }

  for (const card of selected.cards) {
    const fact = isId(card.id) ? factById.get(card.id) : null;
    const reasons = [];
    const nameKey = lower(card.fullName);

    if (isId(card.id) && manualIds.has(card.id)) reasons.push('기존 수동 편 ID와 중복');
    if (manualRepos.has(nameKey)) reasons.push('기존 수동 편 저장소와 중복');
    if (isId(card.id) && knownIds.has(card.id)) reasons.push('이미 처리·등록된 저장소 ID');

    if (card.ai !== 'eligible') {
      reasons.push(...(Array.isArray(card.reasons) ? card.reasons : ['제작 후보 조건 미충족']));
    }
    if (!fact) {
      reasons.push('핀 커밋·트리 사실 미확인');
    } else {
      if (lower(fact.fullName) !== nameKey) reasons.push('현재 저장소 이름 불일치');
      if (!licenseAllowed(fact.license)) reasons.push('제작기가 허용하지 않는 라이선스');
      if (fact.archived !== false) reasons.push('보관된 저장소이거나 상태 미확인');
      if (isForkFact(fact)) reasons.push('포크 저장소');
      if (fact.tree !== EMPTY_TREE && seenTrees.has(fact.tree)) reasons.push('이미 처리된 동일 트리');
    }

    if (reasons.length > 0) {
      skipped.push({
        id: card.id,
        fullName: card.fullName,
        rank: card.rank,
        originalRank: card.originalRank,
        reasons: [...new Set(reasons)],
      });
      continue;
    }

    if (fact.tree !== EMPTY_TREE) seenTrees.add(fact.tree);
    eligible.push({
      id: card.id,
      fullName: fact.fullName,
      rank: card.rank,
      originalRank: card.originalRank,
      commit: fact.commit,
      tree: fact.tree,
      license: fact.license,
      lineage: fact.lineage,
      also: card.also ?? [],
    });
  }

  return {
    version: 1,
    observedAt: now().toISOString(),
    eligible,
    skipped,
    excluded: selected.excluded,
    cards: selected.cards,
    factsCount: facts.length,
  };
}

/**
 * 숨김 해제 재검증 대상({ id, commit, digest })을 비용 없는 증거 수집으로 재확인한다.
 * @param {{
 *   rows: Array<{ id: number, fullName: string }>,
 *   recheck: Array<{ id: number, fullName?: string, commit: string, digest: string }>,
 *   facts?: object[],
 * }} input
 * @param {{
 *   collectEvidence?: (repos: Array<{ id: number, fullName: string }>, opts?: object) => Promise<object[]>,
 *   evidenceOptions?: object,
 *   now?: () => Date,
 * }} [options]
 */
export async function evaluateRecheck(input, options = {}) {
  const rows = normalizeRows(input?.rows ?? []);
  const targets = normalizeRecheckItems(input?.recheck ?? []);
  const now = options.now || (() => new Date());

  if (targets.length === 0) {
    return { version: 1, observedAt: now().toISOString(), results: [] };
  }

  const rowById = new Map(rows.map((r) => [r.id, r]));
  const queryRepos = [];
  const seenKey = new Set();
  for (const r of rows) {
    const k = `${r.id}:${lower(r.fullName)}`;
    if (!seenKey.has(k)) {
      seenKey.add(k);
      queryRepos.push(r);
    }
  }

  const collect = options.collectEvidence || collectReelEvidence;
  const facts = Array.isArray(input?.facts)
    ? input.facts
    : queryRepos.length > 0
      ? await collect(queryRepos, options.evidenceOptions)
      : [];
  const selected = rows.length > 0 ? selectReelCandidates(rows, facts, Math.max(1, rows.length)) : { cards: [], excluded: [] };
  const cardById = new Map(selected.cards.filter((c) => isId(c.id)).map((c) => [c.id, c]));
  const factById = indexFacts(facts);

  const results = targets.map((item) => {
    const row = rowById.get(item.id);
    const reasons = [];
    if (!row) {
      return {
        id: item.id,
        commit: item.commit,
        digest: item.digest,
        eligible: false,
        currentCommit: null,
        reasons: ['현재 순위에 없는 저장소'],
      };
    }

    const fact = factById.get(item.id);
    const card = cardById.get(item.id);
    if (!fact) {
      reasons.push('현재 공개 저장소 사실 미확인');
    } else {
      if (lower(fact.fullName) !== lower(row.fullName)) reasons.push('현재 저장소 이름 불일치');
      if (fact.commit !== item.commit) reasons.push('원 승인 커밋과 현재 커밋 불일치');
      if (!licenseAllowed(fact.license)) reasons.push('제작기가 허용하지 않는 라이선스');
      if (fact.archived !== false) reasons.push('보관된 저장소이거나 상태 미확인');
      if (isForkFact(fact)) reasons.push('포크 저장소');
    }
    if (!card) {
      reasons.push('선별 제외 또는 카드 미포함');
    } else if (card.ai !== 'eligible') {
      reasons.push(...(Array.isArray(card.reasons) ? card.reasons : ['재검증 자격 미충족']));
    }

    return {
      id: item.id,
      commit: item.commit,
      digest: item.digest,
      eligible: reasons.length === 0,
      currentCommit: fact ? fact.commit : null,
      reasons: [...new Set(reasons)],
    };
  });

  return {
    version: 1,
    observedAt: now().toISOString(),
    results,
  };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(argv) {
  let mode = 'select';
  let inputPath = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode') {
      mode = argv[++i] || '';
    } else if (arg === '--input') {
      inputPath = argv[++i] || '';
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node backend/scripts/ranked-reel-evidence.mjs [--mode select|recheck] [--input FILE]');
      return 0;
    } else {
      throw new Error(`알 수 없는 인자: ${arg}`);
    }
  }
  if (mode !== 'select' && mode !== 'recheck') {
    throw new Error('--mode는 select 또는 recheck만 허용합니다.');
  }
  const rawText = inputPath ? await readFile(inputPath, 'utf8') : await readStdin();
  const payload = JSON.parse(rawText || '{}');
  const output = mode === 'recheck' ? await evaluateRecheck(payload) : await evaluateRankedCandidates(payload);
  process.stdout.write(JSON.stringify(output) + '\n');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
