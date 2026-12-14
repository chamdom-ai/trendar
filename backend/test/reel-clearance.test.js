import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {assessDraft,probeVideo} from '../src/services/reel-clearance.js';
import {RankedReelStore} from '../src/services/ranked-reel-store.js';
import {rankedReelRouter} from '../src/routes/ranked-reel.routes.js';
import {RULE_VERSION} from '../src/services/readme-scan.js';

const root = new URL('../../frontend/src/reels/content/rust-blender-mcp/',import.meta.url);
const read = name => readFileSync(new URL(name,root));
const record = JSON.parse(read('reel.json'));
const {id,owner,name} = record.repo, fullName = `${owner}/${name}`;
const {commit,license} = record.review, {provider,model,voice} = record.voice;
const policy = JSON.stringify([{id,commit,license,provider,model,voice}]);
record.status='held'; record.id=`ranked-${id}`; record.review.security.ruleVersion=RULE_VERSION;
const video = read('video.mp4'), poster = read('poster.webp');
const quote = 'A pinned source for the reel';
const report = {id:record.id,repo:fullName,commit,gate:'통과(approved 가정)',warnings:[],doubts:[],
  video:{seconds:record.card.duration, streams:[{codec_name:'h264',width:1080,height:2160},{codec_name:'aac'}]},
  sentences:record.cues.map((c,i)=>({n:i+1,file:'README.md',lines:[1,1],quote,caption:c[2],speak:c[2],heard:c[2],score:.95})),
  scenes:record.cues.map((_,i)=>({sentences:[i+1],visual:i%2===0}))};
const pushed_at='2026-12-10T00:00:00Z', pushed=Date.parse(pushed_at)/1000;
const get=async path=>path===fullName?{id,private:false,archived:false,disabled:false,fork:false,full_name:fullName,language:null,license:{spdx_id:license},pushed_at,default_branch:'main'}:
  path===`${fullName}/commits/main`?{sha:commit}:path===`${fullName}/contents/README.md?ref=${commit}`?quote:null;
function isolate(t){const prev=process.env.REEL_AUTO_CLEARANCES;t.after(()=>{if(prev===undefined)delete process.env.REEL_AUTO_CLEARANCES;else process.env.REEL_AUTO_CLEARANCES=prev;});process.env.REEL_AUTO_CLEARANCES=policy;}

test('사전 권리와 원본·문장·실제 MP4를 모두 확인하며 확인 불능은 검수',async t=>{
  isolate(t);
  const draft={id,head:commit,name:fullName,video,record:JSON.stringify(record),report:JSON.stringify(report)};
  const assess=(data={},deps={})=>assessDraft({...draft,...data},pushed,{get,...deps});
  assert.equal((await assess()).quality.minScore,.95);
  for(const grant of ['', 'bad',policy.replace(voice,'another'),policy.replace(commit,'0'.repeat(40)),policy.replace(license,'ISC')]){
    process.env.REEL_AUTO_CLEARANCES=grant;assert.equal(await assess(),null);
  }
  process.env.REEL_AUTO_CLEARANCES=policy;
  for(const patch of [{warnings:['check']},{doubts:['check']},{scenes:[]},{sentences:report.sentences.map(s=>({...s,score:.89}))},
    {sentences:report.sentences.map(s=>({...s,score:26/29}))},
    {sentences:report.sentences.map(s=>({...s,heard:undefined}))},
    {sentences:report.sentences.map(s=>({...s,heard:'전혀 다른 음성',score:1}))},
    {sentences:report.sentences.map(s=>({...s,quote:'missing from original'}))}]) assert.equal(await assess({report:JSON.stringify({...report,...patch})}),null);
  assert.equal(await assess({video:video.subarray(0,16)}),null);
  assert.equal(await assess({video:video.subarray(0,Math.floor(video.length*.8))}),null);
  assert.equal(await assess({},{probe:b=>probeVideo(b,'missing-trendar-ffprobe')}),null);
  assert.equal(await assess({},{get:path=>path.includes('/commits/')?{sha:'new'}:get(path)}),null);
  assert.equal(await assessDraft(draft,pushed+1,{get}),null);
});

test('신규 제출만 자동 승인, 재개방·안전·권리·철회·기존 보류는 목록과 원본에 동일 적용',async t=>{
  isolate(t);
  const dir=mkdtempSync(join(tmpdir(),'trendar-policy-')), filename=join(dir,'queue.sqlite');
  let store=new RankedReelStore(filename), safe=true, attempts=0;
  const row={id,fullName}, targets=new Map([[id,{pushed_at}]]);
  store.recordSnapshot({at:0,rows:[]});store.recordSnapshot({at:21600000,rows:[row]},targets);
  const token='a'.repeat(32), app=express();
  app.use(rankedReelRouter({store:()=>store,workerToken:()=>token,publicEnabled:()=>true,checkSafety:async ids=>new Set(safe?ids:[]),assess:(d,p)=>{attempts++;return assessDraft(d,p,{get});}}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const base=`http://127.0.0.1:${server.address().port}`;
  const raw=Buffer.from(JSON.stringify(record)), hash=b=>createHash('sha256').update(b).digest('hex');
  const body=JSON.stringify({record:raw.toString('base64'),video:video.toString('base64'),poster:poster.toString('base64'),report:{...report,files:{'reel.json':hash(raw),'video.mp4':hash(video),'poster.webp':hash(poster)}}});
  const submit=()=>fetch(base+'/worker/drafts',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body});
  async function visible(expected){
    assert.equal((await (await fetch(base+'/feed')).json()).items.length,Number(expected));
    for(const file of ['poster.webp','video.mp4'])assert.equal((await fetch(`${base}/media/${id}/${file}`,{headers:{range:'bytes=0-4'}})).status,expected?206:404);
  }
  assert.equal((await submit()).status,201);store.close();store=new RankedReelStore(filename);
  const review=store.reviews()[0];assert.equal(review.automatic,true);assert.equal(review.clearance.scope.commit,commit);await visible(true);
  safe=false;await visible(false);safe=true;delete process.env.REEL_AUTO_CLEARANCES;await visible(false);
  process.env.REEL_AUTO_CLEARANCES=policy;await visible(true);
  store.recordSnapshot({at:43200000,rows:[row]},new Map([[id,{pushed_at:'2026-12-11T00:00:00Z'}]]));await visible(false);
  store.recordSnapshot({at:64800000,rows:[row]},targets);store.decide(id,review.digest,'reject');await submit();await visible(false);assert.equal(attempts,1);
  store.close();store=new RankedReelStore(':memory:');store.recordSnapshot({at:0,rows:[]});store.recordSnapshot({at:21600000,rows:[row]},targets);
  delete process.env.REEL_AUTO_CLEARANCES;await submit();process.env.REEL_AUTO_CLEARANCES=policy;await submit();await visible(false);assert.equal(attempts,2);
});
