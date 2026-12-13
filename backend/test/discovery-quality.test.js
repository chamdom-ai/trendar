import test from 'node:test';
import assert from 'node:assert/strict';
import { assess } from '../src/discovery/quality.js';

const pushed = '2026-12-12T00:00:00Z';
const clean = { rule_version: 2, repo_pushed_at: new Date(pushed), verdict: 'clean' };
const item = id => ({ raw: { id, owner: { login: `org${id}` }, name: 'tracker', language: 'Python',
  size: 900, description: 'Python packages', pushed_at: pushed, stargazers_count: 300, forks_count: 0, open_issues_count: 0 } });

test('blocks take precedence; a clean decision must apply to this push and current rule version', () => {
  const verdicts = [undefined, { verdict: 'malicious' }, { cluster_hidden: 1 }, { verdict: 'unknown' },
    { rule_version: 1 }, { repo_pushed_at: null }, { release_lure: 2 }, {}, { repo_pushed_at: new Date(0) }];
  const results = assess(verdicts.map((_, id) => item(id)),
    new Map(verdicts.map((v, id) => [id, v && { ...clean, ...v }])), new Map(), 2);
  assert.deepEqual([...results.values()].map(r => r.state),
    ['review', 'hidden', 'hidden', 'review', 'review', 'review', 'review', 'eligible', 'review']);
  assert.deepEqual(results.get(7).reasons, ['source_present', 'stars_only', 'text_match']);
});

test('thin, star-only projects need positive history evidence, not merely an absent sample', () => {
  const candidate = item(1);
  Object.assign(candidate.raw, { size: 0, language: null, stargazers_count: 100 });
  const verdicts = new Map([[1, clean]]);
  function result(commits) {
    const activity = commits ? new Map([[1, commits]]) : new Map();
    return assess([candidate], verdicts, activity, 2).get(1);
  }

  const missing = result();
  assert.equal(missing.state, 'review');
  assert.ok(missing.reasons.includes('history_unavailable'));
  assert.ok(!missing.reasons.includes('sparse_history'));
  for (const sample of [[], [{}]]) {
    const sparse = result(sample);
    assert.equal(sparse.state, 'review');
    assert.ok(sparse.reasons.includes('sparse_history'));
    assert.ok(!sparse.reasons.includes('history_unavailable'));
  }
  assert.equal(result([{}, {}]).state, 'eligible');
  candidate.raw.forks_count = 1;
  assert.equal(result().state, 'eligible');
  candidate.raw.forks_count = 0;
  candidate.raw.stargazers_count = 99;
  assert.equal(result().state, 'eligible');
});

test('repeated marketing and weak project evidence go to review; no author or description leaks', () => {
  const items = [item(1), item(2)];
  for (const { raw } of items) Object.assign(raw, { description: 'Download this free giveaway installer now', size: 0 });
  const result = assess(items, new Map([[1, clean], [2, clean]]),
    new Map([[1, [{ author: { login: 'alice' } }, { author: { login: 'bob' } }]]]), 2);
  assert.equal(result.get(1).state, 'review');
  assert.deepEqual(result.get(1).reasons, ['repeated_promotion', 'thin_source', 'stars_only', 'multiple_authors', 'weak_text_match']);
  assert.ok(!result.get(2).reasons.includes('sparse_history'));
});
