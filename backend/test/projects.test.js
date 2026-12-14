import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import express from 'express';
import {projectsRouter} from '../src/routes/projects.routes.js';
import {inspectProject,projectInput,projectReader} from '../src/services/project-source.js';
import {RankedReelStore} from '../src/services/ranked-reel-store.js';

const commit='a'.repeat(40), fullName='alice/ledger', intro='가계부 내역을 표로 정리하는 도구예요.';
const body={url:`https://github.com/${fullName}`,intro};
const meta={id:55,owner:{id:17,type:'User',login:'alice'},name:'ledger',full_name:fullName,license:{spdx_id:'MIT'},
  private:false,archived:false,fork:false,disabled:false,size:80,language:'Rust',default_branch:'main',forks_count:3,stargazers_count:15};
const source={id:55,ownerId:17,commit,fullName,license:'MIT',ruleVersion:6};

test('공개 개인 소유·SPDX·고정 README·릴리스와 기존 차단을 모두 검사한다',async()=>{
  for(const url of ['http://github.com/alice/repo','https://github.com@other.test/a/b',body.url+'?ref=x',body.url+'/tree/main','https://github.com/a/..']) assert.equal(projectInput({url,intro}),null);
  for(const text of ['짧은 소개',intro+'<a>',intro+' https://x.co',intro+' site.com','x'.repeat(201)]) assert.equal(projectInput({...body,intro:text}),null);
  const inspect=(patch={},assets=[],block=false,text='# Ledger\nLocal budget tracking in Rust.')=>inspectProject(fullName,17,{
    denied:async id=>block && id===55,get:async path=>{
      if(path===fullName)return {...meta,...patch};
      if(path===`${fullName}/commits/main`)return {sha:commit};
      if(path===`${fullName}/readme?ref=${commit}`)return text;
      if(path===`${fullName}/releases?per_page=10`)return [{assets}];
      throw Error('unexpected path');
    }});
  assert.equal((await inspect()).commit,commit);
  for(const patch of [{owner:{id:17,type:'Organization'}},{owner:{id:18,type:'User'}},{private:true},{archived:true},{fork:true},{disabled:true},{license:null},{license:{spdx_id:'NOASSERTION'}}])assert.equal(await inspect(patch),null);
  assert.equal(await inspect({},[{name:'installer.exe'}]),null);
  assert.equal(await inspect({},[],true),null);
  assert.equal(await inspect({},[],false,''),null);
  assert.equal(await inspect({},[],false,'# App\nDownload [archive](https://www.dropbox.com/s/abc/setup.zip)'),null);
});

test('인증 조건부 재검증만 캐시를 쓰고 실패·한도 부족 시 공개하지 않는다',async()=>{
  const signal=new AbortController().signal;
  let count=0;
  const read=projectReader(async(url,options)=>{
    assert.equal(url,'https://api.github.com/repos/alice/ledger');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,'Bearer test-only');
    if(++count===1)return Response.json(meta,{headers:{etag:'\"first\"'}});
    assert.equal(options.headers['If-None-Match'],'\"first\"');
    if(count===2)return new Response(null,{status:304});
    if(count===3)return new Response(null,{status:404});
    return Response.json({...meta,private:true},{headers:{'x-ratelimit-remaining':'999'}});
  },'test-only');
  assert.equal((await read(fullName,signal)).id,55);
  assert.equal((await read(fullName,signal)).id,55);
  await assert.rejects(read(fullName,signal));
  assert.equal((await read(fullName,signal)).private,true);
  await assert.rejects(read(fullName,signal));
  assert.equal(count,4);
});

async function fixture(t, environment='development') {
  const previous=process.env.NODE_ENV;
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  process.env.NODE_ENV=environment;
  const dir=mkdtempSync(join(tmpdir(),'trendar-project-')), path=join(dir,'queue.sqlite');
  let store=new RankedReelStore(path), clock=0;
  const state={inspect:async()=>source,reopen(){store.close();store=new RankedReelStore(path);},advance(){clock+=3600000;}};
  const app=express();
  app.use(projectsRouter({store:()=>store,clock:()=>clock,inspect:(name,owner)=>state.inspect(name,owner),authenticate:(req,res,next)=>{
    if(!req.get('user')) return res.sendStatus(401);
    req.user={github_id:Number(req.get('user'))}; next();
  }}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const base=`http://127.0.0.1:${server.address().port}`;
  function call(path,user,data,origin=base) {
    return fetch(base+path,{headers:{...(user && {user:String(user)}),origin,'Content-Type':'application/json'},
      ...(data && {method:'POST',body:JSON.stringify(data)})});
  }
  return {state,call,items:async(path='/',user)=>{const res=await call(path,user);assert.equal(res.status,200);assert.match(res.headers.get('cache-control'),/no-store/);return (await res.json()).items;}};
}

test('비공개 배포에서 관리자만 목록·신청·심사에 접근한다',async t=>{
  const previous=process.env.ADMIN_GITHUB_ID;
  t.after(()=>{if(previous===undefined)delete process.env.ADMIN_GITHUB_ID;else process.env.ADMIN_GITHUB_ID=previous;});
  process.env.ADMIN_GITHUB_ID='93';
  const {call,items}=await fixture(t,'production');
  for (const [path,data] of [['/'],['/mine'],['/review'],['/',body],['/review/55',{decision:'approve',commit}]]) {
    assert.equal((await call(path,null,data)).status,401);
    assert.equal((await call(path,17,data)).status,403);
  }
  assert.deepEqual(await items('/',93),[]);
  assert.deepEqual(await items('/mine',93),[]);
  assert.deepEqual(await items('/review',93),[]);
});

test('프록시가 Host를 변경해도 APP_URL의 원본 출처만 허용한다',async t=>{
  const prev=process.env.APP_URL;
  t.after(()=>{if(prev===undefined)delete process.env.APP_URL;else process.env.APP_URL=prev;});
  process.env.APP_URL='http://localhost:5173/';
  const {call}=await fixture(t);
  assert.equal((await call('/',17,body)).status,403);
  assert.equal((await call('/',17,body,'http://localhost:5173')).status,201);
});
test('익명·타인·관리자 제한과 원자 중복, 남용 한도와 복구',async t=>{
  const {state,call,items}=await fixture(t);
  assert.equal((await call('/',null,body)).status,401);
  assert.equal((await call('/review',17)).status,403);
  assert.equal((await call('/review/55',17,{decision:'approve',commit})).status,403);
  assert.equal((await call('/',17,body,'https://other.test')).status,403);
  assert.equal((await call('/',17,{...body,intro:'x'.repeat(5000)})).status,413);
  assert.deepEqual((await Promise.all([call('/',17,body),call('/',17,body)])).map(r=>r.status).sort(),[201,409]);
  state.reopen();assert.equal((await items('/mine',17))[0].status,'pending');assert.deepEqual(await items('/mine',18),[]);assert.deepEqual(await items(),[]);
  for(let i=0;i<3;i++)assert.equal((await call('/',17,body)).status,409);
  assert.equal((await call('/',17,body)).status,429);
  state.advance();assert.equal((await call('/',17,body)).status,409);
});

test('관리자 근거·재검사·승인, 변경/실패 비노출, 조회 도중 철회와 승인 도중 반려',async t=>{
  const prev=process.env.ADMIN_GITHUB_ID;process.env.ADMIN_GITHUB_ID='93';
  t.after(()=>{if(prev===undefined)delete process.env.ADMIN_GITHUB_ID;else process.env.ADMIN_GITHUB_ID=prev;});
  for(const race of [false,true]) {
    const {state,call,items}=await fixture(t);
    const decide=(decision,head=commit)=>call('/review/55',93,{decision,commit:head});
    assert.equal((await call('/',17,body)).status,201);
    assert.equal((await items('/review',93))[0].commit,commit);
    assert.equal((await decide('approve','b'.repeat(40))).status,409);
    state.inspect=async()=>null;assert.equal((await decide('approve')).status,409);
    state.inspect=async()=>source;
    if(!race){
      assert.equal((await decide('approve')).status,200);state.reopen();
      assert.deepEqual(await items(),[{id:55,fullName,intro,license:'MIT'}]);
      state.inspect=async()=>({...source,commit:'b'.repeat(40)});assert.deepEqual(await items(),[]);
      state.inspect=async()=>{throw Error('upstream');};assert.equal((await call('/')).status,503);
    }
    const started=Promise.withResolvers(), finish=Promise.withResolvers();
    state.inspect=async()=>{started.resolve();return finish.promise;};
    const request=race?decide('approve'):items();await started.promise;
    assert.equal((await decide(race?'reject':'revoke')).status,200);finish.resolve(source);
    if(race)assert.equal((await request).status,409);else assert.deepEqual(await request,[]);
    assert.equal((await decide('approve')).status,409);assert.deepEqual(await items(),[]);
  }
});
