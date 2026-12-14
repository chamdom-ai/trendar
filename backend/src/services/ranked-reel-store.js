import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleared } from './reel-clearance.js';

export const REEL_RANK_LIMIT = 50;
const LEGACY_RANK_LIMIT = 8;
const HOURS = 3600000;
const SCHEDULE = 6 * HOURS;
const HIDE_AFTER = 336 * HOURS;
const names = /^[\w.-]+\/[\w.-]+$/;
const fault = (status, message) => Object.assign(new Error(message), { status });

export class RankedReelStore {
  constructor(filename) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS observation (singleton INTEGER PRIMARY KEY CHECK(singleton=1), at INTEGER NOT NULL, rows TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observed_push (id INTEGER PRIMARY KEY, pushed INTEGER);
      CREATE TABLE IF NOT EXISTS draft (id INTEGER PRIMARY KEY, digest TEXT NOT NULL, head TEXT NOT NULL, record TEXT NOT NULL, report TEXT NOT NULL,
        video BLOB NOT NULL, poster BLOB NOT NULL, decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','approved','rejected')),
        hidden INTEGER NOT NULL DEFAULT 0, absent INTEGER, rights INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS reel_clearance (id INTEGER PRIMARY KEY REFERENCES draft(id), digest TEXT NOT NULL, evidence TEXT NOT NULL);`);
  }
  close() { this.db.close(); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  latest() { return this.db.prepare('SELECT at, rows FROM observation WHERE singleton=1').get(); }
  recordSnapshot({ at, rows }, targets = new Map()) {
    const time = new Date(at).getTime();
    if (!Number.isFinite(time) || !Array.isArray(rows) || rows.length > REEL_RANK_LIMIT || rows.some(r => !Number.isSafeInteger(r?.id) || r.id < 1 || !names.test(r.fullName)) || new Set(rows.map(r => r.id)).size !== rows.length) throw fault(400, '순위 성공본이 올바르지 않습니다.');
    return this.transaction(() => {
      const prev = this.latest();
      if (prev && prev.at >= time) return false;
      const previousRows = prev ? JSON.parse(prev.rows) : [];
      const before = new Map(previousRows.map(r => [r.id, r]));
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      // Legacy writers replace the observation without a width marker, even after an upgrade.
      const expanding = previousRows.length
        ? version !== 1 || previousRows[0].windowSize !== REEL_RANK_LIMIT
        : version !== 2;
      const current = rows.map(({ id, fullName }, index) => ({
        id, fullName,
        entered: before.get(id)?.entered ?? (Boolean(prev) && (!expanding || index < LEGACY_RANK_LIMIT)),
      }));
      if (current.length) current[0].windowSize = REEL_RANK_LIMIT;
      const nextVersion = current.length ? 1 : 2;
      if (version !== nextVersion) this.db.exec(`PRAGMA user_version = ${nextVersion}`);
      const ids = JSON.stringify(rows.map(r => r.id));
      const update=this.db.prepare('INSERT OR REPLACE INTO observed_push(id,pushed) VALUES(?,?)');
      const watched=new Set([...rows.map(r=>r.id), ...this.db.prepare('SELECT id FROM draft').all().map(r=>r.id)]);
      for(const id of watched) {
        const target=targets.get(id);
        if(target) { const ms=Date.parse(target.pushed_at); update.run(id,Number.isFinite(ms)?Math.floor(ms/1000):null); }
      }
      if (prev && Math.floor(time / SCHEDULE) - Math.floor(prev.at / SCHEDULE) > 1) this.db.exec('UPDATE draft SET absent=NULL WHERE hidden=0 AND absent IS NOT NULL');
      this.db.prepare('UPDATE draft SET absent=NULL WHERE id IN (SELECT value FROM json_each(?)) AND absent IS NOT NULL').run(ids);
      this.db.prepare('UPDATE draft SET absent=? WHERE absent IS NULL AND id NOT IN (SELECT value FROM json_each(?))').run(time, ids);
      this.db.prepare('UPDATE draft SET hidden=1 WHERE hidden=0 AND absent<=?').run(time-HIDE_AFTER);
      this.db.prepare('INSERT INTO observation VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET at=excluded.at,rows=excluded.rows').run(time, JSON.stringify(current));
      return true;
    });
  }
  observedPush(id) {return this.db.prepare('SELECT pushed FROM observed_push WHERE id=?').get(id)?.pushed;}
  snapshot() {
    const prev = this.latest();
    if (!prev) return null;
    const current = JSON.parse(prev.rows);
    const rows = current.map(({id, fullName}) => ({id, fullName}));
    const baselineIds = current.filter(r => !r.entered).map(r => r.id);
    return { at: new Date(prev.at).toISOString(), rows, baselineIds, known: this.db.prepare('SELECT id FROM draft').all().map(r => r.id), recheck: this.db.prepare("SELECT id,head AS 'commit',digest FROM draft WHERE decision='approved' AND rights=1 AND hidden=1 AND absent IS NULL").all() };
  }
  hasDraft(id) { return Boolean(this.db.prepare('SELECT 1 FROM draft WHERE id=?').get(id)); }
  submit({ id, name, digest, head, record, report, video, poster }, evidence = null) {
    return this.transaction(() => {
      const old = this.db.prepare('SELECT digest FROM draft WHERE id=?').get(id);
      if (old?.digest === digest) return false;
      if (old) throw fault(409, '기존 검수본과 다릅니다.');
      if (!JSON.parse(this.latest()?.rows ?? '[]').some(r => r.entered && r.id === id && r.fullName.toLowerCase() === name.toLowerCase())) throw fault(409, '현재 신규 진입 후보가 아닙니다.');
      this.db.prepare('INSERT INTO draft(id,digest,head,record,report,video,poster) VALUES(?,?,?,?,?,?,?)').run(id,digest,head,record,report,video,poster);
      if (evidence && evidence.pushed === this.observedPush(id) && cleared(evidence.scope)) {
        this.db.prepare('INSERT INTO reel_clearance VALUES(?,?,?)').run(id,digest,JSON.stringify(evidence));
      }
      return true;
    });
  }
  publicationRows(columns, where) {
    return this.db.prepare(`SELECT d.id,d.decision,d.rights,c.evidence,p.pushed ${columns}
      FROM draft d LEFT JOIN reel_clearance c ON c.id=d.id AND c.digest=d.digest
      LEFT JOIN observed_push p ON p.id=d.id WHERE d.decision!='rejected' ${where} ORDER BY d.id DESC`);
  }
  automatic(row) {
    if (!row?.evidence || row.decision !== 'pending') return false;
    const evidence = JSON.parse(row.evidence);
    return evidence.pushed === row.pushed && cleared(evidence.scope);
  }
  reviews() {
    return this.publicationRows(',d.digest,d.record,d.report','').all().map(r => ({
      id:r.id, digest:r.digest, record:JSON.parse(r.record), report:JSON.parse(r.report),
      decision:this.automatic(r) ? 'approved' : r.decision,
      ...(r.evidence && {clearance:JSON.parse(r.evidence), automatic:this.automatic(r)}),
    }));
  }
  decide(id, digest, decision, rightsConfirmed) {
    if (!['approve','reject'].includes(decision) || decision === 'approve' && rightsConfirmed !== true) throw fault(400,'결정 및 이용 권리를 확인하세요.');
    return this.transaction(() => {
      const current = this.db.prepare('SELECT digest,decision FROM draft WHERE id=?').get(id);
      if (!current) throw fault(404,'초안이 없습니다.');
      if (current.digest !== digest || current.decision === 'rejected' && decision !== 'reject') throw fault(409,'검수 대상이 변경되었습니다.');
      this.db.prepare('UPDATE draft SET decision=?,rights=? WHERE id=?').run(decision==='approve'?'approved':'rejected',Number(decision==='approve'),id);
    });
  }
  restore({id,commit,digest,eligible}, safe) {
    if (eligible !== true || safe !== true) return false;
    return Boolean(this.db.prepare("UPDATE draft SET hidden=0 WHERE id=? AND head=? AND digest=? AND absent IS NULL AND decision='approved' AND rights=1 AND hidden=1").run(id,commit,digest).changes);
  }
  publishedIds() {
    return this.db.prepare(`SELECT id FROM draft WHERE hidden=0 AND
      ((decision='approved' AND rights=1) OR (decision='pending' AND id IN (SELECT id FROM reel_clearance)))`).all().map(r=>r.id);
  }
  feedRows() {
    return this.publicationRows(',d.record',"AND d.hidden=0 AND (d.decision='approved' OR c.id IS NOT NULL)").all()
      .filter(r => (r.decision==='approved' && r.rights===1) || this.automatic(r))
      .map(r => ({id:r.id,record:{...JSON.parse(r.record),status:'approved'}}));
  }
  media(id, name, review, range) {
    const col = {'video.mp4':'video','poster.webp':'poster'}[name];
    if (!['video','poster'].includes(col)) return null;
    const row = review
      ? this.db.prepare(`SELECT length(${col}) AS n FROM draft WHERE id=?`).get(id)
      : this.publicationRows(`,length(d.${col}) AS n`,'AND d.id=? AND d.hidden=0').get(id);
    if (!row || (!review && !(row.decision==='approved' && row.rights===1) && !this.automatic(row))) return null;
    const total = row.n;
    let start=0,end=total-1;
    if (range) {
      const m=/^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m || (!m[1] && !m[2])) return {total,invalid:true};
      if (m[1]) { start=Number(m[1]); if (m[2]) end=Math.min(end,Number(m[2])); }
      else start=Math.max(0,total-Number(m[2]));
      if (!Number.isSafeInteger(start) || start>end || start>=total) return {total,invalid:true};
    }
    const bytes=this.db.prepare(`SELECT substr(${col},?,?) AS bytes FROM draft WHERE id=?`).get(start+1,end-start+1,id)?.bytes;
    return bytes ? {total,start,end,bytes:Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)} : null;
  }
}

let configured;
export function configuredRankedReels() {
  const root = process.env.REEL_QUEUE_DIR;
  if (!root) return null;
  if (!configured) {
    const project=realpathSync(fileURLToPath(new URL('../../../',import.meta.url)));
    const inside=p=>{const rel=relative(project,p);return rel==='' || (!rel.startsWith('..'+sep) && rel!=='..' && !isAbsolute(rel));};
    if(!isAbsolute(root)||inside(resolve(root))) throw fault(500,'릴스 저장소는 앱 밖의 비공개 절대 경로여야 합니다.');
    mkdirSync(root,{recursive:true,mode:0o700});
    const dir=realpathSync(root);
    if(inside(dir)) throw fault(500,'릴스 저장소로 공개 경로를 사용할 수 없습니다.');
    configured=new RankedReelStore(join(dir,'ranked.sqlite'));
  }
  return configured;
}
