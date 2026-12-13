import test from 'node:test';
import assert from 'node:assert/strict';
import { discover } from '../src/discovery/search.js';

const at = Date.UTC(2026, 11, 13);
const raw = id => ({ id, private: false });
const feed = (key, ...items) => ({ key, query: key, data: { items, total_count: 1050 } });

test('search unifies public memberships and pages fairly after five contiguous UTC ranges', async () => {
  const seen = [];
  const { items, issues, calls } = await discover({ at, budget: 8, tracked: [], feeds: [
    feed('all:all', raw(1), raw(1.1)), feed('language:python', raw(1), raw(2)),
    feed('topic:ai', raw(2), { id: 3, private: true }, { id: 4 })],
    search: async job => { seen.push(job); return { items: [raw(2)], total_count: 400 }; },
  });
  assert.deepEqual(items, [{ raw: raw(1), feeds: ['all:all', 'language:python'] },
    { raw: raw(2), feeds: ['language:python', 'topic:ai', 'all:all'] }]);
  assert.equal(calls.search, 8);
  assert.deepEqual(seen.slice(5).map(j => j.q), ['all:all', 'language:python', 'topic:ai']);
  let upper = at;
  for (const [index, job] of seen.slice(0, 5).entries()) {
    const [, start, end, min] = job.q.match(/^is:public created:(\S+)\.\.(\S+) stars:>=(\d+)$/);
    assert.equal(Date.parse(end), upper);
    upper = at - [1, 3, 7, 15, 90][index] * 86400000;
    assert.equal(Date.parse(start), upper + 1000);
    assert.equal(+min, [5, 15, 30, 50, 100][index]);
  }
  assert.ok(issues.includes('cap:github:all:all'));
  assert.ok(issues.includes('cap:search:age1:2'));
});

test('incomplete retry preserves first page and subsequent candidates; lookup verifies identity and budget', async () => {
  let count = 0;
  const seen = [];
  const result = await discover({ at, feeds: [], tracked: [1, 5, 6, 7].map(id => ({ id, name: `owner/${id}` })),
    trackLimit: 2, search: async () => {
      count++;
      if (count === 1) return { items: [raw(1)], incomplete_results: true };
      if (count === 2) throw new Error('secret');
      return { items: [raw(2)], incomplete_results: count === 6 };
    }, lookup: async name => { seen.push(name); return raw(6); } });
  assert.deepEqual(result.items.map(i => i.raw.id), [1, 2, 6]);
  assert.deepEqual(seen, ['owner/5', 'owner/6']);
  assert.deepEqual(result.calls, { search: 6, lookup: 2 });
  assert.deepEqual(result.issues, ['retry:incomplete:age1:1', 'error:age3:1', 'error:incomplete:age1:1', 'error:unavailable:5', 'cap:lookup']);
});

test('only unavailable lookups are deferred; transient failures retry and rate limits stop the queue', async () => {
  const tracked = [7, 8].map(id => ({ id, name: `team/${id}` }));
  for (const status of [404, 410, 401, 403, 429, 500, 503, undefined]) {
    const result = await discover({
      at, feeds: [], tracked, search: async () => ({ items: [] }),
      lookup: async name => {
        if (name === 'team/7') throw Object.assign(new Error('timeout'), { status });
        return raw(8);
      },
    });
    const blocked = [401, 403, 429].includes(status);
    const unavailable = status === 404 || status === 410;
    const issue = blocked ? 'blocked:lookup:7' : unavailable ? 'error:unavailable:7' : 'error:lookup:7';
    assert.deepEqual(result.issues, [issue]);
    assert.equal(result.calls.lookup, blocked ? 1 : 2);
    assert.deepEqual(result.items.map(item => item.raw.id), blocked ? [] : [8]);
  }
});

test('a search 404 is still a failed page, not an unavailable repository', async () => {
  const result = await discover({
    at, feeds: [], tracked: [], search: async ({ q }) => {
      if (q.endsWith('stars:>=5')) throw Object.assign(new Error(), { status: 404 });
      return { items: [] };
    },
  });
  assert.deepEqual(result.issues, ['error:age1:1']);
  assert.equal(result.calls.search, 5);
});

test('401/403/429 stop all additional work, including queued lookups', async () => {
  for (const status of [401, 403, 429]) {
    const result = await discover({ at, feeds: [], tracked: [{ id: 1, name: 'org/one' }],
      search: async () => { throw Object.assign(new Error('sensitive'), { status }); } });
    assert.deepEqual(result.calls, { search: 1, lookup: 0 });
    assert.equal(result.issues[0], 'blocked:age1:1');
  }
});
