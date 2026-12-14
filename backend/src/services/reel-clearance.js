import { execFile } from 'node:child_process';
import { RULE_VERSION } from './readme-scan.js';

const fields = ['id', 'commit', 'license', 'provider', 'model', 'voice'];
export function cleared(scope, raw = process.env.REEL_AUTO_CLEARANCES) {
  if (!raw || !scope || !fields.every(k => k === 'id' ? Number.isSafeInteger(scope.id) : typeof scope[k] === 'string' && scope[k].trim())) return false;
  let grants;
  try { grants = JSON.parse(raw); } catch { return false; }
  return Array.isArray(grants) && grants.some(g => fields.every(k => g?.[k] === scope[k]));
}

export function probeVideo(bytes, binary = 'ffprobe') {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, ['-v','error','-protocol_whitelist','pipe','-f','mov','-i','pipe:0',
      '-count_packets','-show_entries','format=duration:stream=codec_name,width,height,duration,nb_frames,nb_read_packets','-of','json'],
    {timeout: 5000, windowsHide: true, maxBuffer: 32768}, (err, out, stderr) => {
      if (err || stderr) return reject(err || new Error('영상 분석 실패'));
      try { resolve(JSON.parse(out)); } catch (error) { reject(error); }
    });
    child.stdin.on('error', reject).end(bytes);
  });
}

const validTracks = s => s?.length === 2 && s[0].codec_name === 'h264' && s[0].width === 1080 && s[0].height === 2160 && s[1].codec_name === 'aac';
const normalize = text => text.replace(/\s+/gu,' ').trim();
// 작업자의 원점수와 별도로 받아쓰기와 자막/발화의 편집 거리를 보수적으로 검사한다.
function speechScore({heard, speak, caption}) {
  if (![heard,speak,caption].every(s => typeof s === 'string' && s.length <= 256)) return 0;
  const plain = text => text.toLowerCase().replace(/[\s.,?!·/]/gu,'');
  const actual = plain(heard);
  if (!actual) return 0;
  function similarity(target) {
    if (target === actual) return 1;
    const distance = Array.from({length:target.length+1}, (_,i)=>i);
    for (let i=1; i<=actual.length; i++) {
      let diagonal = distance[0];
      distance[0] = i;
      for (let j=1; j<=target.length; j++) {
        const old = distance[j];
        distance[j] = Math.min(old+1, distance[j-1]+1, diagonal+Number(actual[i-1]!==target[j-1]));
        diagonal = old;
      }
    }
    return 1-distance[target.length]/Math.max(target.length,actual.length);
  }
  return Math.max(similarity(plain(speak)),similarity(plain(caption)));
}

function quality(record, report) {
  const {sentences, scenes, video} = report;
  if (report.warnings.length || report.doubts.length || report.gate !== '통과(approved 가정)' ||
      !validTracks(video?.streams) || !Number.isFinite(video.seconds) || video.seconds < 20 || video.seconds > 30 ||
      video.seconds !== record.card?.duration || sentences.length < 5 || sentences.length > 7 ||
      !Array.isArray(scenes) || scenes.length < 4 || scenes.length > 6) return null;
  let next = 1, staticRun = 0;
  for (const scene of scenes) {
    if (!Array.isArray(scene?.sentences) || scene.sentences.length < 1 || scene.sentences.length > 2 ||
        typeof scene.visual !== 'boolean' || scene.sentences.some(n => n !== next++)) return null;
    staticRun = scene.visual ? 0 : staticRun + 1;
    if (staticRun >= 3) return null;
  }
  if (next !== sentences.length + 1) return null;
  const captions = new Set();
  let end = 0, reported = 0, minScore = 1;
  for (const [i, s] of sentences.entries()) {
    const cue = record.cues[i];
    if (!Array.isArray(cue) || cue[0] !== end || !Number.isFinite(cue[1]) || cue[1] <= end ||
        s.n !== i+1 || typeof s.speak !== 'string' || !s.speak.trim() || !Number.isFinite(s.score) || s.score < .9 || s.score > 1 ||
        normalize(s.quote).length < 12 || s.lines[1]-s.lines[0] > 100 || !/^[\w.\-/]+$/u.test(s.file) ||
        s.file.split('/').some(part => !part || part === '.' || part === '..')) return null;
    minScore = Math.min(minScore, s.score, speechScore(s));
    if (minScore < .9) return null;
    end = cue[1];
    captions.add(normalize(s.caption));
    if (/대요|래요|적혀|쓰여/u.test(s.caption)) reported++;
  }
  if (captions.size !== sentences.length || reported >= 3 || end !== video.seconds) return null;
  return {minScore, scenes: scenes.length, reported, seconds: end};
}

async function github(path, signal, raw = false) {
  const res = await fetch(`https://api.github.com/repos/${path}`, {redirect:'error', signal,
    headers:{Accept:raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json'}});
  if (!res.ok) throw new Error('원본 조회 실패');
  if (!raw) return res.json();
  const chunks = [];
  let length = 0;
  for await (const chunk of res.body) {
    length += chunk.length;
    if (length > 524288) throw new Error('원본 크기 초과');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function assessDraft(draft, pushed, {get = github, probe = probeVideo} = {}) {
  const record = JSON.parse(draft.record), report = JSON.parse(draft.report);
  const {provider, model, voice} = record.voice ?? {};
  const scope = {id:draft.id, commit:draft.head, license:record.review.license, provider, model, voice};
  if (!cleared(scope) || !Number.isSafeInteger(pushed) || record.review.security.ruleVersion !== RULE_VERSION) return null;
  try {
    const facts = quality(record, report);
    if (!facts) return null;
    const measured = await probe(draft.video);
    const close = n => Math.abs(Number(n) - facts.seconds) <= .1;
    if (!validTracks(measured.streams) || !close(measured.format.duration) || !measured.streams.every(s =>
      close(s.duration) && Number(s.nb_read_packets) > 0 && s.nb_read_packets === s.nb_frames)) return null;
    const signal = AbortSignal.timeout(10000);
    const meta = await get(draft.name, signal);
    if (meta.id !== draft.id || meta.private !== false || meta.archived !== false || meta.fork !== false || meta.disabled !== false ||
        meta.full_name !== draft.name || meta.license?.spdx_id !== scope.license || Date.parse(meta.pushed_at) !== pushed * 1000 ||
        !meta.default_branch || meta.language !== (record.repo.language ?? null)) return null;
    const files = new Map();
    for (const {file, lines:[first,last], quote} of report.sentences) {
      if (!files.has(file)) {
        const text = await get(`${draft.name}/contents/${file}?ref=${draft.head}`,signal,true);
        files.set(file, text.split('\n'));
      }
      const lines = files.get(file);
      if (lines.length < last || !normalize(lines.slice(first-1,last).join(' ')).includes(normalize(quote))) return null;
    }
    const head = await get(`${draft.name}/commits/${encodeURIComponent(meta.default_branch)}`,signal);
    if (head.sha !== draft.head) return null;
    return {scope, pushed, ruleVersion:RULE_VERSION, quality:facts, checkedAt:new Date().toISOString()};
  } catch { return null; } // 확인 불능은 항상 기존 수동 검수로 보낸다.
}
