// 릴스 후보 그림자 선별 — GitHub 증거 수집 (IF-002).
// 로컬 CLI 전용. 공식 `gh api graphql`(github.com 호스트 명시)만 사용하며, 링크·아카이브·실행 코드 본문은 요청하지 않는다.
// 사실을 확인하지 못한 후보는 facts에서 생략한다(= '증거 없음'이 아니라 '미관측'). 인증·한도·인프라 전체 장애는 예외로 올린다.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

export const MAX_CANDIDATES = 150;
const IDENTITY_BATCH = 10;
const TREE_CONCURRENCY = 3;
const MAX_TREE_BYTES = 6 * 1024 * 1024;
const BLOB_REPOS_PER_QUERY = 5;
const TREE_ENTRY_LIMIT = 20000;
const README_MAX_BYTES = 256 * 1024;
const GUIDE_MAX_BYTES = 128 * 1024;
const GUIDE_MAX_COUNT = 3;
const MAX_ARTIFACTS = 20;
const OID_RE = /^[0-9a-f]{40}$/;
const FULL_NAME_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100})$/;
const SYMLINK_MODE = 40960; // 8진 120000

export class EvidenceInfraError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EvidenceInfraError';
    this.code = code; // 'auth' | 'rate_limit' | 'network' | 'server' | 'protocol'
  }
}

// ---------------------------------------------------------------- 순수 helper

const IMPL_EXT = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'py', 'go', 'rs', 'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs',
  'rb', 'php', 'swift', 'scala', 'dart', 'lua', 'vue', 'svelte', 'zig', 'ex', 'exs', 'clj', 'hs', 'm', 'mm',
]);
const ARCHIVE_EXT = ['zip', 'rar', '7z', 'exe', 'msi', 'dmg', 'pkg', 'tar.gz', 'tgz'];
const DEPENDENCY_DIRS = new Set([
  'node_modules', 'vendor', 'third_party', 'third-party', 'thirdparty', 'bower_components', 'venv', '.venv',
  'pods', '__pycache__', 'site-packages',
]);
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e']);
const GENERIC_LABELS = new Set([
  'setup', 'installer', 'install', 'release', 'releases', 'download', 'downloads', 'app', 'application', 'main', 'software',
  'program', 'build', 'bin', 'dist', 'latest', 'archive', 'data', 'files', 'file', 'project', 'tool', 'tools', 'source',
  'src', 'repo', 'master', 'package', 'pack', 'update', 'updater', 'launcher', 'loader', 'activator', 'new', 'test',
  'output', 'out', 'client', 'server', 'game', 'cheat', 'hack',
]);
const NOISE_TOKENS = new Set([
  'x64', 'x86', 'x32', 'amd64', 'arm64', 'arm', 'win', 'win32', 'win64', 'windows', 'mac', 'macos', 'osx', 'linux',
  'universal', 'portable', 'setup', 'installer', 'install', 'latest', 'release',
  'v',
]);
const DOC_HOST_PREFIX = /^(docs?|wiki|help|support|developer|developers|learn|api)\./;
const PUBLIC_HOST_SUFFIX = [
  'github.com', 'githubusercontent.com', 'github.io', 'githubassets.com', 'gitlab.com', 'bitbucket.org', 'gist.github.com',
  'npmjs.com', 'npmjs.org', 'pypi.org', 'crates.io', 'rubygems.org', 'nuget.org', 'maven.org', 'packagist.org', 'pkg.go.dev',
  'hub.docker.com', 'docker.com', 'ghcr.io', 'homebrew.sh', 'brew.sh', 'chocolatey.org', 'scoop.sh', 'flathub.org', 'snapcraft.io',
  'apps.apple.com', 'play.google.com', 'microsoft.com', 'apple.com', 'google.com', 'mozilla.org', 'wikipedia.org',
  'shields.io', 'badgen.net', 'badge.fury.io', 'codecov.io', 'travis-ci.com', 'travis-ci.org', 'coveralls.io', 'circleci.com',
  'img.shields.io', 'readthedocs.io', 'readthedocs.org', 'gitbook.io', 'netlify.app', 'vercel.app',
  'youtube.com', 'youtu.be', 'twitter.com', 'x.com', 'discord.gg', 'discord.com', 't.me', 'reddit.com', 'medium.com',
  'creativecommons.org', 'opensource.org', 'gnu.org', 'apache.org', 'choosealicense.com', 'spdx.org', 'stackoverflow.com',
  'linkedin.com', 'facebook.com', 'buymeacoffee.com', 'ko-fi.com', 'patreon.com', 'opencollective.com', 'sponsors.github.com',
];
const BADGE_HOST_SUFFIX = ['shields.io', 'badgen.net', 'badge.fury.io', 'codecov.io', 'travis-ci.com', 'travis-ci.org', 'coveralls.io', 'circleci.com', 'github.com', 'githubusercontent.com'];
const DOC_PATH_SEGMENT = new Set([
  'docs', 'doc', 'documentation', 'wiki', 'faq', 'blog', 'license', 'licenses', 'privacy', 'terms', 'support', 'contact',
  'about', 'changelog', 'readme', 'sponsor', 'donate',
]);
const INSTALL_CONTEXT = /(download|install|set\s?up|get\s+started|get\s+it|latest\s+release|activat|다운로드|설치|받기)/i;
const INSTALL_PATH = /(download|install|setup|release|getit|get-)/i;
const GUIDE_NAME = /(install|setup|release|download|getting[-_ ]?started|quick[-_ ]?start|usage|guide)/i;

const hostMatches = (host, suffixes) => suffixes.some((s) => host === s || host.endsWith(`.${s}`));

/** 정규화한 제품 label. 버전·플랫폼·확장자 토큰을 제거하고 범용 이름이면 null. */
export function normalizeProductLabel(fileName) {
  if (typeof fileName !== 'string') return null;
  let base = fileName.split('/').pop().toLowerCase();
  for (const ext of ARCHIVE_EXT) {
    if (base.endsWith(`.${ext}`)) { base = base.slice(0, -(ext.length + 1)); break; }
  }
  const tokens = base
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .filter((t) => !NOISE_TOKENS.has(t) && !/^v?\d+(?:\.\d+)*$/.test(t) && !/^v\d+/.test(t));
  if (tokens.length === 0) return null;
  if (tokens.every((t) => GENERIC_LABELS.has(t))) return null;
  const label = tokens.join('-');
  return label.replace(/-/g, '').length >= 3 ? label : null;
}

const sigTokens = (s) => s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !NOISE_TOKENS.has(t) && !GENERIC_LABELS.has(t) && !/^v?\d+(?:\.\d+)*$/.test(t));

/** 저장소 이름의 정규화 canonical 제품명(유의미 토큰을 '-'로 연결). 유의미 토큰이 없으면 null. */
export function canonicalRepoLabel(repoName) {
  const label = sigTokens(repoName).join('-');
  return label.replace(/-/g, '').length >= 3 ? label : null;
}

/**
 * 아카이브 파일이 이 저장소 자신의 제품 배포물임을 엄격히 입증한 경우에만 외부 label(= 원래 repo 이름 소문자)을 돌려준다.
 * 제품 변형 비교용 productKey(canonicalRepoLabel)는 호출자가 별도로 붙인다.
 * - 유의미 토큰 집합이 같거나, 한쪽이 다른 쪽의 부분집합이면서 일치 토큰이 2개 이상일 때(순서·수식어 차이 허용).
 * - 단일 토큰은 정확히 같을 때만. 단순 부분 문자열·범용 이름은 불인정.
 */
export function artifactLabelFor(fileName, repoName) {
  const label = normalizeProductLabel(fileName);
  const canonical = canonicalRepoLabel(repoName);
  if (!label || !canonical) return null;
  const f = new Set(sigTokens(label));
  const r = new Set(sigTokens(repoName));
  if (f.size === 0 || r.size === 0) return null;
  const inter = [...f].filter((t) => r.has(t)).length;
  const own = (inter === f.size && inter === r.size) || ((inter === f.size || inter === r.size) && inter >= 2);
  return own ? repoName.toLowerCase() : null;
}

const extOf = (name) => {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
};
const isArchiveName = (name) => {
  const n = name.toLowerCase();
  return ARCHIVE_EXT.some((e) => n.endsWith(`.${e}`));
};

/** 설치 링크 키 = sha256(host[:port] + path). host만 소문자화하고 path의 대소문자·슬래시는 보존한다. 쿼리·프래그먼트는 제외. */
export function hashInstallLink(host, path) {
  return createHash('sha256').update(`${host.toLowerCase()}${path}`).digest('hex');
}

function externalInstallHost(url) {
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.')) return null;
  if (hostMatches(host, PUBLIC_HOST_SUFFIX) || DOC_HOST_PREFIX.test(host)) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null; // 단순 루트
  if (segments.some((s) => DOC_PATH_SEGMENT.has(s.toLowerCase()))) return null;
  return url.port ? `${host}:${url.port}` : host;
}

const hasBadgeImage = (inner) => {
  const imgs = [...inner.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)].map((m) => m[1]);
  const html = [...inner.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
  return [...imgs, ...html].some((src) => {
    try {
      const u = new URL(src);
      return hostMatches(u.hostname.toLowerCase(), BADGE_HOST_SUFFIX) || /badge/i.test(u.pathname);
    } catch { return /badge/i.test(src); }
  });
};

const altTextOf = (inner) => inner
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/<img\b[^>]*\balt\s*=\s*["']([^"']*)["'][^>]*>/gi, '$1')
  .replace(/<[^>]+>/g, ' ');

const BARE_URL = /https?:\/\/[^\s"'`<>)\]“”‘’。！？；，、]+/gi;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*)$/;
const FETCH_COMMAND = /(?:^|[\s;&|(])(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i;

const LIST_ITEM = /^ {0,3}(?:[-+*]|\d+[.)]|>)\s+/;
const REFERENCE = /^\s*\[([^\]]+)\]:\s*(\S+)/;
// 안내를 이어 주는 약어의 마침표와 Markdown 서식 기호는 문장의 의미를 바꾸지 않는다.
const CLAUSE_END = /(?:(?<!\b(?:e\.g|i\.e|cf|vs))\.|[!?;])["'”’)\]*_~]*(?=\s|$)|[。！？；]|(?<=\s)[·•|—–](?=\s)|(?=\b(?:docs?|documentation|examples?|samples?)(?:\s+(?:input|value|request|endpoint))?\s*[:：]|(?:입력 예시|예시|문서)\s*[:：])/gi;
const AFTER_EMPHASIS = /\s|$|[)\]}"'»”’。！？；，、]|[.,;:!?]+(?=\s|$|[)\]}"'»”’])/y;
const EXAMPLE_CONTEXT = /\b(?:example|sample|documentation|reference|endpoint)s?\b|예시|예제|문서/i;

// 소프트 줄바꿈만 공백과 같게 읽는다. 제목·목록·참조 정의·코드 블록의 경계는 보존한다.
function* evidenceBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i], mark = FENCE_LINE.exec(text);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) {
        fence = ''; yield { text: '', reset: true };
      } else yield { text, fenced: true };
    } else if (mark && (mark[1][0] === '~' || !mark[2].includes('`'))) {
      fence = mark[1];
    } else if (!text.trim() || HEADING.test(text) || REFERENCE.test(text)) {
      yield { text };
    } else {
      let end = i + 1;
      while (end < lines.length && lines[end].trim() && !/(?: {2}|\\)$/.test(lines[end - 1]) &&
        !FENCE_LINE.test(lines[end]) && !HEADING.test(lines[end]) && !LIST_ITEM.test(lines[end]) && !REFERENCE.test(lines[end])) end++;
      yield { text: end === i + 1 ? text : lines.slice(i, end).join(' '), reset: LIST_ITEM.test(text) };
      i = end - 1;
    }
  }
}

function projectCode(text, targets) {
  if (!text.includes('`')) return text;
  const runs = [], previous = new Map();
  for (const m of text.matchAll(/`+/g)) {
    const width = m[0].length, prev = previous.get(width);
    if (prev !== undefined) runs[prev].close = runs.length;
    previous.set(width, runs.length);
    runs.push({ at: m.index, width, close: -1 });
  }
  let start = 0, line = '';
  for (let i = 0; i < runs.length; i++) {
    const { at, width, close } = runs[i];
    if (close < 0) continue;
    let esc = at;
    while (esc && text[esc - 1] === '\\') esc--;
    if ((at - esc) % 2) continue;
    const code = text.slice(at + width, runs[close].at);
    line += text.slice(start, at);
    const pos = line.length;
    // 링크 라벨은 링크 파서에서 읽을 수 있게 두고, 주변 문장의 본문에서는 코드 전체를 가린다.
    line += /^[\p{L}\p{N} ._+-]+$/u.test(code) ? code : ' ';
    targets.push({ at: pos, end: line.length, code });
    start = runs[close].at + width; i = close;
  }
  return line + text.slice(start);
}

// 실제 쌍인 강조만 지워 본문 URL의 경로에 닫는 기호가 섞이지 않게 한다.
function maskEmphasis(line, masked) {
  if (!/[*_~]/.test(line)) return;
  const opened = new Map();
  for (const m of line.matchAll(/\*+|_+|~{2,}/g)) {
    const mark = m[0], at = m.index, end = at + mark.length;
    if (masked[at] !== mark[0] || line[at - 1] === '\\') continue;
    const before = line[at - 1] || ' ', after = line[end] || ' ';
    const from = opened.get(mark);
    AFTER_EMPHASIS.lastIndex = end;
    if (from !== undefined && !/\s/.test(before) && AFTER_EMPHASIS.test(line)) {
      masked.fill(' ', from, from + mark.length);
      masked.fill(' ', at, end);
      opened.delete(mark);
    } else if (/[\s([{"'«“‘]/.test(before) && !/\s/.test(after)) opened.set(mark, at);
  }
}

function projectTargets(text, fenced, targets) {
  if (!/[`[<]|https?:\/\//i.test(text)) return text;
  const line = fenced ? text : projectCode(text, targets);
  const codeCount = targets.length;
  const masked = line.split('');
  const take = (m, url, label = '') => {
    masked.fill(' ', m.index, m.index + m[0].length);
    if (url) targets.push({ at: m.index, url, label });
  };
  const ref = REFERENCE.exec(line);
  if (ref) take(ref, ref[2], ref[1]);
  for (const m of line.matchAll(/\[((?:[^\[\]]|\[[^\]]*\])*)\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+["'][^)]*["'])?\s*\)/g)) {
    if (masked[m.index] !== '[') continue;
    const image = /!\[|<img\b/i.test(m[1]);
    take(m, line[m.index - 1] !== '!' && !(image && hasBadgeImage(m[1])) && m[2], image ? altTextOf(m[1]) : m[1]);
  }
  for (const m of line.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)(?:<\/a>|$)/gi)) {
    if (masked[m.index] === '<') take(m, !(/<img\b/i.test(m[2]) && hasBadgeImage(m[2])) && m[1], altTextOf(m[2]));
  }
  for (const m of line.matchAll(/<(https?:\/\/[^>\s]+)>/gi)) if (masked[m.index] === '<') take(m, m[1]);
  for (const m of line.matchAll(/<[^>]*>/g)) masked.fill(' ', m.index, m.index + m[0].length);
  for (let i = 0; i < codeCount; i++) masked.fill(' ', targets[i].at, targets[i].end);
  if (!fenced) maskEmphasis(line, masked);
  for (const m of masked.join('').matchAll(BARE_URL)) {
    const url = m[0].replace(/[.,;:!?]+$/, '');
    masked.fill(' ', m.index, m.index + url.length); // URL 뒤 문장부호는 남긴다.
    targets.push({ at: m.index, url, label: '' });
  }
  return masked.join('');
}

// 링크/코드의 위치를 보존한 채 URL과 코드 속 문장부호가 아닌 본문의 경계만 사용한다.
function* evidenceClauses(text, fenced) {
  const targets = [];
  const prose = projectTargets(text, fenced, targets);
  if (targets.length > 1) targets.sort((a, b) => a.at - b.at);
  let start = 0, first = 0;
  for (const m of prose.matchAll(CLAUSE_END)) {
    if (!m[0].length && (first === targets.length || targets[first].at >= m.index)) continue;
    const end = m.index + m[0].length;
    let next = first;
    while (next < targets.length && targets[next].at < end) next++;
    yield { prose: prose.slice(start, end), targets: targets.slice(first, next), closed: true };
    start = end; first = next;
  }
  if (start < prose.length) yield { prose: prose.slice(start), targets: first ? targets.slice(first) : targets, closed: false };
}

function parseHttp(text) {
  try { return new URL(text.replace(/[.,;:!?]+$/, '')); } catch { return null; }
}

/**
 * README/설치 가이드 Markdown에서 링크를 읽는다(따라가지 않음).
 * - external: 설치 행동으로 판단된 외부 링크의 host+path 해시(공용 호스트·루트·문서·배지 제외)
 * - local: 같은 저장소의 설치/릴리스 가이드 후보 상대 경로(.md)
 * - inlineInstall: 인라인 설치 안내만으로는 주소를 확정하거나 반복 배포로 제외하지 않는다.
 */
export function extractInstallLinks(markdown, ctx = {}) {
  const external = new Set();
  const local = [];
  let unverifiable = false;
  let inlineInstall = false;
  if (typeof markdown !== 'string') return { external: [], local, unverifiable, inlineInstall };
  const self = typeof ctx.self === 'string' ? ctx.self.toLowerCase() : null;
  const refs = (ctx.refs || []).filter((r) => typeof r === 'string' && r);
  // 같은 저장소의 고정 ref 절대 URL은 로컬 경로로 매핑하고, 검증할 수 없는 GitHub 설치 가이드는 미확인으로 남긴다(URL은 따라가지 않음).
  const githubGuide = (url) => {
    const host = url.hostname.toLowerCase();
    const segs = url.pathname.split('/').filter(Boolean).map(decodeURIComponentSafe);
    let owner; let repo; let rest;
    if (host === 'github.com' || host === 'www.github.com') {
      if (segs.length < 5 || !['blob', 'tree', 'raw'].includes(segs[2])) return null;
      [owner, repo] = segs; rest = segs.slice(3).join('/');
    } else if (host === 'raw.githubusercontent.com') {
      if (segs.length < 4) return null;
      [owner, repo] = segs; rest = segs.slice(2).join('/');
    } else return null;
    if (!/\.(md|markdown)$/i.test(rest) || !GUIDE_NAME.test(rest)) return null;
    if (self && `${owner}/${repo}`.toLowerCase() === self) {
      for (const ref of refs) {
        if (rest.startsWith(`${ref}/`)) return { path: rest.slice(ref.length + 1) };
      }
    }
    return { unverifiable: true };
  };
  let installDepth = 0, lead = '';
  for (const { text, fenced, reset } of evidenceBlocks(markdown)) {
    if (reset) lead = '';
    if (!text.trim()) { if (lead !== 'intro') lead = ''; continue; }
    const hm = !fenced && HEADING.exec(text);
    if (hm) {
      const depth = hm[1].length;
      if (depth <= installDepth) installDepth = 0;
      if (!installDepth && INSTALL_CONTEXT.test(hm[2])) installDepth = depth;
      lead = '';
    }
    for (const clause of evidenceClauses(text, fenced)) {
      const { prose, targets } = clause;
      const explicit = INSTALL_CONTEXT.test(prose);
      const implicit = installDepth > 0 || !!lead;
      if (!fenced) lead = !hm && !clause.closed && !targets.length && explicit ? (/[:：]\s*$/.test(prose) ? 'intro' : 'soft') : '';
      if (!targets.length) continue;
      const alone = !/[\p{L}\p{N}]/u.test(prose);
      const sectionAction = implicit && !EXAMPLE_CONTEXT.test(prose);
      let firstHost, firstPath, competing = false;
      const clicks = [];
      const candidateHost = (url) => {
        const host = externalInstallHost(url);
        if (host) {
          if (!firstHost) { firstHost = host; firstPath = url.pathname; }
          else if (firstHost !== host || firstPath !== url.pathname) competing = true;
        }
        return host;
      };
      for (const t of targets) {
        if (t.code !== undefined) {
          const words = t.code.replace(BARE_URL, ' ');
          const fetch = FETCH_COMMAND.test(words);
          const intent = explicit || INSTALL_CONTEXT.test(words) || (sectionAction && (alone || fetch || /\b(?:run|use|execute|enter|open|visit)\b|실행/i.test(prose)));
          if (intent && /^[^\s:]+\.(?:md|markdown)$/i.test(t.code) && GUIDE_NAME.test(t.code)) local.push(t.code);
          for (const m of t.code.matchAll(BARE_URL)) {
            const url = parseHttp(m[0]);
            if (!url) continue;
            const host = candidateHost(url);
            const installCommand = fetch && (INSTALL_PATH.test(url.pathname) || /\.(?:sh|ps1|exe|msi|pkg|dmg)$/i.test(url.pathname) ||
              /\|\s*(?:sudo\s+)?(?:sh|bash|pwsh|iex)\b/i.test(words));
            if (!intent && !installCommand && !(alone && t.code.trim() === m[0] && INSTALL_PATH.test(url.pathname))) continue;
            const g = githubGuide(url);
            if (g?.path) local.push(g.path);
            else if (g?.unverifiable || host) inlineInstall = true;
          }
        } else {
          const raw = t.url.replace(/^<|>$/g, '');
          if (/^https?:\/\//i.test(raw)) {
            let url;
            try { url = new URL(raw); } catch { continue; }
            const g = githubGuide(url);
            if (g) { if (g.unverifiable) unverifiable = true; else local.push(g.path); continue; }
            const host = candidateHost(url);
            if (host) clicks.push({ host, path: url.pathname, direct: INSTALL_CONTEXT.test(t.label) || INSTALL_PATH.test(url.pathname) });
          } else if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) {
            const path = decodeURIComponentSafe(raw.split(/[?#]/, 1)[0]);
            if (/\.(?:md|markdown)$/i.test(path) && GUIDE_NAME.test(path)) local.push(path);
          }
        }
      }
      // 공용 문서/배지는 경쟁 설치 대상이 아니다. 서로 다른 실제 목적지에는 문장 전체의 지시를 빌려주지 않는다.
      const directed = !competing && (explicit || (implicit && (alone || (fenced && FETCH_COMMAND.test(prose)))));
      for (const click of clicks) if (click.direct || directed) external.add(hashInstallLink(click.host, click.path));
    }
  }
  return { external: [...external].sort(), local: [...new Set(local)], unverifiable, inlineInstall };
}

function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; } // 해석 불가 경로는 그대로 두어 조회 실패(미관측)로 이어진다
}

/** README 기준 상대 경로를 루트 상대 경로로 정규화. 루트를 벗어나거나 의심스러우면 null. */
export function resolveLocalPath(baseDir, rel) {
  if (!rel || rel.includes('\\') || rel.includes('\0')) return null;
  const parts = rel.startsWith('/') ? [] : baseDir.split('/').filter(Boolean);
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (parts.length === 0) return null; parts.pop(); continue; }
    parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

function isTestPath(path, name) {
  const segs = path.split('/').slice(0, -1).map((s) => s.toLowerCase());
  if (segs.some((s) => TEST_DIRS.has(s))) return true;
  return /(?:[._-])(?:test|spec)\.[a-z0-9]+$/i.test(name) || /^test_.+\.py$/i.test(name) || /_test\.go$/i.test(name);
}

/**
 * 열거한 파일 목록에서 구현/테스트/아카이브 지표를 낸다.
 * @param {{path:string,name:string,size:number|null,oid:string,mode?:number}[]} files
 * @param {{complete:boolean,skipped:boolean}} scope 트리 열거가 완전했는지
 */
export function analyzeFiles(files, repoName, scope) {
  let implCount = 0;
  let implBytes = 0;
  let sizeUnknown = false;
  let testCount = 0;
  let maxImplDepth = 0;
  const artifacts = new Map();
  let ambiguousArchive = false;
  for (const f of files) {
    if (f.mode === SYMLINK_MODE) continue;
    const depth = f.path.split('/').length - 1;
    if (isArchiveName(f.name)) {
      if (depth !== 0) continue; // 배포물은 루트의 제품별 패키지만. 하위 번들·테스트 fixture는 무관.
      if (typeof f.size === 'number' && f.size > 0 && OID_RE.test(f.oid)) {
        const label = artifactLabelFor(f.name, repoName);
        if (label) artifacts.set(`${f.oid}:${label}`, { oid: f.oid, label, productKey: canonicalRepoLabel(repoName), fileProductKey: normalizeProductLabel(f.name), filename: f.path });
        else ambiguousArchive = true; // 루트에 배포물처럼 보이나 본인 제품임을 입증하지 못함
      } else if (typeof f.size !== 'number' || !OID_RE.test(f.oid)) ambiguousArchive = true;
      continue;
    }
    if (!IMPL_EXT.has(extOf(f.name))) continue;
    if (typeof f.size !== 'number') { sizeUnknown = true; continue; }
    if (isTestPath(f.path, f.name)) {
      if (f.size >= 100) testCount += 1;
      continue;
    }
    implCount += 1;
    implBytes += f.size;
    maxImplDepth = Math.max(maxImplDepth, depth);
  }
  const complete = scope.complete && !scope.skipped && !sizeUnknown;
  return {
    implCount,
    implBytes,
    testCount,
    complete,
    // 잘리거나 일부만 본 트리는 thin이 아니다. 완전 열거했고 구현이 작고 얕을 때만 true.
    thin: complete && implCount <= 3 && implBytes <= 20000 && maxImplDepth <= 1,
    source: implCount >= 4 && implBytes >= 10000,
    hasTests: testCount >= 1,
    // 입증된 루트 배포물은 항상 보존한다. 입증된 것이 없고 루트에 입증 불가 배포물만 있으면 null(보류). []는 루트에서 확인된 '없음'(루트 열거는 항상 완전).
    artifacts: artifacts.size === 0 && ambiguousArchive ? null : [...artifacts.values()].sort((a, b) => (a.oid + a.label).localeCompare(b.oid + b.label)).slice(0, MAX_ARTIFACTS),
    ambiguousArchive,
  };
}

function normalizeSpdx(info) {
  const id = info && typeof info.spdxId === 'string' ? info.spdxId : null;
  if (!id || !/^[A-Za-z0-9.+-]+$/.test(id)) return null;
  return ['NOASSERTION', 'NONE', 'OTHER'].includes(id.toUpperCase()) ? null : id;
}

/** 공개 identity·head를 검증해 정규화. 확인 불가면 null(사실 생략). */
export function normalizeIdentity(node, request) {
  if (!node || typeof node !== 'object') return null;
  if (node.databaseId !== request.id) return null;
  if (typeof node.nameWithOwner !== 'string' || node.nameWithOwner.toLowerCase() !== request.fullName.toLowerCase()) return null;
  if (node.isPrivate !== false || node.visibility !== 'PUBLIC') return null;
  const target = node.defaultBranchRef && node.defaultBranchRef.target;
  const commit = target && target.oid;
  const tree = target && target.tree && target.tree.oid;
  if (typeof commit !== 'string' || typeof tree !== 'string' || !OID_RE.test(commit) || !OID_RE.test(tree)) return null;
  // 계보: 공개 부모 체인을 끝까지 확인한 경우만 확정. 포크인데 부모를 못 보면 미확정.
  let lineage = node.nameWithOwner;
  let lineageConfirmed = true;
  if (typeof node.isFork !== 'boolean') lineageConfirmed = false;
  else if (node.isFork === true) {
    let cur = node.parent;
    let last = null;
    while (cur && typeof cur.nameWithOwner === 'string') { last = cur; cur = cur.parent; }
    if (last && last.isFork !== true) lineage = last.nameWithOwner;
    else lineageConfirmed = false;
  }
  const defaultBranch = node.defaultBranchRef && typeof node.defaultBranchRef.name === 'string' ? node.defaultBranchRef.name : null;
  const releases = node.releases && Number.isInteger(node.releases.totalCount) ? node.releases.totalCount : null;
  return {
    id: node.databaseId,
    fullName: node.nameWithOwner,
    commit,
    tree,
    lineage,
    lineageConfirmed,
    archived: typeof node.isArchived === 'boolean' ? node.isArchived : null,
    license: normalizeSpdx(node.licenseInfo),
    releaseCount: releases,
    defaultBranch,
  };
}

// ---------------------------------------------------------------- GraphQL 실행

function classifyFailure(text, exitCode) {
  const t = String(text || '');
  if (/rate limit|secondary rate|abuse detection|RATE_LIMITED/i.test(t)) {
    return new EvidenceInfraError('rate_limit', 'GitHub API 호출 한도에 걸려 증거를 수집하지 못했습니다. 잠시 후 다시 실행하세요.');
  }
  if (/gh auth login|authentication|bad credentials|requires authentication|HTTP 401|not logged in|GH_TOKEN/i.test(t)) {
    return new EvidenceInfraError('auth', 'gh 인증이 필요합니다(`gh auth login`). 증거를 수집하지 못했습니다.');
  }
  if (/HTTP 5\d\d|502|503|504|Service Unavailable|Bad Gateway/i.test(t)) {
    return new EvidenceInfraError('server', 'GitHub 서버 오류로 증거를 수집하지 못했습니다.');
  }
  if (/ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|dial tcp|no such host|timeout|Could not resolve|network|tls/i.test(t)) {
    return new EvidenceInfraError('network', 'GitHub 네트워크 연결 실패로 증거를 수집하지 못했습니다.');
  }
  return new EvidenceInfraError('protocol', `gh 호출이 실패했습니다(exit ${exitCode}): ${t.slice(0, 200)}`);
}

/** 쉘 없이 gh를 실행한다. 응답이 maxBytes를 넘으면 중단하고 over=true로 알린다. */
function runGh(args, { stdin = null, timeoutMs = 120000, maxBytes = Infinity } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, {
      shell: false,
      windowsHide: true,
      env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' },
    });
    const out = [];
    const err = [];
    let size = 0;
    let over = false;
    const timer = setTimeout(() => { child.kill(); reject(new EvidenceInfraError('network', 'gh 호출 시간이 초과되었습니다.')); }, timeoutMs);
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size > maxBytes) { over = true; child.kill(); return; }
      out.push(d);
    });
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new EvidenceInfraError('protocol', `gh를 실행할 수 없습니다: ${e.code || e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, over, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

/** 기본 GraphQL 실행기: github.com 호스트를 명시하고 쿼리는 stdin으로 전달한다. */
export async function ghGraphQL(query, { timeoutMs = 120000 } = {}) {
  const r = await runGh(['api', 'graphql', '--hostname', 'github.com', '--input', '-'], { stdin: JSON.stringify({ query }), timeoutMs });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 아래에서 분류 */ }
  if (json && typeof json === 'object' && (json.data || json.errors)) return json;
  throw classifyFailure(`${r.stderr}\n${r.stdout}`, r.code);
}

/**
 * 기본 tree 실행기: 공식 REST GET /repos/{owner}/{repo}/git/trees/{oid}?recursive=1 (메타데이터만, blob·링크를 따라가지 않음).
 * 개별 저장소 결손(404/409/422/403/451)·과대 응답은 null. 인증·한도·5xx·네트워크는 EvidenceInfraError로 던진다.
 */
export async function ghRestTree(req, oid) {
  if (!FULL_NAME_RE.test(`${req.owner}/${req.name}`) || !OID_RE.test(oid)) return null;
  const r = await runGh(
    ['api', '--hostname', 'github.com', '-H', 'Accept: application/vnd.github+json', `repos/${req.owner}/${req.name}/git/trees/${oid}?recursive=1`],
    { timeoutMs: 60000, maxBytes: MAX_TREE_BYTES },
  );
  if (r.over) return null;
  if (r.code === 0) {
    try { return JSON.parse(r.stdout); } catch { throw new EvidenceInfraError('protocol', 'GitHub tree 응답을 해석하지 못했습니다.'); }
  }
  const text = `${r.stderr}\n${r.stdout}`;
  const err = classifyFailure(text, r.code);
  if (err.code !== 'protocol') throw err;
  if (/HTTP (404|409|422|403|451)\b/.test(text)) return null;
  throw err;
}

const gq = (s) => JSON.stringify(s); // 검증된 값만 넣으며 JSON 문자열은 유효한 GraphQL 문자열이다.

/**
 * 한 쿼리를 실행하고 alias별 결과를 돌려준다.
 * NOT_FOUND/별칭 단위 오류는 해당 alias를 null(미관측)로, 인증·한도·전체 장애는 예외로 올린다.
 */
async function execute(run, query, meta) {
  const res = await run(query, meta);
  const errors = Array.isArray(res && res.errors) ? res.errors : [];
  const aliases = meta.items.map((i) => i.alias);
  const data = (res && res.data) || {};
  const failed = new Set();
  for (const e of errors) {
    const type = String(e.type || '');
    const msg = String(e.message || '');
    if (type === 'RATE_LIMITED' || /rate limit|abuse|secondary/i.test(msg)) throw classifyFailure(`RATE_LIMITED ${msg}`, 0);
    if (/bad credentials|requires authentication/i.test(msg)) throw classifyFailure(msg, 0);
    const alias = Array.isArray(e.path) ? e.path[0] : null;
    if (typeof alias !== 'string' || !aliases.includes(alias)) {
      throw new EvidenceInfraError('server', `GitHub GraphQL 오류로 증거를 수집하지 못했습니다: ${msg.slice(0, 200) || type}`);
    }
    failed.add(alias);
  }
  const nonNotFound = errors.filter((e) => e.type !== 'NOT_FOUND').length;
  if (aliases.length > 0 && failed.size === aliases.length && nonNotFound === errors.length) {
    throw new EvidenceInfraError('server', 'GitHub GraphQL이 모든 요청에서 오류를 돌려주어 증거를 수집하지 못했습니다.');
  }
  const result = new Map();
  for (const a of aliases) result.set(a, failed.has(a) ? null : (data[a] ?? null));
  return result;
}

const chunk = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

const IDENTITY_FIELDS = `databaseId nameWithOwner isPrivate visibility isArchived isFork
  licenseInfo { spdxId }
  defaultBranchRef { name target { ... on Commit { oid tree { oid } } } }
  releases(first: 1) { totalCount }
  parent { nameWithOwner isFork parent { nameWithOwner isFork parent { nameWithOwner isFork } } }`;

// ---------------------------------------------------------------- 수집

function validateRepos(repos) {
  if (!Array.isArray(repos)) throw new TypeError('repos는 배열이어야 합니다.');
  if (repos.length > MAX_CANDIDATES) throw new RangeError(`후보는 최대 ${MAX_CANDIDATES}개까지 허용합니다.`);
  const seen = new Set();
  const valid = [];
  for (const r of repos) {
    if (!r || !Number.isSafeInteger(r.id) || r.id <= 0 || typeof r.fullName !== 'string') continue;
    const m = FULL_NAME_RE.exec(r.fullName);
    if (!m) continue;
    const key = `${r.id}|${r.fullName.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push({ id: r.id, fullName: r.fullName, owner: m[1], name: m[2] });
  }
  return valid;
}

/**
 * 공식 REST tree 응답을 파일 목록으로 정규화한다. sha 불일치·잘림·과대·형식 불량이면 null(미확인).
 * 의존성 디렉터리 내부와 서브모듈은 열거하지 않고 skipped로 표시한다.
 */
export function normalizeTreeListing(json, expectedOid) {
  if (!json || typeof json !== 'object' || json.sha !== expectedOid || json.truncated !== false) return null;
  if (!Array.isArray(json.tree) || json.tree.length >= TREE_ENTRY_LIMIT) return null;
  const files = [];
  let skipped = false;
  for (const e of json.tree) {
    if (!e || typeof e.path !== 'string' || e.path === '' || typeof e.type !== 'string') return null;
    const segs = e.path.split('/');
    if (segs.some((x) => x === '' || x === '.' || x === '..') || e.path.includes('\\')) return null;
    const last = segs[segs.length - 1];
    if (segs.slice(0, -1).some((x) => DEPENDENCY_DIRS.has(x.toLowerCase()))) { skipped = true; continue; }
    if (e.type === 'tree') { if (DEPENDENCY_DIRS.has(last.toLowerCase())) skipped = true; continue; }
    if (e.type === 'commit') { skipped = true; continue; } // 서브모듈 등 외부 내용
    if (e.type !== 'blob' || typeof e.sha !== 'string' || !OID_RE.test(e.sha)) return null;
    files.push({ path: e.path, name: last, size: Number.isInteger(e.size) ? e.size : null, oid: e.sha, mode: parseInt(e.mode, 8) });
  }
  return { files, skipped };
}

async function mapLimit(items, limit, fn) {
  let i = 0;
  const worker = async () => { while (i < items.length) { const item = items[i++]; await fn(item); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function fetchBlobs(run, wants) {
  // wants: [{s, key, oid}] → Map(key → {text}|null)
  const results = new Map();
  const bySt = new Map();
  for (const w of wants) {
    if (!bySt.has(w.s)) bySt.set(w.s, []);
    bySt.get(w.s).push(w);
  }
  for (const group of chunk([...bySt.entries()], BLOB_REPOS_PER_QUERY)) {
    const items = group.map(([s, list], i) => ({
      alias: `q${i}`, owner: s.req.owner, name: s.req.name, id: s.req.id,
      oids: list.map((w, j) => ({ alias: `b${j}`, oid: w.oid })),
    }));
    const query = `query {\n${items.map((it) => `${it.alias}: repository(owner: ${gq(it.owner)}, name: ${gq(it.name)}) { databaseId isPrivate ${it.oids.map((o) => `${o.alias}: object(oid: ${gq(o.oid)}) { ... on Blob { byteSize isTruncated isBinary text } }`).join(' ')} }`).join('\n')}\n}`;
    const res = await execute(run, query, { kind: 'blob', items });
    group.forEach(([s, list], gi) => {
      const node = res.get(items[gi].alias);
      list.forEach((w, j) => {
        const pub = node && node.databaseId === s.req.id && node.isPrivate === false;
        if (node && !pub) s.notPublic = true;
        const b = pub ? node[`b${j}`] : null;
        const okBlob = b && typeof b.text === 'string' && b.isTruncated === false && b.isBinary === false;
        results.set(w.key, okBlob ? { text: b.text } : null);
      });
    });
  }
  return results;
}

const linkCtx = (s) => ({ self: s.req.fullName, refs: [s.identity.commit, s.identity.defaultBranch].filter(Boolean) });

const README_RANK = (name) => {
  const n = name.toLowerCase();
  if (n === 'readme.md') return 0;
  if (n === 'readme.markdown' || n === 'readme.mdx') return 1;
  if (n === 'readme') return 2;
  if (n === 'readme.txt' || n === 'readme.rst') return 3;
  return -1;
};

/**
 * 후보 저장소의 증거를 수집한다.
 * @param {{id:number,fullName:string}[]} repos 공개 GitHub databaseId와 fullName
 * @param {{runGraphQL?:(query:string, meta:object)=>Promise<object>, now?:()=>Date}} [options] 테스트용 실행기 주입
 * @returns {Promise<object[]>} 공개 identity 확인 후보의 facts(미확인은 생략, 설치 조사 불완전은 installKeys:null)
 */
export async function collectReelEvidence(repos, options = {}) {
  const run = options.runGraphQL || ((q) => ghGraphQL(q));
  const runTree = options.runTree || ((req, oid) => ghRestTree(req, oid));
  const now = options.now || (() => new Date());
  const valid = validateRepos(repos);
  const states = [];

  // 1) 공개 identity와 head 고정
  for (const group of chunk(valid, IDENTITY_BATCH)) {
    const items = group.map((r, i) => ({ alias: `r${i}`, owner: r.owner, name: r.name, id: r.id }));
    const query = `query {\n${items.map((it) => `${it.alias}: repository(owner: ${gq(it.owner)}, name: ${gq(it.name)}) { ${IDENTITY_FIELDS} }`).join('\n')}\n}`;
    const res = await execute(run, query, { kind: 'identity', items });
    group.forEach((req, i) => {
      const identity = normalizeIdentity(res.get(items[i].alias), req);
      if (!identity) return;
      states.push({ req, identity, files: [], skipped: false, treeOk: false });
    });
  }
  // 같은 databaseId가 다른 fullName으로 중복되면 둘 다 모호하므로 생략
  const idCount = new Map();
  for (const s of states) idCount.set(s.req.id, (idCount.get(s.req.id) || 0) + 1);
  const live = states.filter((s) => idCount.get(s.req.id) === 1);

  // 2) 고정 root tree sha를 공식 REST로 1회씩 조회(동시 ${TREE_CONCURRENCY}개). 확인 못 한 저장소는 identity-only로 남긴다.
  let treeAttempts = 0;
  let treeInfraFails = 0;
  await mapLimit(live, TREE_CONCURRENCY, async (s) => {
    treeAttempts += 1;
    try {
      const json = await runTree(s.req, s.identity.tree);
      const listing = normalizeTreeListing(json, s.identity.tree);
      if (listing) { s.files = listing.files; s.skipped = listing.skipped; s.treeOk = true; }
    } catch (e) {
      if (e instanceof EvidenceInfraError && (e.code === 'server' || e.code === 'network')) { treeInfraFails += 1; s.treeInfraError = e; } else throw e;
    }
  });
  if (treeInfraFails > 0 && treeInfraFails === treeAttempts && treeAttempts >= 2) {
    throw live.find((s) => s.treeInfraError).treeInfraError; // 전부 실패 = 시스템 장애
  }
  const rooted = live.filter((s) => s.treeOk);

  // 3) README(루트)와 README가 링크한 로컬 가이드 후보
  const readmeWants = [];
  for (const s of rooted) {
    const root = s.files.filter((f) => !f.path.includes('/') && README_RANK(f.name) >= 0).sort((a, b) => README_RANK(a.name) - README_RANK(b.name));
    s.readme = root[0] || null;
    if (s.readme) {
      if (s.readme.mode === SYMLINK_MODE || typeof s.readme.size !== 'number' || s.readme.size > README_MAX_BYTES) s.unobserved = true;
      else readmeWants.push({ s, key: s, oid: s.readme.oid });
    }
  }
  const readmes = await fetchBlobs(run, readmeWants);
  for (const s of rooted) {
    s.external = new Set();
    s.links = null;
    if (!s.readme || s.unobserved) continue;
    const got = readmes.get(s);
    if (!got) { s.unobserved = true; continue; }
    s.links = extractInstallLinks(got.text, linkCtx(s));
    if (s.links.unverifiable) s.unobserved = true; // 검증할 수 없는 GitHub 설치 가이드는 신호 없음으로 단정하지 않는다
    s.inlineInstall = s.links.inlineInstall;
    s.links.external.forEach((k) => s.external.add(k));
  }

  // 3b) 로컬 가이드 해석: 없는 파일·생략된 디렉터리·루트 밖·거부된 경로는 모두 미관측이다.
  const guideWants = [];
  for (const s of rooted) {
    if (!s.links || s.unobserved) continue;
    const index = new Map(s.files.map((f) => [f.path, f]));
    const wanted = [];
    for (const rel of s.links.local) {
      const path = resolveLocalPath('', rel);
      if (!path) { s.unobserved = true; continue; }
      if (!wanted.includes(path)) wanted.push(path);
    }
    if (wanted.length > GUIDE_MAX_COUNT) s.unobserved = true;
    s.guides = [];
    for (const path of wanted.slice(0, GUIDE_MAX_COUNT)) {
      const f = index.get(path);
      if (!f || f.mode === SYMLINK_MODE || typeof f.size !== 'number' || f.size > GUIDE_MAX_BYTES) { s.unobserved = true; continue; }
      guideWants.push({ s, key: `${s.req.id}:${path}`, oid: f.oid });
      s.guides.push(`${s.req.id}:${path}`);
    }
  }
  const guides = await fetchBlobs(run, guideWants);
  for (const s of rooted) {
    for (const key of s.guides || []) {
      const got = guides.get(key);
      if (!got) { s.unobserved = true; continue; }
      const g = extractInstallLinks(got.text, linkCtx(s));
      if (g.unverifiable) s.unobserved = true;
      if (g.inlineInstall) s.inlineInstall = true;
      g.external.forEach((k) => s.external.add(k));
    }
  }

  // 3c) 전후 공개 identity 재확인: 비공개로 바뀌었거나 ID/이름이 달라진 후보의 자료는 새 사실로 쓰지 않는다.
  const stillPublic = new Set();
  for (const group of chunk(live, IDENTITY_BATCH)) {
    const items = group.map((s, i) => ({ alias: `r${i}`, owner: s.req.owner, name: s.req.name, id: s.req.id }));
    const query = `query {\n${items.map((it) => `${it.alias}: repository(owner: ${gq(it.owner)}, name: ${gq(it.name)}) { databaseId nameWithOwner isPrivate visibility }`).join('\n')}\n}`;
    const res = await execute(run, query, { kind: 'recheck', items });
    group.forEach((s, i) => {
      const n = res.get(items[i].alias);
      if (n && n.databaseId === s.req.id && typeof n.nameWithOwner === 'string' && n.nameWithOwner.toLowerCase() === s.req.fullName.toLowerCase() && n.isPrivate === false && n.visibility === 'PUBLIC') stillPublic.add(s);
    });
  }

  // 4) facts (재확인에서 공개가 아닌 후보와 blob 단계에서 비공개로 바뀐 후보는 제외)
  const observedAt = now().toISOString();
  const facts = [];
  for (const s of live.filter((r) => stillPublic.has(r) && !r.notPublic)) {
    const id = s.identity;
    const base = {
      id: id.id,
      fullName: id.fullName,
      commit: id.commit,
      tree: id.tree,
      lineage: id.lineage,
      archived: id.archived,
      license: id.license,
      noRelease: id.releaseCount === null ? null : id.releaseCount === 0,
      productKey: canonicalRepoLabel(s.req.name),
      observedAt,
    };
    if (!s.treeOk) {
      // 트리를 확인하지 못함(NOT_FOUND·잘림·과대·장애): identity만 남기고 긍정 근거는 모두 보류.
      facts.push({ ...base, source: false, projectProof: false, thin: false, artifacts: null, installKeys: null });
      continue;
    }
    const a = analyzeFiles(s.files, s.req.name, { complete: true, skipped: s.skipped });
    const lineageOk = id.lineageConfirmed;
    // 인라인 안내는 제작만 보류시킨다. 별도로 확인한 설치 링크가 있다면 그 근거까지 버리지는 않는다.
    const installKnown = lineageOk && !s.unobserved && (!s.inlineInstall || s.external.size > 0);
    facts.push({
      ...base,
      source: a.source,
      projectProof: (a.hasTests && a.implCount > 0) || (id.releaseCount > 0 && a.source),
      thin: installKnown && a.thin,
      artifacts: lineageOk ? a.artifacts : null,
      installKeys: installKnown ? [...s.external].sort() : null,
    });
  }
  return facts;
}
