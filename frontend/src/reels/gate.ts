// 릴스 피드 검수 게이트. 콘텐츠 폴더의 기록 중 검수를 통과한 편만 피드에 내보낸다.
// GitHub을 호출하지 않는다 — 검수 때 남긴 기록이 조건을 모두 갖췄는지만 본다.

export type Cue = [start: number, end: number, text: string];

export interface ArtifactRow {
  mark?: 'plus' | 'minus';
  label?: string;
  swatch?: string;
  code: string;
  text?: string;
}

export interface LongBlock {
  kind: 'p' | 'h3' | 'quote' | 'link';
  text: string;
  href?: string;
}

export interface ReelRecord {
  id: string;
  position: number;
  status: 'approved' | 'held';
  repo: { id: number; owner: string; name: string; language?: string };
  review: {
    reviewedAt: string;
    commit: string;
    license: string;
    licenseBasis?: string;
    docsHost?: string;
    security: { ruleVersion: number; verdict: string; releaseLure: boolean; checkedAt: string };
    candidate?: { report: string; decision: string };
    reasons: string[];
  };
  card: {
    name: string;
    category: string;
    use: string;
    proofTitle: string;
    origin: string;
    artifact: ArtifactRow[];
    caption: string;
    proofUrl: string;
    proofLabel: string;
    summary: string;
    note: string;
    duration: number;
  };
  theme: { signal: string; signalInk: string; playerBg: string; artifactBg?: string };
  /** 해설 음성이 들어간 편만 적는다. 없으면 영상에 소리 트랙이 없어야 한다. */
  voice?: { provider: string; model: string; voice: string; credit: string; generatedAt: string };
  cues: Cue[];
  longRead: { title: string; blocks: LongBlock[] };
}

export interface Reel extends ReelRecord {
  video: string;
  poster: string;
}

export interface ReelSource {
  /** reel.json을 읽지 못했을 때의 사유. 있으면 record는 보지 않는다. */
  parseError?: string;
  folder: string;
  record: unknown;
  video?: string;
  poster?: string;
}

export interface Excluded {
  id: string;
  reasons: string[];
}

// 운영 판정 엔진 6판(D-018·D-019)부터 릴리스 미끼를 본다. 그 전 판정 기록은 받지 않는다.
export const MIN_RULE_VERSION = 6;

const LICENSES: readonly string[] = [
  'MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'MPL-2.0', 'Unlicense',
  'GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0-only', 'GPL-3.0-or-later', 'GPL-2.0', 'GPL-3.0',
  'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0-only', 'LGPL-3.0-or-later', 'LGPL-2.1', 'LGPL-3.0',
  'AGPL-3.0-only', 'AGPL-3.0-or-later', 'AGPL-3.0',
];
const BLOCK_KINDS: readonly unknown[] = ['p', 'h3', 'quote', 'link'];

const HEX = /^#[0-9a-f]{6}$/i;
const NAME = /^[\w.-]+$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// OR와 괄호로만 이은 SPDX 식을 받는다. AND·WITH는 조건을 따로 검토해야 해서 받지 않는다.
export function licenseAllowed(expr: unknown): boolean {
  if (!text(expr)) return false;
  const tokens = expr.match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  // expr := term ('OR' term)* ; term := ID | '(' expr ')'
  const term = (): boolean => {
    const token = tokens[at++];
    if (token === '(') return orExpr() && tokens[at++] === ')';
    return token !== undefined && LICENSES.includes(token);
  };
  const orExpr = (): boolean => {
    if (!term()) return false;
    while (tokens[at] === 'OR') {
      at++;
      if (!term()) return false;
    }
    return true;
  };
  return orExpr() && at === tokens.length;
}

// github.com 링크는 같은 저장소의 고정 커밋만, 그 밖은 검수 기록에 적은 공식 문서 호스트만 허용한다.
export function linkAllowed(href: unknown, repo: { owner: string; name: string }, commit: string, docsHost?: string): boolean {
  if (!text(href)) return false;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  if (url.hostname === 'github.com') {
    const [, owner, name, kind, ref] = url.pathname.split('/');
    return owner?.toLowerCase() === repo.owner.toLowerCase() && name?.toLowerCase() === repo.name.toLowerCase() &&
      (kind === 'blob' || kind === 'tree') && ref === commit;
  }
  return Boolean(docsHost) && url.hostname === docsHost;
}

function check(src: ReelSource): string[] {
  if (src.parseError) return [`JSON 문법 오류: ${src.parseError}`];
  const r = src.record;
  if (!isObj(r)) return ['기록이 객체가 아님'];
  const why: string[] = [];
  if (r.id !== src.folder) why.push('id가 폴더 이름과 다름');
  if (r.status === 'held') {
    const reasons = isObj(r.review) && Array.isArray(r.review.reasons) ? r.review.reasons.filter(text) : [];
    return [`보류${reasons.length ? `: ${reasons.join(', ')}` : ''}`];
  }
  if (r.status !== 'approved') return ['검수 상태가 approved가 아님'];
  if (!num(r.position)) why.push('position 없음');

  const repo = isObj(r.repo) ? r.repo : null;
  const owner = repo && text(repo.owner) && NAME.test(repo.owner) ? repo.owner : null;
  const name = repo && text(repo.name) && NAME.test(repo.name) ? repo.name : null;
  const repoOk = repo !== null && typeof repo.id === 'number' && Number.isSafeInteger(repo.id) && repo.id > 0 && owner !== null && name !== null;
  if (!repoOk) why.push('GitHub 저장소 ID·이름 없음');

  const review = isObj(r.review) ? r.review : null;
  const commit = review && typeof review.commit === 'string' && /^[0-9a-f]{40}$/.test(review.commit) ? review.commit : null;
  if (!review) why.push('검수 기록 없음');
  else {
    if (!commit) why.push('고정 커밋 없음');
    if (!licenseAllowed(review.license)) why.push(`허용하지 않는 라이선스: ${String(review.license ?? '없음')}`);
    const sec = review.security;
    if (!isObj(sec) || !Number.isInteger(sec.ruleVersion) || (sec.ruleVersion as number) < MIN_RULE_VERSION) why.push('운영 판정 기록 없음');
    else {
      if (sec.verdict !== 'clean') why.push(`운영 판정이 clean이 아님: ${String(sec.verdict)}`);
      if (sec.releaseLure !== false) why.push('릴리스 미끼');
    }
    if (review.docsHost !== undefined && !(text(review.docsHost) && NAME.test(review.docsHost))) why.push('공식 문서 호스트 형식 오류');
  }

  const card = isObj(r.card) ? r.card : null;
  if (!card) why.push('카드 없음');
  else {
    for (const key of ['name', 'category', 'use', 'proofTitle', 'origin', 'caption', 'proofLabel', 'summary', 'note'] as const) {
      if (!text(card[key])) why.push(`문구 없음: ${key}`);
    }
    if (!num(card.duration) || card.duration <= 0) why.push('영상 길이 없음');
    const rows = card.artifact;
    const optionalText = (v: unknown) => v === undefined || text(v);
    if (!Array.isArray(rows) || rows.length === 0 || !rows.every((row) => isObj(row) && text(row.code) &&
      optionalText(row.label) && optionalText(row.text) &&
      (row.swatch === undefined || (typeof row.swatch === 'string' && HEX.test(row.swatch))) &&
      (row.mark === undefined || row.mark === 'plus' || row.mark === 'minus'))) why.push('증거 발췌 형식 오류');
  }

  const theme = r.theme;
  if (!isObj(theme) || !['signal', 'signalInk', 'playerBg'].every((k) => { const v = theme[k]; return typeof v === 'string' && HEX.test(v); }) ||
    (theme.artifactBg !== undefined && !(typeof theme.artifactBg === 'string' && HEX.test(theme.artifactBg)))) why.push('색 지정 오류');

  const duration = card && num(card.duration) ? card.duration : 0;
  const cues = r.cues;
  let prev = 0;
  const cuesOk = Array.isArray(cues) && cues.length > 0 && cues.every((cue) => {
    if (!Array.isArray(cue) || cue.length !== 3 || !num(cue[0]) || !num(cue[1]) || !text(cue[2])) return false;
    const ok = cue[0] >= prev && cue[0] < cue[1] && cue[1] <= duration;
    prev = cue[1];
    return ok;
  });
  if (!cuesOk) why.push('자막 시점 오류');

  const voice = r.voice;
  if (voice !== undefined && !(isObj(voice) && ['provider', 'model', 'voice', 'credit', 'generatedAt'].every((k) => text(voice[k])))) why.push('음성 기록 형식 오류');

  const long = r.longRead;
  const blocks = isObj(long) && Array.isArray(long.blocks) ? long.blocks : null;
  if (!isObj(long) || !text(long.title) || !blocks || blocks.length === 0 ||
    !blocks.every((b) => isObj(b) && text(b.text) && BLOCK_KINDS.includes(b.kind))) why.push('더 읽기 형식 오류');

  if (owner && name && commit && review && card) {
    const host = text(review.docsHost) ? review.docsHost : undefined;
    const links = [card.proofUrl, ...(blocks ?? []).flatMap((b) => (isObj(b) && b.kind === 'link' ? [b.href] : []))];
    if (!links.every((href) => linkAllowed(href, { owner, name }, commit, host))) why.push('근거 링크가 고정 커밋·공식 문서가 아님');
  }

  if (!text(src.video)) why.push('영상 파일 없음');
  if (!text(src.poster)) why.push('포스터 파일 없음');
  return why;
}

export function screen(sources: ReelSource[]): { shown: Reel[]; excluded: Excluded[] } {
  const shown: Reel[] = [];
  const excluded: Excluded[] = [];
  const seen = new Set<string>();
  for (const src of sources) {
    let reasons: string[];
    try {
      reasons = check(src);
    } catch (error) {
      // 예상 밖 입력(지나치게 깊은 라이선스 괄호 등)도 그 편만 뺀다.
      reasons = [`검사 실패: ${error instanceof Error ? error.message : String(error)}`];
    }
    if (reasons.length === 0 && seen.has(src.folder)) reasons.push('같은 id가 이미 있음');
    if (reasons.length) {
      excluded.push({ id: src.folder, reasons });
      continue;
    }
    seen.add(src.folder);
    // check()가 모든 필드를 확인한 기록이다.
    const record = src.record as ReelRecord;
    shown.push({ ...record, video: src.video!, poster: src.poster! });
  }
  shown.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  return { shown, excluded };
}
