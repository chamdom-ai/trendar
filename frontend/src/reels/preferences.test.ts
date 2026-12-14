import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmGuest, preferences, watchClock } from './preferences.ts';

const items = ['Python','Rust','Swift','Rust'].map((language,i)=>({repo:{id:i+1,language},card:{category:i===2?'시각화':'개발'}}));
function fixture() {
  const db = new Map<string,string>();
  const storage = () => ({getItem:(key:string)=>db.get(key) ?? null,setItem:(k:string,v:string)=>db.set(k,v),removeItem:(k:string)=>db.delete(k)});
  return (id:number|'guest'|undefined)=>preferences(id,storage);
}
test('인증 응답 불확실·장애·로그인은 비회원으로 기록하지 않는다',async()=>{
  const signal = new AbortController().signal;
  for (const status of [200,401,403,503]) {
    assert.equal(await confirmGuest(signal,async()=>new Response(null,{status})),status===401);
  }
  assert.equal(await confirmGuest(signal,async()=>{throw Error('offline');}),false);
});
test('정지, 백그라운드, 루프, 탐색, 긴 공백은 시청 시간에서 제외한다',()=>{
  const tick=watchClock();
  assert.equal(tick(true,2,1000),0);
  assert.equal(tick(true,2.5,1500),.5);
  assert.equal(tick(false,3,2000),0);
  assert.equal(tick(true,9,8000),0);
  assert.equal(tick(true,18,8250),0);
  assert.equal(tick(true,0,8500),0);
  assert.equal(tick(true,5,13500),0);
});
test('다음 방문부터 시청·저장·언어 반영, 동점과 계정 분리, 해제와 초기화',()=>{
  const profile=fixture(), session=profile(1);
  session.watch(items[2],10); session.flush();
  assert.deepEqual(session.order(items),items);
  assert.equal(profile(1).order(items)[0],items[2]);
  session.save(items[3]);assert.equal(profile(1).order(items)[0],items[3]);
  session.save(items[3]);assert.equal(profile(1).saved(4),false);
  session.language('Rust');assert.deepEqual(profile(1).order(items),[items[1],items[3],items[2],items[0]]);
  for (const id of [2,'guest',undefined] as const) assert.deepEqual(profile(id).order(items),items);
  session.reset();assert.deepEqual(profile(1).order(items),items);
});
test('손상, 저장 차단, 용량 초과 시 기본 순서를 유지한다',()=>{
  for (const value of ['{','{"entries":[null],"languages":[]}']) {
    const profile=preferences(1,()=>({getItem:()=>value,setItem:()=>{throw Error('quota');},removeItem:()=>{throw Error('blocked');}}));
    assert.equal(profile.save(items[2]),false);assert.equal(profile.saved(3),false);assert.deepEqual(profile.order(items),items);
  }
  assert.equal(preferences(1,()=>{throw Error('blocked');}).available(),false);
});
