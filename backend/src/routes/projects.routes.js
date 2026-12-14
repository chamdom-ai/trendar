import express, { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { configuredRankedReels } from '../services/ranked-reel-store.js';
import { inspectProject, projectInput } from '../services/project-source.js';

const handler = fn => (req,res,next) => Promise.resolve().then(()=>fn(req,res)).catch(next);
const publicFields = 'id,fullName,intro,license';
const transitions = {approve:['pending','approved'],reject:['pending','rejected'],revoke:['approved','revoked']};

export function projectsRouter({store=configuredRankedReels,authenticate=requireAuth,authorize=requireAdmin,inspect=inspectProject,clock=Date.now}={}) {
  const router = Router();
  const initialized = new WeakSet();
  const checks = new Map();
  function database() {
    const db = store()?.db;
    if (db && !initialized.has(db)) {
      db.exec(`CREATE TABLE IF NOT EXISTS projects (
        id INTEGER PRIMARY KEY, ownerId INTEGER NOT NULL, fullName TEXT NOT NULL COLLATE NOCASE UNIQUE,
        intro TEXT NOT NULL, license TEXT NOT NULL, head TEXT NOT NULL, ruleVersion INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','revoked')),
        submitted INTEGER NOT NULL, decided INTEGER);
        CREATE INDEX IF NOT EXISTS project_owner ON projects(ownerId,submitted);
        CREATE TABLE IF NOT EXISTS project_attempts(ownerId INTEGER PRIMARY KEY, started INTEGER NOT NULL, attempts INTEGER NOT NULL);`);
      initialized.add(db);
    }
    return db;
  }
  async function current(row) {
    if (!checks.has(row.id)) checks.set(row.id,inspect(row.fullName,row.ownerId).finally(()=>checks.delete(row.id)));
    const source = await checks.get(row.id);
    return source?.id === row.id && source.commit === row.head && source.license === row.license && source.fullName === row.fullName;
  }
  router.use((req,res,next)=>{res.set('Cache-Control','private, no-store');next();});
  if (process.env.NODE_ENV === 'development') {
    router.use('/review',authenticate,authorize);
    router.use('/mine',authenticate);
    router.post('/',authenticate);
  } else {
    router.use(authenticate,authorize);
  }
  router.use((req,res,next)=>{
    if (req.method === 'POST') {
      const origin = process.env.APP_URL ? new URL(process.env.APP_URL).origin : `${req.protocol}://${req.get('host')}`;
      if (req.get('origin') !== origin || !req.is('application/json')) return res.sendStatus(403);
    }
    res.locals.db = database();
    if (!res.locals.db) return res.sendStatus(503);
    next();
  });
  router.use(express.json({limit:'4kb',inflate:false}));
  router.get('/',handler(async(req,res)=>{
    const db = res.locals.db;
    const approved = db.prepare("SELECT * FROM projects WHERE status='approved' ORDER BY decided DESC").all();
    const allowed = new Set();
    let unavailable = false;
    const pending = approved.values();
    async function verify() {
      for (const row of pending) {
        try { if (await current(row)) allowed.add(row.id); }
        catch { unavailable = true; }
      }
    }
    await Promise.all(Array.from({length:Math.min(3,approved.length)},verify));
    const items = db.prepare(`SELECT ${publicFields} FROM projects WHERE status='approved' ORDER BY decided DESC`).all().filter(r=>allowed.has(r.id));
    if (unavailable && !items.length) return res.sendStatus(503);
    res.json({items});
  }));
  router.get('/mine',(req,res)=>res.json({items:res.locals.db.prepare(`SELECT ${publicFields},status FROM projects WHERE ownerId=? ORDER BY submitted DESC`).all(req.user.github_id)}));
  router.get('/review',(req,res)=>res.json({items:res.locals.db.prepare(`SELECT ${publicFields},ownerId,status,head AS 'commit',ruleVersion,submitted FROM projects WHERE status IN ('pending','approved') ORDER BY submitted DESC`).all()}));
  router.post('/',handler(async(req,res)=>{
    const db = res.locals.db, ownerId = Number(req.user.github_id), now = clock();
    if (!Number.isSafeInteger(ownerId) || ownerId < 1) return res.sendStatus(403);
    const attempt = db.prepare(`INSERT INTO project_attempts VALUES(?,?,1) ON CONFLICT(ownerId) DO UPDATE SET
      started=CASE WHEN started<=? THEN excluded.started ELSE started END,
      attempts=CASE WHEN started<=? THEN 1 ELSE attempts+1 END RETURNING attempts`).get(ownerId,now,now-3600000,now-3600000);
    if (attempt.attempts > 5) return res.sendStatus(429);
    const input = projectInput(req.body);
    if (!input) return res.sendStatus(400);
    const source = await inspect(input.fullName,ownerId);
    if (!source) return res.sendStatus(400);
    const saved = db.prepare(`INSERT INTO projects(id,ownerId,fullName,intro,license,head,ruleVersion,submitted)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(source.id,ownerId,source.fullName,input.intro,source.license,source.commit,source.ruleVersion,now);
    if (!saved.changes) return res.sendStatus(409);
    res.status(201).json({ok:true});
  }));
  router.post('/review/:id',handler(async(req,res)=>{
    const db = res.locals.db, id = Number(req.params.id), {decision,commit} = req.body ?? {};
    if (!Number.isSafeInteger(id) || id < 1 || typeof decision !== 'string' || !Object.hasOwn(transitions,decision) || typeof commit !== 'string') return res.sendStatus(400);
    const [from,to] = transitions[decision];
    const row = db.prepare('SELECT * FROM projects WHERE id=?').get(id);
    if (!row) return res.sendStatus(404);
    if (row.status !== from || row.head !== commit || (decision === 'approve' && !await current(row))) return res.sendStatus(409);
    const changed = db.prepare('UPDATE projects SET status=?,decided=? WHERE id=? AND status=? AND head=?').run(to,clock(),id,from,commit);
    if (!changed.changes) return res.sendStatus(409);
    res.json({ok:true});
  }));
  router.use((req,res)=>res.sendStatus(404));
  router.use((err,req,res,next)=>res.sendStatus([400,401,403,413].includes(err.status)?err.status:503));
  return router;
}
