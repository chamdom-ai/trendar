import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/discovery/signal.js';

const H = 3600000;
const now = Date.UTC(2026, 11, 12);
function repo(id, history, age = 90, state = 'eligible') {
  return { id, name: `org/${id}`, created: now - age * H, feeds: ['all:all', 'topic:web', 'topic:web'],
    quality: { state, reasons: [] }, points: history.map(([hours, stars, forks = 0, issues = 0]) =>
      ({ at: now - hours * H, stars, forks, issues })) };
}

test('recent acceleration beats an equal daily rise, even for unsorted inputs', () => {
  const { ranked } = analyze([repo(1, [[24, 200], [12, 240], [6, 320], [0, 340]]),
    repo(2, [[0, 340], [24, 200], [6, 260], [12, 240]])], now);
  assert.deepEqual(ranked.map(r => r.id), [2, 1]);
  assert.equal(ranked[0].rate24, 140);
  assert.ok(ranked[0].tags.includes('burst'));
  assert.ok(!ranked[1].tags.includes('burst'));
});

test('newborn estimation uses a 12h floor, stale, future, long gaps and hidden are not current discoveries', () => {
  const result = analyze([repo(1, [[0, 10]], 1), repo(2, [[14, 1000]], 18), repo(3, [[-1, 400]], 12),
    repo(4, [[45, 20], [0, 2000]]), repo(5, [[0, 300]], 8, 'hidden'), repo(6, [[0, 400]], 5, 'review'),
    repo(7, [[0, 10]], 1), repo(8, [[0, 5]], -1)], now);
  assert.deepEqual(result.ranked.map(r => r.id), [1, 7]);
  assert.equal(result.ranked[0].confidence, 'estimated');
  assert.equal(result.ranked[0].rate24, 20);
  assert.deepEqual(result.ranked[0].tags, ['newborn']);
  assert.deepEqual(result.review.map(r => r.id), [6]);
  assert.deepEqual(result.movers, []);
});

test('steady, revival, gem, developer need distinct history; sectors need three measured projects', () => {
  const steady = repo(1, [[72, 100], [48, 120], [24, 150], [0, 290, 2, 3]], 400);
  const gem = repo(2, [[24, 100], [0, 140, 1]]);
  const short = repo(3, [[6, 100], [0, 200]]);
  const { ranked, sectors } = analyze([steady, gem, short], now);
  assert.deepEqual(sectors, []);
  assert.deepEqual(ranked.find(r => r.id === 1).tags, ['steady', 'revival', 'gem', 'developer']);
  assert.deepEqual(ranked.find(r => r.id === 2).tags, ['gem']);
  assert.deepEqual(ranked.find(r => r.id === 3).tags, ['rising']);
  assert.deepEqual(analyze([steady, gem, repo(4, [[24, 100], [0, 110]])], now).sectors,
    [{ feed: 'topic:web', count: 3, rate24: 190 }]);
});

test('measured growth on the first birthday still has to clear the rising threshold', () => {
  const row = analyze([repo(1, [[24, 2000], [0, 2100]], 24)], now).ranked[0];
  assert.equal(row.confidence, 'measured');
  assert.deepEqual(row.tags, ['newborn']);
});

test('movers compare actual elapsed hours rather than raw snapshot growth', () => {
  const { movers } = analyze([repo(1, [[6, 1000], [0, 1100]]), repo(2, [[24, 1000], [0, 1200]]),
    repo(3, [[0.5, 500], [0, 5000]]), repo(4, [[48, 500], [0, 5000]])], now);
  assert.deepEqual(movers, [{ id: 1, growth24: 0.4 }, { id: 2, growth24: 0.2 }]);
});
