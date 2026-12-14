import express, {Router} from 'express';
import {createHash,timingSafeEqual} from 'node:crypto';
import {pool} from '../config/db.js';
import {requireAuth} from '../middleware/requireAuth.js';
import {requireAdmin} from '../middleware/requireAdmin.js';
import { RULE_VERSION } from '../services/readme-scan.js';
import {configuredRankedReels} from '../services/ranked-reel-store.js';
import {assessDraft} from '../services/reel-clearance.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bad = () => Object.assign(new Error('초안 형식이나 근거가 일치하지 않습니다.'), {status:400});
const handler = fn => (req,res,next) => Promise.resolve().then(()=>fn(req,res)).catch(next);
const idOf = x => /^\d+$/.test(x) && Number.isSafeInteger(Number(x)) && Number(x)>0 ? Number(x) : 0;
const isText = s => typeof s==='string' && s.trim().length>0;
const stringList = x => Array.isArray(x) && x.every(v=>typeof v==='string');
function unpack(body) {
  const report=body?.report;
  if (!body || typeof report !== 'object' || !report || !report.files) throw bad();
  const blobs={};
  for(const [key,file] of [['record','reel.json'],['video','video.mp4'],['poster','poster.webp']]) {
    if(typeof body[key]!=='string' || !body[key].length || (key==='record' && body[key].length>512*1024)) throw bad();
    const bytes=Buffer.from(body[key],'base64');
    if(sha(bytes)!==report?.files?.[file]) throw bad();
    blobs[key]=bytes;
  }
  let r;
  try {r=JSON.parse(blobs.record.toString('utf8'));} catch {throw bad();}
  const id=r?.repo?.id, name=`${r?.repo?.owner}/${r?.repo?.name}`, head=r?.review?.commit;
  if(!Number.isSafeInteger(id)||id<1||r.id!==`ranked-${id}`||r.status!=='held'||report.id!==r.id||report.repo!==name||report.commit!==head||!/^\w[\w.-]*\/[\w.-]+$/.test(name)||!/^[a-f0-9]{40}$/.test(head)||r.review.security?.verdict!=='clean'||r.review.security?.releaseLure!==false||!(r.review.security?.ruleVersion>=6)||!isText(r.review.license)) throw bad();
  if(blobs.video.toString('ascii',4,8)!=='ftyp'||blobs.poster.toString('ascii',0,4)!=='RIFF'||blobs.poster.toString('ascii',8,12)!=='WEBP') throw bad();
  if(!Array.isArray(report.sentences)||!report.sentences.length||report.sentences.length!==r.cues?.length||!stringList(report.warnings)||!stringList(report.doubts)||!report.sentences.every((s,i)=>s && isText(s.file)&&isText(s.quote)&&isText(s.caption)&&s.caption===r.cues[i]?.[2]&&Array.isArray(s.lines)&&s.lines.length===2&&s.lines.every(Number.isSafeInteger)&&s.lines[0]>0&&s.lines[1]>=s.lines[0])) throw bad();
  const text=JSON.stringify(report),digest=sha(text);
  return {id,name,head,digest,record:blobs.record.toString('utf8'),report:text,video:blobs.video,poster:blobs.poster};
}
async function safeIds(ids) {
  if(!ids.length) return new Set();
  const [rows]=await pool.query(`SELECT github_id, UNIX_TIMESTAMP(repo_pushed_at) AS pushed FROM repo_security_verdicts WHERE github_id IN (?) AND verdict='clean' AND cluster_hidden=0 AND release_lure=0 AND repo_pushed_at IS NOT NULL AND rule_version=?`,[ids,RULE_VERSION]);
  const store=configuredRankedReels();
  return new Set(rows.filter(r=>store?.observedPush(Number(r.github_id))===Number(r.pushed)).map(r=>Number(r.github_id)));
}
async function currentSourceMatches({id, fullName}, commit) {
  const repo=`https://api.github.com/repos/${fullName.split('/').map(encodeURIComponent).join('/')}`;
  const get=async url=>{
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(5000),headers:{Accept:'application/vnd.github+json'}});
    return response.ok ? response.json() : null;
  };
  try {
    const meta=await get(repo);
    if(meta?.id!==id || meta.private!==false || meta.archived!==false || meta.fork!==false || meta.full_name.toLowerCase()!==fullName.toLowerCase()) return false;
    return (await get(`${repo}/commits/${encodeURIComponent(meta.default_branch)}`))?.sha===commit;
  } catch { return false; }
}
const base='/api/reel-queue';
export function rankedReelRouter({store=configuredRankedReels,workerToken=()=>process.env.REEL_WORKER_TOKEN,publicEnabled=()=>process.env.REEL_QUEUE_PUBLIC==='true',authenticate=requireAuth,authorize=requireAdmin,checkSafety=safeIds,verifySource=currentSourceMatches,assess=assessDraft}={}) {
  const router=Router();
  router.use((req,res,next)=>{res.set('Cache-Control','private, no-store'); next();});
  router.use('/worker',(req,res,next)=>{
    const token=workerToken(), supplied=req.get('authorization')??'';
    if(!token||token.length<32||!timingSafeEqual(Buffer.from(sha('Bearer '+token)),Buffer.from(sha(supplied)))||!store()) return res.sendStatus(401);
    next();
  });
  router.use('/review',authenticate,authorize,(req,res,next)=>{
    if(!store()) return res.sendStatus(404);
    const origin=process.env.REEL_REVIEW_ORIGIN || `${req.protocol}://${req.get('host')}`;
    if(req.method==='POST' && (req.get('origin')!==origin || !req.is('application/json'))) return res.sendStatus(403);
    next();
  });
  router.get('/worker/snapshot',handler((req,res)=>{const latest=store().snapshot();return latest?res.json(latest):res.sendStatus(204);}));
  router.post('/worker/drafts',express.json({limit:'16mb',inflate:false}),handler(async(req,res)=>{
    const draft=unpack(req.body);
    if(!(await checkSafety([draft.id])).has(draft.id)) return res.sendStatus(409);
    const queue=store();
    const evidence=queue.hasDraft(draft.id) ? null : await assess(draft,queue.observedPush(draft.id));
    if(evidence && !(await checkSafety([draft.id])).has(draft.id)) return res.sendStatus(409);
    res.status(queue.submit(draft,evidence)?201:200).json({digest:draft.digest});
  }));
  router.post('/worker/recheck',express.json({limit:'2kb'}),handler(async(req,res)=>{
    const r=req.body;
    if(!Number.isSafeInteger(r?.id)||typeof r.digest!=='string'||typeof r.commit!=='string') throw bad();
    const latest=store().snapshot(), row=latest?.rows.find(p=>p.id===r.id);
    const intended=row && r.eligible===true && latest.recheck.some(p=>p.id===r.id && p.commit===r.commit && p.digest===r.digest);
    const safe=Boolean(intended && (await checkSafety([r.id])).has(r.id) && await verifySource(row,r.commit));
    res.json({restored:store().restore(r,safe)});
  }));
  router.get('/review',handler((req,res)=>res.json({items:store().reviews()})));
  router.post('/review/:id/decision',express.json({limit:'2kb'}),handler(async(req,res)=>{
    const id=idOf(req.params.id),{digest,decision,rightsConfirmed}=req.body;
    if(typeof digest!=='string') throw bad();
    if(decision==='approve' && !(await checkSafety([id])).has(id)) return res.sendStatus(409);
    store().decide(id,digest,decision,rightsConfirmed);res.json({ok:true});
  }));
  router.get('/feed',handler(async(req,res)=>{
    const queue=publicEnabled() ? store() : null;
    if(!queue) return res.json({items:[]});
    const allowed=await checkSafety(queue.publishedIds());
    res.json({items:queue.feedRows().filter(r=>allowed.has(r.id)).map(({id,record})=>({folder:record.id,record,video:`${base}/media/${id}/video.mp4`,poster:`${base}/media/${id}/poster.webp`}))});
  }));
  function serve(review) {return handler(async(req,res)=>{
    const id=idOf(req.params.id), {file}=req.params;
    if(!review && (!publicEnabled() || !store() || !(await checkSafety([id])).has(id))) return res.sendStatus(404);
    const part=store().media(id,file,review,req.get('range'));
    if(!part)return res.sendStatus(404);
    res.set('Accept-Ranges','bytes');
    if(part.invalid)return res.status(416).set('Content-Range',`bytes */${part.total}`).end();
    if(req.get('range')) res.status(206).set('Content-Range',`bytes ${part.start}-${part.end}/${part.total}`);
    res.type(file==='video.mp4'?'video/mp4':'image/webp').send(part.bytes);
  });}
  router.get('/review/:id/:file',serve(true));
  router.get('/media/:id/:file',serve(false));
  router.use((req,res)=>res.sendStatus(404));
  router.use((err,req,res,next)=>res.sendStatus([400,401,403,404,409,413,415].includes(err.status)?err.status:500));
  return router;
}
