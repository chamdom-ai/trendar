import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RankedReelStore} from '../src/services/ranked-reel-store.js';
const H=3600000, row={id:7,fullName:'example/tool'}, draft={id:7,name:row.fullName,digest:'digest',head:'commit',record:'{}',report:'{}',video:Buffer.from('bytes'),poster:Buffer.from('art')};
function setup(t){const dir=mkdtempSync(join(tmpdir(),'ranked-reels-'));const file=join(dir,'test.sqlite');let db=new RankedReelStore(file);t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});return {get store(){return db;},restart(){db.close();db=new RankedReelStore(file);return db;}};}
test('이전 8위 원장의 첫 확대는 신규 하위권만 기준선으로 기록한다', t => {
  const h = setup(t), s = h.store;
  const rows = Array.from({length: 50}, (_, i) => ({id: i + 1, fullName: `example/r${i+1}`}));
  const submit = (store, i) => store.submit({...draft, id: rows[i].id, name: rows[i].fullName});
  const legacy = rows.slice(0, 7).map((r, i) => ({...r, entered: i > 0}));
  legacy.push({...rows[8], entered: true});
  s.db.prepare('INSERT INTO observation VALUES (1,?,?)').run(0, JSON.stringify(legacy));
  assert.equal(s.recordSnapshot({at: 0, rows: []}), false);
  assert.throws(() => s.recordSnapshot({at: H, rows: [...rows, row]}), {status: 400});
  s.recordSnapshot({at: H, rows});
  assert.deepEqual(s.snapshot().baselineIds, [1, ...rows.slice(9).map(r => r.id)]);
  assert.equal(submit(s, 7), true);
  assert.equal(submit(s, 8), true);
  assert.throws(() => submit(s, 49), {status: 409});
  const restarted = h.restart();
  restarted.recordSnapshot({at: 2*H, rows: rows.slice(0, 49).reverse()});
  restarted.recordSnapshot({at: 3*H, rows});
  assert.equal(submit(restarted, 49), true);
  assert.equal(submit(restarted, 8), false);
});

test('구 writer의 8행 또는 빈 성공본은 50행 기준선이 아니다', t => {
  const s = setup(t).store;
  const rows = Array.from({length: 50}, (_, i) => ({id: i+1, fullName: `example/r${i+1}`}));
  const lower = rows.slice(8).map(r => r.id);
  s.recordSnapshot({at: 0, rows});
  for (const [hour, legacy] of [[1, rows.slice(0, 8)], [3, []]]) {
    s.db.prepare('UPDATE observation SET at=?,rows=? WHERE singleton=1')
      .run(hour*H, JSON.stringify(legacy.map(r => ({...r, entered: false}))));
    s.recordSnapshot({at: (hour+1)*H, rows});
    const observed = s.snapshot();
    assert.deepEqual(observed.baselineIds.filter(id => id > 8), lower);
    assert.deepEqual(observed.rows, rows);
    assert.throws(() => s.submit({...draft, id: 50, name: rows[49].fullName}), {status: 409});
  }
});

test('빈 확대 성공본 이후 50위는 신규이며 기존 편의 이탈 기산을 취소한다', t => {
  const s = setup(t).store;
  s.db.prepare('INSERT INTO observation VALUES (1,?,?)').run(0, '[]');
  s.recordSnapshot({at: H, rows: []});
  const filler = Array.from({length: 49}, (_, i) => ({id: 100+i, fullName: `x/r${i}`}));
  const full = [...filler, row];
  const snap = (hr, rows) => s.recordSnapshot({at: hr*H, rows});
  snap(6, full);
  assert.equal(s.submit(draft), true);
  s.decide(7,'digest','approve',true);
  for (let hr=12; hr<=342; hr+=6) snap(hr, filler);
  snap(348, full);
  assert.equal(s.feedRows().length, 1);
  for (let hr=354; hr<=690; hr+=6) snap(hr, filler);
  snap(696, full);
  assert.equal(s.feedRows().length, 0);
  assert.deepEqual(s.snapshot().recheck.map(r => r.id), [7]);
});
test('최초/순위 변경·잘못된 성공본·재시작·중복 제출은 새 제작으로 세지 않는다',t=>{const h=setup(t),s=h.store;const other={id:9,fullName:'editor/other'};s.recordSnapshot({at:0,rows:[row,other]});s.recordSnapshot({at:H,rows:[other,row]});assert.throws(()=>s.submit(draft),{status:409});assert.equal(s.recordSnapshot({at:0,rows:[]}),false);assert.throws(()=>s.recordSnapshot({at:2*H,rows:[row,row]}));assert.equal(s.snapshot().rows.length,2);s.recordSnapshot({at:2*H,rows:[other]});s.recordSnapshot({at:3*H,rows:[row,other]});assert.equal(s.submit(draft),true);assert.equal(h.restart().submit(draft),false);assert.deepEqual(h.store.snapshot().known,[7]);assert.equal(h.store.feedRows().length,0);});
test('연속 이탈·관측 공백·재진입은 원 승인본에만 적용',t=>{const s=setup(t).store, snap=(h,rows)=>s.recordSnapshot({at:h*H,rows});snap(0,[]);snap(6,[row]);s.submit(draft);s.decide(7,'digest','approve',true);snap(12,[]);snap(24,[]);for(let h=30;h<=354;h+=6)snap(h,[]);snap(359+59/60,[]);assert.equal(s.feedRows().length,1);snap(360,[]);assert.equal(s.feedRows().length,0);snap(366,[row]);assert.equal(s.snapshot().recheck[0].digest,'digest');const req={id:7,commit:'commit',digest:'digest',eligible:true};assert.equal(s.restore(req,false),false);assert.equal(s.restore({...req,digest:'changed'},true),false);assert.equal(s.restore(req,true),true);snap(372,[]);snap(378,[row]);assert.equal(s.feedRows().length,1);s.decide(7,'digest','reject',false);assert.equal(s.feedRows().length,0);assert.equal(s.restore(req,true),false);});
