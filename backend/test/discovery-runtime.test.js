import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runShadow } from '../src/discovery/runtime.js';
import { openStore } from '../src/discovery/store.js';
import { RULE_VERSION } from '../src/services/readme-scan.js';

const start = Date.UTC(2026, 11, 12);
const HOUR = 3600000;
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'trendar-cycle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const raw = { id: 707, full_name: 'team/library', name: 'library', owner: { login: 'team' },
    private: false, stars: 422, stargazers_count: 422, forks_count: 40, open_issues_count: 5,
    description: 'Python library for finding projects', topics: ['python'], language: 'Python', size: 400,
    created_at: new Date(start - 20 * HOUR).toISOString(), pushed_at: new Date(start - HOUR).toISOString() };
  const calls = [];
  const options = { directory, verdicts: async () => new Map([[707, { verdict: 'clean', cluster_hidden: 0,
    release_lure: 0, rule_version: RULE_VERSION, repo_pushed_at: raw.pushed_at }]]) };
  const input = { at: start, baseline: [], baselineSearch: 2, issues: [],
    feeds: [{ key: 'all:all', query: 'is:public', data: { items: [], total_count: 0 } },
      { key: 'language:python', query: 'is:public language:Python', data: { items: [raw], total_count: 1 } }],
    pacer: { async pace() { calls.push('pace'); } },
    octokit: { rest: { search: { async repos() { calls.push('search'); return { data: { items: [], total_count: 0 } }; } },
      repos: { async listCommits() { calls.push('commits'); return { data: [{ author: { login: 'dev' } }, { author: { login: 'other' } }] }; } } } },
  };
  function latest() {
    const db = openStore(directory, { readOnly: true });
    try { return db.latest(); } finally { db.close(); }
  }
  return { input, options, calls, latest, raw };
}

test('field-only discovery ranks in shadow; duplicate and expired observations incur no extra calls', async t => {
  const { input, options, calls, latest, raw } = fixture(t);
  await runShadow(input, options);
  const first = latest();
  assert.deepEqual(first.baseline, []);
  assert.equal(first.analysis.ranked[0].id, raw.id);
  assert.equal(first.observations.length, 1);
  assert.equal(first.calls.search, 5);
  assert.equal(calls.filter(x => x === 'pace').length, 6);
  const count = calls.length;
  await runShadow(input, options);
  await runShadow({ ...input, at: start + 337 * HOUR }, options);
  assert.equal(calls.length, count);
  assert.equal(latest().at, start);
  raw.stargazers_count += 150;
  await runShadow({ ...input, at: start + 24 * HOUR }, options);
  assert.equal(latest().analysis.ranked[0].rate24, 150);
});

test('rate limit stops extra calls; missing verdicts go to review without changing baseline', async t => {
  const { input, options, calls, latest } = fixture(t);
  await runShadow({ ...input, issues: ['blocked:language:python'] }, options);
  assert.equal(latest().complete, false);
  assert.deepEqual(calls, []);
  await runShadow({ ...input, at: start + HOUR }, { ...options, verdicts: async () => new Map() });
  assert.deepEqual(latest().analysis.ranked, []);
  assert.equal(latest().analysis.review[0].id, 707);
});

test('verdict database outage preserves incurred costs and cannot reuse a prior successful verdict', async t => {
  const { input, options, latest } = fixture(t);
  await runShadow(input, options);
  await runShadow({ ...input, at: start + 6 * HOUR }, {
    ...options, verdicts: async () => { throw new Error('sensitive'); },
  });
  const run = latest();
  assert.equal(run.complete, false);
  assert.deepEqual(run.issues, ['error:verdicts']);
  assert.deepEqual(run.calls, { baselineSearch: 2, search: 5, lookup: 0, commits: 0 });
  assert.deepEqual(run.analysis.ranked, []);
});

test('a failed intervening run does not erase 24h follow-up for a project missing from search', async t => {
  const { input, options, latest, raw } = fixture(t);
  await runShadow(input, options);
  await runShadow({ ...input, at: start + 18 * HOUR, issues: ['blocked:baseline'] }, options);
  input.octokit.rest.repos.get = async ({ owner, repo }) => ({
    data: { ...raw, full_name: `${owner}/${repo}`, stargazers_count: 622 },
  });
  await runShadow({ ...input, feeds: [], at: start + 24 * HOUR }, options);
  assert.equal(latest().calls.lookup, 1);
  assert.equal(latest().analysis.ranked[0].rate24, 200);
  const db = openStore(options.directory, { readOnly: true });
  const report = db.report();
  db.close();
  assert.equal(report.ranked.meanGrowth24, 200 / 422);
  assert.equal(report.decision, 'hold');
});

test('a persistent 404 cannot strand new discoveries, even with a stale baseline across restarts', async t => {
  const { input, options, latest, raw } = fixture(t);
  const missing = { ...raw, id: 101, full_name: 'team/old' };
  raw.created_at = new Date(start + 5 * HOUR).toISOString();
  raw.pushed_at = raw.created_at;
  const baseline = [{ id: 101, name: missing.full_name, stars: 422 }];
  const lookedUp = [];
  input.octokit.rest.repos.get = async ({ repo }) => {
    lookedUp.push(repo);
    if (repo === 'old') throw Object.assign(new Error('unavailable'), { status: 404 });
    return { data: { ...raw, stargazers_count: 622 } };
  };
  async function collect(hour, items) {
    const feeds = [{ key: 'all:all', query: 'is:public', data: { items, total_count: items.length } }];
    await runShadow({ ...input, at: start + hour * HOUR, feeds, baseline }, options);
    return latest();
  }
  assert.equal((await collect(0, [missing])).complete, true);
  const failed = await collect(6, [raw]);
  assert.equal(failed.complete, false);
  assert.deepEqual(failed.issues, ['error:unavailable:101']);
  for (const hour of [12, 18, 24, 30]) {
    const run = await collect(hour, [raw]);
    assert.equal(run.complete, true);
    assert.equal(run.calls.lookup, 0);
    assert.deepEqual(run.observations.map(p => p.id), [707]);
    assert.deepEqual(run.issues, ['deferred:lookup:101']);
  }
  const later = await collect(36, []);
  assert.equal(later.complete, true);
  assert.deepEqual(lookedUp, ['old', 'library']);
  assert.equal(later.analysis.ranked[0].rate24, 200);
  const db = openStore(options.directory, { readOnly: true });
  try {
    const report = db.report({ 707: false });
    assert.equal(report.incomplete, 1);
    assert.equal(report.ranked.first[0].at, start + 12 * HOUR);
    assert.equal(report.ranked.meanGrowth24, 200 / 422);
    assert.equal(report.ranked.truePositive, 1);
    assert.equal(report.baseline.unmeasured, 1);
    assert.deepEqual(report.issues.at(-1).codes, ['deferred:lookup:101']);
    assert.equal(db.history(start + 37 * HOUR).get(101).length, 1);
    assert.equal(report.decision, 'hold');
  } finally {
    db.close();
  }
});

test('deferral survives interruption and clears on public rediscovery by ID under a new name', async t => {
  const { input, options, latest, raw } = fixture(t);
  await runShadow(input, options);
  const calls = [];
  input.octokit.rest.repos.get = async ({ repo }) => {
    calls.push(repo);
    if (repo === 'library') throw Object.assign(new Error(), { status: 410 });
    return { data: { ...raw, full_name: 'team/renamed', stargazers_count: 650 } };
  };
  await runShadow({ ...input, at: start + 6 * HOUR, feeds: [] }, options);
  await runShadow({ ...input, at: start + 12 * HOUR, issues: ['blocked:baseline'] }, options);
  assert.deepEqual(latest().issues, ['blocked:baseline', 'deferred:lookup:707']);
  await runShadow({ ...input, at: start + 18 * HOUR, feeds: [] }, options);
  assert.equal(latest().complete, true);
  assert.equal(latest().calls.lookup, 0);
  raw.full_name = 'team/renamed';
  raw.stargazers_count = 622;
  await runShadow({ ...input, at: start + 24 * HOUR }, options);
  assert.deepEqual(latest().issues, []);
  assert.equal(latest().analysis.ranked[0].rate24, 200);
  await runShadow({ ...input, at: start + 30 * HOUR, feeds: [] }, options);
  assert.deepEqual(calls, ['library', 'renamed']);
  assert.equal(latest().observations[0].stars, 650);
});

test('temporary lookup failure retries the last complete candidate without a permanent deferral', async t => {
  const { input, options, latest, raw } = fixture(t);
  await runShadow(input, options);
  input.octokit.rest.repos.get = async () => { throw Object.assign(new Error(), { status: 503 }); };
  await runShadow({ ...input, feeds: [], at: start + 6 * HOUR }, options);
  assert.deepEqual(latest().issues, ['error:lookup:707']);
  input.octokit.rest.repos.get = async () => ({ data: raw });
  await runShadow({ ...input, feeds: [], at: start + 12 * HOUR }, options);
  assert.equal(latest().calls.lookup, 1);
  assert.equal(latest().complete, true);
  assert.deepEqual(latest().issues, []);
});

test('interrupted search does not pass as a complete comparison', async t => {
  const { input, options, latest } = fixture(t);
  input.octokit.rest.search.repos = async () => { throw Object.assign(new Error('private'), { status: 429 }); };
  await runShadow(input, options);
  const run = latest();
  assert.equal(run.complete, false);
  assert.equal(run.calls.search, 1);
  assert.equal(run.calls.commits, 0);
  assert.equal(JSON.stringify(run.issues).includes('private'), false);
});
