import { pool } from '../config/db.js';
import { analyzeReadmeAsync, hasArchiveExtension } from './security-engine.js';
import { RULE_VERSION } from './readme-scan.js';

const licenses = new Set(['MIT','Apache-2.0','BSD-2-Clause','BSD-3-Clause','ISC','0BSD','MPL-2.0','Unlicense',
  ...['GPL-2.0','GPL-3.0','LGPL-2.1','LGPL-3.0','AGPL-3.0'].flatMap(s => [s,`${s}-only`,`${s}-or-later`])]);
const repoUrl = /^https:\/\/github\.com\/([a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100})\/?$/;
export function projectInput(body) {
  const { url, intro } = body ?? {};
  const fullName = typeof url === 'string' && repoUrl.exec(url)?.[1];
  if (!fullName || /\/(?:\.|\.\.)$/.test(fullName) || typeof intro !== 'string') return null;
  const text = intro.trim().normalize('NFKC');
  if (text.length < 10 || text.length > 200 || /[<>\p{Cc}\p{Cf}]|(?:https?|ftp|mailto):|www\.|\/\/|[\p{L}\d-]+\.[a-z]{2,}\b/iu.test(text)) return null;
  return {fullName, intro:text};
}

// 304일 때만 원문을 재사용한다. 서버 공개 수집용 한도 중 마지막 1,000회는 수집에 남긴다.
export function projectReader(request, token) {
  const cache = new Map();
  let pausedUntil = 0, bytes = 0;
  return async function read(path, signal, raw=false) {
    if (!token || Date.now() < pausedUntil) throw new Error('공개 조회 불가');
    const prior = cache.get(path);
    const response = await request(`https://api.github.com/repos/${path}`, { signal, redirect:'error',
      headers:{ Accept:raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        Authorization:`Bearer ${token}`, ...(prior && {'If-None-Match':prior.etag}) } });
    const remaining = response.headers.get('x-ratelimit-remaining');
    if (remaining !== null && Number(remaining) <= 1000 || response.status === 429 || response.status === 403) {
      pausedUntil = Math.max(Date.now()+60000,Number(response.headers.get('x-ratelimit-reset'))*1000 || 0);
    }
    if (response.status === 304 && prior) return prior.value;
    if (!response.ok) { await response.body?.cancel(); throw new Error('GitHub 조회 실패'); }
    const {value,size} = await decode(response,raw);
    const etag = response.headers.get('etag');
    if (prior && cache.get(path) === prior) { cache.delete(path); bytes -= prior.size; }
    if (etag && !cache.has(path) && (raw || !path.includes('/') || value?.private !== true)) {
      while (cache.size >= 256 || bytes+size > 8*1024*1024) {
        const first = cache.keys().next().value;
        bytes -= cache.get(first).size;
        cache.delete(first);
      }
      cache.set(path,{etag,value,size});
      bytes += size;
    }
    return value;
  };
}
const github = projectReader(fetch,process.env.PUBLIC_GITHUB_TOKEN);

async function decode(response,raw) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > (raw ? 512 : 2048)*1024) throw new Error('원본 크기 제한');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
  return {value:raw ? text : JSON.parse(text),size};
}

async function blocked(id) {
  const [rows] = await pool.query(`SELECT 1 FROM repo_security_verdicts WHERE github_id=? AND
    (verdict!='clean' OR cluster_hidden!=0 OR release_lure!=0)`,[id]);
  return rows.length !== 0;
}

export async function inspectProject(fullName, ownerId, {get=github, denied=blocked}={}) {
  const signal = AbortSignal.timeout(10000);
  const meta = await get(fullName,signal);
  const {id,owner,license,default_branch:branch} = meta;
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(ownerId) || ownerId < 1 || owner?.id !== ownerId || owner.type !== 'User' ||
      meta.full_name?.toLowerCase() !== fullName.toLowerCase() || meta.private !== false || meta.fork !== false || meta.archived !== false ||
      meta.disabled !== false || !licenses.has(license?.spdx_id) || !branch || !Number.isSafeInteger(meta.size) || meta.size < 0) return null;
  const headPath = `${fullName}/commits/${encodeURIComponent(branch)}`;
  const {sha} = await get(headPath,signal);
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) return null;
  const readme = await get(`${fullName}/readme?ref=${sha}`,signal,true);
  if (typeof readme !== 'string' || !readme.trim()) return null;
  const result = await analyzeReadmeAsync(readme, {owner:owner.login,name:meta.name,language:meta.language,
    forks:meta.forks_count,size:meta.size,homepage:meta.homepage,description:meta.description,stars:meta.stargazers_count},
  {enableMultilingual:true,enableMetadataScoring:true});
  if (result.verdict !== 'clean' || !result.traits || result.traits.archiveFilehostUrl || result.traits.pagesLandingCandidate) return null;
  const releases = await get(`${fullName}/releases?per_page=10`,signal);
  if (!Array.isArray(releases) || releases.some(r=>!Array.isArray(r.assets) || r.assets.some(a=>
    typeof a.name !== 'string' || (meta.size <= 100 && hasArchiveExtension(a.name))))) return null;
  if ((await get(headPath,signal)).sha !== sha || await denied(id)) return null;
  return {id,fullName:meta.full_name,ownerId,commit:sha,license:license.spdx_id,ruleVersion:RULE_VERSION};
}
