// node --test src/reels/gate.test.ts (Node 22.18+ 형식 제거 실행)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { screen, type ReelRecord, type ReelSource } from './gate.ts';

type Fixture = Omit<ReelRecord, 'status'> & { status?: ReelRecord['status'] };

const COMMIT = 'a'.repeat(40);

function record(id: string, patch: (r: Fixture) => void = () => {}): Fixture {
  const r: Fixture = {
    id,
    position: 10,
    status: 'approved',
    repo: { id: 42, owner: 'acme', name: 'tool' },
    review: {
      reviewedAt: '2026-12-05',
      commit: COMMIT,
      license: 'MIT',
      security: { ruleVersion: 6, verdict: 'clean', releaseLure: false, checkedAt: '2026-12-05T00:00:00Z' },
      reasons: [],
    },
    card: {
      name: 'Tool', category: '개발 도구', use: '한 문장 설명', proofTitle: '증거', origin: 'a.txt',
      artifact: [{ code: 'x = 1' }], caption: '설명 `a.txt`', proofUrl: `https://github.com/acme/tool/blob/${COMMIT}/a.txt#L1`,
      proofLabel: '원본 보기', summary: '요약', note: '자막', duration: 12,
    },
    theme: { signal: '#ff9a78', signalInk: '#a83e29', playerBg: '#341c22' },
    cues: [[0, 4, '첫 줄'], [4, 12, '둘째 줄']],
    longRead: { title: '제목', blocks: [{ kind: 'p', text: '본문' }, { kind: 'link', text: '원본', href: `https://github.com/acme/tool/tree/${COMMIT}` }] },
  };
  patch(r);
  return r;
}

const src = (folder: string, rec: unknown, media = true): ReelSource => ({
  folder, record: rec, video: media ? `/${folder}.mp4` : undefined, poster: media ? `/${folder}.webp` : undefined,
});

function only(rec: Fixture, media = true) {
  return screen([src(rec.id, rec, media)]);
}

test('검수를 통과한 편만 position 순서로 나온다', () => {
  const out = screen([src('b', record('b', (r) => { r.position = 5; })), src('a', record('a', (r) => { r.position = 20; })), src('c', record('c'))]);
  assert.deepEqual(out.shown.map((r) => r.id), ['b', 'c', 'a']);
  assert.deepEqual(out.excluded, []);
  assert.equal(out.shown[0].video, '/b.mp4');
});

test('보류 기록은 영상이 없어도 사유와 함께 빠진다', () => {
  const out = only(record('h', (r) => { r.status = 'held'; r.review.reasons = ['실물 소스 미확인']; }), false);
  assert.equal(out.shown.length, 0);
  assert.deepEqual(out.excluded, [{ id: 'h', reasons: ['보류: 실물 소스 미확인'] }]);
});

const violations: [string, (r: Fixture) => void, string][] = [
  ['상태 없음', (r) => { delete r.status; }, '검수 상태가 approved가 아님'],
  ['짧은 커밋', (r) => { r.review.commit = 'abc1234'; }, '고정 커밋 없음'],
  ['라이선스 미확인', (r) => { r.review.license = 'NOASSERTION'; }, '허용하지 않는 라이선스: NOASSERTION'],
  ['조합 중 하나가 허용 밖', (r) => { r.review.license = 'MIT OR Proprietary'; }, '허용하지 않는 라이선스: MIT OR Proprietary'],
  ['악성 판정', (r) => { r.review.security.verdict = 'malicious'; }, '운영 판정이 clean이 아님: malicious'],
  ['릴리스 미끼', (r) => { r.review.security.releaseLure = true; }, '릴리스 미끼'],
  ['이전 판 판정', (r) => { r.review.security.ruleVersion = 5; }, '운영 판정 기록 없음'],
  ['다른 저장소 링크', (r) => { r.card.proofUrl = `https://github.com/evil/tool/blob/${COMMIT}/a.txt`; }, '근거 링크가 고정 커밋·공식 문서가 아님'],
  ['브랜치 링크', (r) => { r.card.proofUrl = 'https://github.com/acme/tool/blob/main/a.txt'; }, '근거 링크가 고정 커밋·공식 문서가 아님'],
  ['http 링크', (r) => { r.card.proofUrl = `http://github.com/acme/tool/blob/${COMMIT}/a.txt`; }, '근거 링크가 고정 커밋·공식 문서가 아님'],
  ['적지 않은 문서 호스트', (r) => { r.longRead.blocks[1].href = 'https://docs.example.com/x'; }, '근거 링크가 고정 커밋·공식 문서가 아님'],
  ['자막 겹침', (r) => { r.cues = [[0, 5, '가'], [4, 8, '나']]; }, '자막 시점 오류'],
  ['자막이 영상보다 김', (r) => { r.cues = [[0, 13, '가']]; }, '자막 시점 오류'],
  ['폴더와 다른 id', (r) => { r.id = 'other'; }, 'id가 폴더 이름과 다름'],
  ['문구 빠짐', (r) => { r.card.use = ' '; }, '문구 없음: use'],
  ['색 형식', (r) => { r.theme.signal = 'red'; }, '색 지정 오류'],
];

for (const [name, patch, reason] of violations) {
  test(`조건 위반은 빠진다: ${name}`, () => {
    const out = screen([src('v', record('v', patch))]);
    assert.equal(out.shown.length, 0);
    assert.ok(out.excluded[0].reasons.includes(reason), out.excluded[0].reasons.join(' | '));
  });
}

test('적어 둔 공식 문서 호스트와 라이선스 조합(괄호 포함)은 통과한다', () => {
  const out = only(record('d', (r) => {
    r.review.license = '(MIT OR Apache-2.0)';
    r.review.docsHost = 'docs.astral.sh';
    r.card.proofUrl = 'https://docs.astral.sh/uv/concepts/projects/layout/#the-lockfile';
  }));
  assert.deepEqual(out.shown.map((r) => r.id), ['d']);
  assert.equal(only(record('w', (r) => { r.review.license = 'MIT AND Apache-2.0'; })).shown.length, 0);
  for (const bad of ['(MIT OR Apache-2.0', 'MIT) OR (Apache-2.0', 'MIT ()', 'MIT OR', 'OR MIT', `${'('.repeat(50000)}MIT${')'.repeat(50000)}`]) {
    assert.equal(only(record('w', (r) => { r.review.license = bad; })).shown.length, 0, bad);
  }
});

test('발췌 줄의 이름표·덧붙임이 문자열이 아니면 빠진다(렌더 전에 막는다)', () => {
  const out = screen([src('ok', record('ok')), src('bad', record('bad', (r) => { Object.assign(r.card.artifact[0], { label: { value: 'x' } }); }))]);
  assert.deepEqual(out.shown.map((r) => r.id), ['ok']);
  assert.deepEqual(out.excluded[0].reasons, ['증거 발췌 형식 오류']);
});

test('영상 파일이 없으면 빠진다', () => {
  assert.deepEqual(only(record('m'), false).excluded[0].reasons, ['영상 파일 없음', '포스터 파일 없음']);
});

test('깨진 기록 하나가 다른 편을 막지 않는다', () => {
  const out = screen([src('broken', null), { ...src('syntax', null), parseError: 'Unexpected end of JSON input' }, src('ok', record('ok')), src('ok', record('ok'))]);
  assert.deepEqual(out.shown.map((r) => r.id), ['ok']);
  assert.deepEqual(out.excluded.map((e) => e.reasons[0]), ['기록이 객체가 아님', 'JSON 문법 오류: Unexpected end of JSON input', '같은 id가 이미 있음']);
});

test('음성 기록이 있으면 출처·표기 문구까지 갖춰야 한다', () => {
  const voice = { provider: 'Fish Audio', model: 'drama-3', voice: '합성 목소리', credit: 'AI 음성', generatedAt: '2026-12-07' };
  const out = screen([src('ok', record('ok', (r) => { r.voice = voice; })), src('bad', record('bad', (r) => { r.voice = { ...voice, credit: ' ' }; }))]);
  assert.deepEqual(out.shown.map((r) => r.id), ['ok']);
  assert.deepEqual(out.excluded, [{ id: 'bad', reasons: ['음성 기록 형식 오류'] }]);
});

// 실제 콘텐츠 폴더 검사: 새 편을 더하면 이 테스트가 영상 길이·오디오·글꼴 누락을 잡는다(게이트는 미디어를 열지 않는다).
const dir = new URL('./content/', import.meta.url);
const folders = readdirSync(dir).sort();
const loaded = folders.map((folder): ReelSource => {
  const at = (name: string) => (existsSync(new URL(`${folder}/${name}`, dir)) ? `${folder}/${name}` : undefined);
  const media = { folder, video: at('video.mp4'), poster: at('poster.webp') };
  try {
    return { ...media, record: JSON.parse(readFileSync(new URL(`${folder}/reel.json`, dir), 'utf8')) };
  } catch (error) {
    return { ...media, record: null, parseError: String(error) };
  }
});
const statusOf = (src: ReelSource) => (src.record && typeof src.record === 'object' && 'status' in src.record ? src.record.status : undefined);
const actual = screen(loaded);

test('저장소의 실제 콘텐츠: approved 기록은 모두 나오고 held 기록만 빠진다', () => {
  const approved = loaded.filter((s) => statusOf(s) === 'approved').map((s) => s.folder);
  assert.deepEqual(actual.shown.map((r) => r.id).sort(), approved.sort(), JSON.stringify(actual.excluded));
  assert.deepEqual(actual.excluded.map((e) => e.id), loaded.filter((s) => statusOf(s) === 'held').map((s) => s.folder), JSON.stringify(actual.excluded));
  assert.ok(actual.excluded.every((e) => e.reasons[0].startsWith('보류: ')));
  assert.ok(actual.shown.some((r) => r.id === 'agy-powertools') && actual.excluded.some((e) => e.id === 'unlimited-svg'));
});

// MP4 상자를 따라가 moov/mvhd의 영상 길이와 각 moov/trak/mdia/hdlr의 트랙 종류를 읽는다.
function mp4Info(buf: Buffer): { seconds: number; handlers: string[] } {
  const descend: Record<string, string> = { '': 'moov', moov: 'trak', 'moov/trak': 'mdia' };
  let seconds = Number.NaN;
  const handlers: string[] = [];
  const walk = (start: number, end: number, path: string) => {
    for (let at = start; at + 8 <= end;) {
      let size = buf.readUInt32BE(at);
      const type = buf.toString('latin1', at + 4, at + 8);
      let body = at + 8;
      if (size === 1) {
        size = Number(buf.readBigUInt64BE(at + 8));
        body = at + 16;
      } else if (size === 0) size = end - at;
      assert.ok(size >= 8 && at + size <= end, `깨진 MP4 상자: ${path}/${type}`);
      if (descend[path] === type) walk(body, at + size, path ? `${path}/${type}` : type);
      else if (path === 'moov' && type === 'mvhd') {
        const v1 = buf[body] === 1;
        const scale = buf.readUInt32BE(body + (v1 ? 20 : 12));
        const length = v1 ? Number(buf.readBigUInt64BE(body + 24)) : buf.readUInt32BE(body + 16);
        seconds = length / scale;
      } else if (path === 'moov/trak/mdia' && type === 'hdlr') handlers.push(buf.toString('latin1', body + 8, body + 12));
      at += size;
    }
  };
  walk(0, buf.length, '');
  return { seconds, handlers };
}

test('실제 콘텐츠: 영상 길이가 적어 둔 값과 맞고, 자막이 영상 안에서 끝나며, 음성을 적은 편만 소리 트랙이 있다', () => {
  for (const reel of actual.shown) {
    const { seconds, handlers } = mp4Info(readFileSync(new URL(`${reel.id}/video.mp4`, dir)));
    assert.ok(Math.abs(seconds - reel.card.duration) <= 0.5, `${reel.id}: ${seconds} ≠ ${reel.card.duration}`);
    assert.ok(reel.cues[reel.cues.length - 1][1] <= seconds + 0.05, `${reel.id}: 자막이 영상(${seconds}초)보다 김`);
    assert.deepEqual(handlers.sort(), reel.voice ? ['soun', 'vide'] : ['vide'], `${reel.id}: 트랙 ${handlers.join(',')}`);
  }
});

test('실제 콘텐츠: 화면 글꼴이 모든 편의 글자를 담고 있다(빠지면 scripts/subset-reels-font.py)', () => {
  const covered = new Set(readFileSync(new URL('./assets/sans-chars.txt', import.meta.url), 'utf8'));
  for (const reel of actual.shown) {
    const all = [reel.card, reel.cues, reel.longRead, reel.voice].flatMap(function collect(v: unknown): string[] {
      if (typeof v === 'string') return [v];
      if (Array.isArray(v)) return v.flatMap(collect);
      return v && typeof v === 'object' ? Object.values(v).flatMap(collect) : [];
    }).join('');
    const missing = [...new Set(all)].filter((c) => !/\s/.test(c) && !covered.has(c));
    assert.deepEqual(missing, [], reel.id);
  }
});
