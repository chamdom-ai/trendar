import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEtlRunner } from '../src/etl/pipeline.js';
import { extractRepos } from '../src/etl/extract.js';
import { normalizeRepo, computeDelta } from '../src/etl/transform.js';
import { comparePersonal } from '../src/discovery/personal.js';

function runner(search, compare) {
  const sent = [], saved = [], status = [];
  const users = {
    async findAllWithValidToken() { return [{ id: 1 }, { id: 2 }]; },
    async findById(id) { return { id, access_token_enc: String(id) }; },
    async setTokenInvalid(id) { status.push([id, 'invalid']); },
    async updateEtlResult(id, result) { status.push([id, result.status]); },
  };
  return { sent, saved, status, ...createEtlRunner({
    users, compare, decryptToken: token => token,
    createOctokit: token => ({ rest: { search: { repos: opts => search(Number(token), opts.q) } } }),
    queryFn: async id => [1, 2].map(k => ({ id: id * 10 + k, query: `filter${k}`, query_type: 'keyword' })),
    extractRepos, normalizeRepo, computeDelta,
    loaders: {
      upsertRepo: async repo => repo.user_id, getLastSnapshot: async () => null,
      insertSnapshot: async id => saved.push(id), updateRepoDelta: async () => {},
    },
    notifyRising: async id => sent.push(id),
  }) };
}
const page = incomplete => ({ data: { incomplete_results: incomplete, items: [{
  id: 77, full_name: 'sample/repo', name: 'repo', stargazers_count: 10000,
}] } });

test('incomplete preserves user data and status, suppresses claim, then resumes on a complete run', async () => {
  let partial = true;
  const run = runner(id => page(id === 1 && partial));
  const batch = await run.runPipelineAllUsers();
  assert.equal(batch.users_partial, 1);
  assert.equal(batch.notifications_suppressed, 1);
  assert.deepEqual(run.status, [[1, 'ok'], [2, 'ok']]);
  assert.deepEqual(run.saved, [1, 2]);
  assert.deepEqual(run.sent, [2]);
  assert.deepEqual((await run.runPipelineForUser(1)).errors, []);
  partial = false;
  await run.runPipelineAllUsers();
  assert.deepEqual(run.sent, [2, 1, 2]);
});

test('a failed slice and a fully failed user are counted separately without sending', async t => {
  t.mock.method(console, 'error', () => {});
  const run = runner((id, q) => {
    if (id === 1 || q.includes('filter2')) throw new Error('search unavailable');
    return page(false);
  });
  assert.deepEqual(await run.runPipelineAllUsers(), {
    users_total: 2, users_ok: 0, users_partial: 1, users_failed: 1, notifications_suppressed: 2,
  });
  assert.deepEqual(run.sent, []);
});

test('all matches survive dedup per tenant, comparison failure changes neither ETL nor delivery', async () => {
  const groups = [];
  const run = runner(() => page(false), async (id, matches) => {
    groups.push([...matches.get(77)]);
    if (id === 2) throw new Error('unavailable');
    return { matches: 1, multi: 1, baseline: 1, proposed: 1, overlap: 1, movers: 0 };
  });
  const result = await run.runPipelineAllUsers();
  assert.deepEqual(groups, [[11, 12], [21, 22]]);
  assert.deepEqual(run.saved, [1, 2]);
  assert.deepEqual(run.sent, [1, 2]);
  assert.equal(result.comparison.multi, 1);
  assert.equal(result.comparison_failed, 1);
  assert.equal(JSON.stringify(result).includes('filter'), false);
});

test('token loss after a successful slice is partial and still invalidates the token', async t => {
  t.mock.method(console, 'error', () => {});
  const run = runner((id, q) => {
    if (id === 1 && q.includes('filter2')) throw Object.assign(new Error('expired'), { status: 401 });
    return page(false);
  });
  const batch = await run.runPipelineAllUsers();
  assert.equal(batch.users_partial, 1);
  assert.equal(batch.users_failed, 0);
  assert.equal(batch.notifications_suppressed, 1);
  assert.deepEqual(run.sent, [2]);
  assert.deepEqual(run.status[0], [1, 'invalid']);
});

test('empty successful search still counts previously eligible unsent alerts', async () => {
  const run = runner(() => ({ data: { items: [] } }), (userId, matches) => comparePersonal(userId, matches, {
    baseline: async () => [{ github_id: 1 }, { github_id: 2 }],
    db: { async query() { return [[{ github_id: 2 }]]; } },
  }));
  const result = await run.runPipelineAllUsers();
  assert.equal(result.comparison.baseline, 2);
  assert.equal(result.comparison.proposed, 0);
  assert.deepEqual(run.sent, [1, 2]);
});

test('multi-condition tie breaks into top eight, already notified candidates are excluded', async () => {
  const at = Date.UTC(2026, 11, 12);
  const ids = Array.from({ length: 51 }, (_, i) => i + 1);
  const matches = new Map(ids.map(id => [id, new Set([1])]));
  const db = { async query(_, args) {
    if (args[1].length === 1) {
      assert.deepEqual(args, [41, [51]]);
      return [[]];
    }
    assert.deepEqual(args, [41, ids]);
    return [ids.map(id => ({ github_id: id, github_created_at: new Date(at - 3600000),
      stars: 300, forks: 1, open_issues: 0, captured_at: new Date(at), notified: id === 1 }))];
  } };
  const options = { db, baseline: async () => [{ github_id: 51 }], now: () => at };
  assert.equal((await comparePersonal(41, matches, options)).overlap, 0);
  matches.get(51).add(2);
  assert.deepEqual(await comparePersonal(41, matches, options), {
    matches: 51, multi: 1, baseline: 1, proposed: 7, overlap: 1, movers: 0,
  });
});
