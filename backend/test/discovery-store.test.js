import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/discovery/store.js';

const H = 3600000;
function dir(t) {
  const path = mkdtempSync(join(tmpdir(), 'trendar-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
function run(hour, complete = true, stars = 100) {
  const project = { id: 1, name: 'org/repo', stars };
  return { at: hour * H, complete, baseline: hour >= 6 ? [project] : [],
    observations: [{ ...project, forks: 3, issues: 1 }],
    analysis: { ranked: [project], review: [{ id: 2, name: 'org/other', stars: 40 }], sectors: [], movers: [] },
    calls: { baselineSearch: 3, search: 5, lookup: 2, commits: 1 }, issues: [] };
}

test('ordered atomic append survives restart, rejects duplicates, excludes unfinished and stale history', t => {
  const path = dir(t);
  const store = openStore(path);
  assert.equal(store.latest(), null);
  assert.equal(store.firstAt(), null);
  assert.equal(store.save(run(0)), true);
  assert.equal(store.save(run(6, false)), true);
  assert.equal(store.save(run(6)), false);
  assert.equal(store.save(run(1)), false);
  assert.throws(() => store.save({ ...run(8), invalid: 1n }));
  assert.deepEqual(store.latest(), run(6, false));
  store.close();
  const db = openStore(path, { readOnly: true });
  assert.equal(db.firstAt(), 0);
  assert.deepEqual(db.history(12 * H).get(1), [{ at: 0, stars: 100, forks: 3, issues: 1 }]);
  assert.equal(db.history(192 * H).size, 0);
  assert.throws(() => db.save(run(12)));
  db.close();
});

test('first entry versus baseline, nearest complete growth, unjudged and API costs remain distinct', t => {
  const db = openStore(dir(t));
  for (const sample of [run(0), run(6), run(23, true, 150), run(24, false, 999), run(30, true, 200)]) db.save(sample);
  const report = db.report({ 1: false, 2: true });
  assert.equal(report.decision, 'hold');
  assert.equal(report.missing, 2);
  assert.equal(report.incomplete, 1);
  assert.equal(report.ranked.meanGrowth24, 0.5);
  assert.equal(report.baseline.meanGrowth24, 1);
  assert.deepEqual(report.leadHours, [{ group: 'ranked', id: 1, hours: 6 }]);
  assert.equal(report.review.unmeasured, 1);
  assert.equal(report.review.falsePositiveRate, 1);
  assert.equal(report.baseline.truePositive, 1);
  assert.equal(db.report().ranked.falsePositiveRate, null);
  assert.equal(db.report().ranked.unjudged, 1);
  assert.deepEqual(report.calls, { baselineSearch: 15, search: 25, lookup: 10, commits: 5 });
  db.close();
});

test('legacy stars are never treated as a current sample when the rank lags', t => {
  const db = openStore(dir(t));
  const first = run(6, true, 150);
  first.baseline = [{ id: 1, stars: 100 }, { id: 2, stars: 99 }];
  db.save(first);
  db.save(run(30, true, 150));
  const report = db.report();
  assert.equal(report.baseline.meanGrowth24, 0);
  assert.equal(report.baseline.first[1].stars, null);
  assert.equal(report.baseline.unmeasured, 1);
  db.close();
});

test('report CLI never promotes; seven days need labels, gaps and caps block a decision', t => {
  const path = dir(t);
  const db = openStore(path);
  for (let hour = 0; hour <= 168; hour += 6) db.save(run(hour));
  assert.equal(db.report().decision, 'hold');
  const cli = fileURLToPath(new URL('../scripts/discovery-report.mjs', import.meta.url));
  const file = join(path, 'labels.json');
  const exec = () => spawnSync(process.execPath, [cli, path, file], { encoding: 'utf8' });
  writeFileSync(file, '{"1":false,"2":true}');
  const result = exec();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, 'manual_review');
  db.save({ ...run(174), issues: ['cap:search'] });
  assert.equal(db.report({ 1: true }).decision, 'hold');
  db.close();
  writeFileSync(file, '{"1":0}');
  assert.notEqual(exec().status, 0);
});

test('relative and application directories cannot hold the comparison ledger', () => {
  assert.throws(() => openStore('.'), /absolute/);
  assert.throws(() => openStore(fileURLToPath(new URL('../', import.meta.url))), /outside/);
});

test('symlink ledger is rejected', t => {
  const path = dir(t);
  symlinkSync(dir(t), join(path, 'discovery.sqlite'), 'junction');
  assert.throws(() => openStore(path), /unsafe/);
});
