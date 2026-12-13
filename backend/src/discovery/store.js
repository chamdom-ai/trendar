import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const root = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));

function databasePath(directory) {
  if (!isAbsolute(directory)) throw new Error('absolute directory required');
  const dir = realpathSync(directory);
  const rel = relative(root, dir);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) throw new Error('use a private directory outside the app');
  const info = statSync(dir);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error('private directory required');
  const file = join(dir, 'discovery.sqlite');
  for (const suffix of ['', '-journal', '-shm', '-wal']) {
    const entry = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error('unsafe database path');
  }
  return file;
}

export function openStore(directory, { readOnly = false } = {}) {
  const db = new DatabaseSync(databasePath(directory), { readOnly });
  if (!readOnly) db.exec('CREATE TABLE IF NOT EXISTS runs (at INTEGER PRIMARY KEY, payload TEXT NOT NULL)');
  function latest() {
    const row = db.prepare('SELECT payload FROM runs ORDER BY at DESC LIMIT 1').get();
    return row ? JSON.parse(row.payload) : null;
  }
  function latestComplete() {
    const row = db.prepare("SELECT payload FROM runs WHERE json_extract(payload, '$.complete') = 1 ORDER BY at DESC LIMIT 1").get();
    return row ? JSON.parse(row.payload) : null;
  }
  function firstAt() {
    return db.prepare('SELECT MIN(at) AS first FROM runs').get().first;
  }
  function save(run) {
    if (!Number.isSafeInteger(run.at)) throw new Error('invalid observation time');
    const sql = `INSERT INTO runs (at, payload) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM runs WHERE at >= ?)`;
    return db.prepare(sql).run(run.at, JSON.stringify(run), run.at).changes === 1;
  }
  function history(at) {
    const points = new Map();
    const stmt = db.prepare('SELECT payload FROM runs WHERE at > ? AND at < ? ORDER BY at');
    for (const row of stmt.iterate(at - 8 * DAY, at)) {
      const run = JSON.parse(row.payload);
      if (!run.complete) continue;
      for (const { id, stars, forks, issues } of run.observations) {
        if (!points.has(id)) points.set(id, []);
        points.get(id).push({ at: run.at, stars, forks, issues });
      }
    }
    return points;
  }
  function report(labels = {}) {
    return summarize(db.prepare('SELECT payload FROM runs ORDER BY at').iterate(), labels);
  }
  return { latest, latestComplete, firstAt, save, history, report, close: () => db.close() };
}

function cohort(first, labels) {
  let falsePositive = 0, truePositive = 0, measured = 0, total = 0;
  for (const item of first.values()) {
    if (labels[item.id] === true) falsePositive++;
    if (labels[item.id] === false) truePositive++;
    if (item.growth24 != null) {
      measured++;
      total += item.growth24;
    }
  }
  const judged = falsePositive + truePositive;
  return {
    first: [...first.values()], falsePositive, truePositive, unjudged: first.size - judged,
    falsePositiveRate: judged ? falsePositive / judged : null,
    measured, unmeasured: first.size - measured, meanGrowth24: measured ? total / measured : null,
  };
}

function summarize(rows, labels) {
  if (!labels || typeof labels !== 'object' || Array.isArray(labels) ||
    Object.entries(labels).some(([id, value]) => !/^[1-9]\d*$/.test(id) || typeof value !== 'boolean')) {
    throw new Error('expected GitHub ID to boolean labels');
  }
  const groups = { baseline: new Map(), ranked: new Map(), review: new Map() };
  const calls = { baselineSearch: 0, search: 0, lookup: 0, commits: 0 };
  const issues = [];
  let start = null, latest = null, complete = 0, incomplete = 0, missing = 0;
  for (const row of rows) {
    const run = JSON.parse(row.payload);
    const { at, analysis, baseline, observations } = run;
    start ??= at;
    if (latest) missing += Math.max(0, Math.round((at - latest.at) / (6 * HOUR)) - 1);
    latest = { at, analysis, baseline, complete: run.complete };
    for (const key of Object.keys(calls)) calls[key] += run.calls[key];
    if (run.issues.length) issues.push({ at, codes: run.issues });
    if (!run.complete) { incomplete++; continue; }
    complete++;
    // Legacy rankings can retain a previous snapshot. Measure only from the current run.
    const current = new Map(observations.map(item => [item.id, item.stars]));
    for (const [key, first] of Object.entries(groups)) {
      for (const { id, name } of key === 'baseline' ? baseline : analysis[key]) {
        if (!first.has(id)) first.set(id, { id, name, stars: current.get(id) ?? null, at, growth24: null });
      }
      for (const { id, stars } of observations) {
        const item = first.get(id);
        if (!item || !item.stars) continue;
        const target = item.at + DAY;
        if (Math.abs(at - target) > 2 * HOUR ||
            (item.followAt != null && Math.abs(at - target) >= Math.abs(item.followAt - target))) continue;
        item.followAt = at;
        item.growth24 = (stars - item.stars) / item.stars;
      }
    }
  }
  const leadHours = [];
  for (const key of ['ranked', 'review']) {
    for (const { id, at } of groups[key].values()) {
      const old = groups.baseline.get(id);
      if (old) leadHours.push({ group: key, id, hours: (old.at - at) / HOUR });
    }
  }
  const duration = latest ? latest.at - start : 0;
  const baseline = cohort(groups.baseline, labels);
  const ranked = cohort(groups.ranked, labels);
  const review = cohort(groups.review, labels);
  const sufficient = [baseline, ranked].every(group => group.measured && group.falsePositiveRate != null);
  const ready = duration >= 7 * DAY && duration <= 14 * DAY && sufficient && !missing && !incomplete && !issues.length;
  return { start, latest, complete, incomplete, missing, calls, issues, baseline, ranked, review, leadHours,
    decision: ready ? 'manual_review' : 'hold' };
}
