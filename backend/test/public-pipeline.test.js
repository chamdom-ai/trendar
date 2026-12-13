import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPublicCollector } from '../src/etl/public-pipeline.js';
import { rankRising } from '../src/services/rising-score.js';
import { buildPublicSearchQuery, searchPublicRepos, createPacer } from '../src/etl/public-extract.js';
import { normalizeRepo } from '../src/etl/transform.js';
import { allFeeds, feedKey } from '../src/config/public-feeds.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runShadow } from '../src/discovery/runtime.js';
import { openStore } from '../src/discovery/store.js';
import { setTimeout as delay } from 'node:timers/promises';
import { Octokit } from '@octokit/rest';

const NOW = Date.parse('2026-10-19T10:00:00Z');
const FEEDS = allFeeds({});

function rawItem(id, extra = {}) {
  return {
    id, full_name: `octo/repo-${id}`, owner: { login: 'octo' }, name: `repo-${id}`,
    html_url: `https://github.com/octo/repo-${id}`, description: 'Public repository', language: 'Python',
    stargazers_count: 100, forks_count: 10, open_issues_count: 2, watchers_count: 5,
    created_at: '2026-10-10T00:00:00Z', private: false, ...extra,
  };
}

function fixture(overrides = {}) {
  let clock = NOW;
  const calls = { model: [], searches: [], sleeps: [], octokit: [], warnings: [], errors: [] };
  const feeds = overrides.feeds ?? FEEDS.slice(0, 3);
  const record = (method, ...args) => calls.model.push({ method, args });
  const model = {
    ensureFeeds: async (list) => {
      record('ensureFeeds', list);
      return new Map(list.map((feed, index) => [feedKey(feed.kind, feed.slug), index + 1]));
    },
    upsertPublicRepo: async (repo) => { record('upsertPublicRepo', repo); return repo.github_id + 1000; },
    insertPublicSnapshot: async (...args) => { record('insertPublicSnapshot', ...args); },
    upsertFeedMembership: async (...args) => { record('upsertFeedMembership', ...args); },
    markFeedAttempt: async (...args) => { record('markFeedAttempt', ...args); },
    markFeedResult: async (...args) => { record('markFeedResult', ...args); },
    feedCandidates: async (...args) => { record('feedCandidates', ...args); return overrides.candidates?.(args[0]) ?? []; },
    insertRankHistory: async (...args) => {
      record('insertRankHistory', ...args);
      if (overrides.insertRankHistory) await overrides.insertRankHistory(...args);
    },
  };
  const octokit = { rest: { search: { repos: async (options) => {
    calls.searches.push({ ...options, startedAt: clock });
    const items = await (overrides.search ?? (() => []))(calls.searches.length, options, (ms) => { clock += ms; });
    return { data: { items } };
  } } } };
  const deps = {
    token: 'tok-secret',
    createOctokit: (token) => { calls.octokit.push(token); return octokit; },
    feeds, model, normalizeRepo, searchRepos: searchPublicRepos, buildQuery: buildPublicSearchQuery,
    pacer: createPacer({ intervalMs: 2100, now: () => clock, sleep: async (ms) => {
      calls.sleeps.push(ms);
      clock += ms;
    } }),
    windowDays: 15, minStars: 20, now: () => new Date(clock),
    rankRising, risingConfig: { windowDays: 15, freshHours: 13, minRate: 100, minGrowth: 0.1, absPass: 500 },
    log: { warn: (...args) => calls.warnings.push(args), error: (...args) => calls.errors.push(args) },
    ...overrides.deps,
  };
  return { runner: createPublicCollector(deps), calls, model, deps };
}

function modelCalls(calls, method) {
  return calls.model.filter((call) => call.method === method).map((call) => call.args);
}

test('수집기→비교 원장: 복구된 추가 검색과 401 중단을 모두 기록하며 원본은 별도다', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'trendar-collector-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const options = { directory, verdicts: async () => new Map() };
  let attempts = 0;
  const deps = {
    shadow: input => runShadow(input, options),
    createOctokit: () => ({ rest: { search: { repos: async () => {
      attempts++;
      if (attempts === 8) throw Object.assign(new Error('invalid'), { status: 401 });
      return { data: { total_count: 0, items: [], incomplete_results: attempts === 2 } };
    } } } }),
  };
  const first = fixture({ feeds: FEEDS.slice(0, 1), deps });
  const result = await first.runner.runPublicCollection();
  assert.equal(result.feeds_ok, 1);
  assert.equal(result.snapshots_inserted, 0);
  assert.equal(attempts, 7);
  const second = fixture({ deps: { ...deps, now: () => new Date(+new Date(NOW) + 21600000) } });
  assert.equal((await second.runner.runPublicCollection()).aborted, true);
  assert.equal(attempts, 8);
  const db = openStore(directory, { readOnly: true });
  const report = db.report();
  db.close();
  assert.equal(report.incomplete, 1);
  assert.equal(report.complete, 1);
  assert.equal(report.latest.complete, false);
  assert.deepEqual(report.calls, { baselineSearch: 2, search: 6, lookup: 0, commits: 0 });
  assert.deepEqual(report.issues[0].codes, ['retry:incomplete:age1:1']);
  assert.deepEqual(report.issues[1].codes, ['blocked:all:all', 'blocked:baseline']);
});

test('Octokit cancels each delayed shadow request independently and releases the collector for the next run', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'trendar-timeout-'));
  const store = openStore(directory);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const interval = 6 * 3600000;
  store.save({
    at: NOW - interval, complete: true, baseline: [{ id: 7, name: 'octo/repo-7', stars: 100 }],
    analysis: { ranked: [], review: [] }, observations: [],
  });

  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms);
    return timeout(5);
  });
  let at = NOW;
  const signals = new Set();
  const cancelled = [];
  const client = new Octokit({ request: { fetch: async (url, { signal }) => {
    const path = new URL(url).pathname;
    signals.add(signal);
    if (at === NOW && !cancelled.includes(path)) {
      try {
        await delay(500, null, { signal });
      } catch (error) {
        if (signal?.aborted) cancelled.push(path);
        throw error;
      }
    }
    if (path === '/search/repositories') return Response.json({ items: [], total_count: 0 });
    if (path.endsWith('/commits')) return Response.json([]);
    return Response.json(rawItem(7));
  } } });
  const { runner } = fixture({
    feeds: FEEDS.slice(0, 1), search: () => [rawItem(8)],
    deps: {
      now: () => new Date(at),
      shadow: input => runShadow({ ...input, octokit: client }, { directory, verdicts: async () => new Map() }),
    },
  });
  assert.equal((await runner.runPublicCollection()).feeds_ok, 1);
  assert.equal(runner.isPublicCollectionRunning(), false);
  assert.deepEqual(cancelled, ['/search/repositories', '/repos/octo/repo-7', '/repos/octo/repo-8/commits']);
  assert.equal(signals.size, 7);
  assert.deepEqual(deadlines, Array(7).fill(10_000));
  assert.equal(store.latest().complete, false);
  assert.deepEqual(store.latest().issues, ['error:age1:1', 'error:lookup:7', 'error:sample:8']);

  at += interval;
  assert.equal((await runner.runPublicCollection()).feeds_ok, 1);
  assert.equal(store.latest().at, at);
  assert.equal(store.latest().complete, true);
  assert.equal(runner.isPublicCollectionRunning(), false);
});

test('README 검사 내부에서 처리한 한도 오류도 추가 탐색을 막지만 기존 순위는 보존한다', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'trendar-scan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let observer, requests = 0;
  const { runner } = fixture({
    feeds: FEEDS.slice(0, 1),
    deps: {
      createOctokit: () => ({
        hook: {
          error: (_, fn) => { observer = fn; },
          remove: (_, fn) => { if (fn === observer) observer = null; },
        },
        rest: { search: { repos: async () => {
          requests++;
          return { data: { items: [rawItem(33)], total_count: 1 } };
        } } },
      }),
      scanRepos: async () => {
        try { observer(Object.assign(new Error('limited'), { status: 429 })); }
        catch (err) { if (err.status !== 429) throw err; }
      },
      shadow: input => runShadow(input, { directory, verdicts: async () => new Map() }),
    },
  });
  assert.equal((await runner.runPublicCollection()).feeds_ok, 1);
  assert.equal(observer, null);
  assert.equal(requests, 1);
  const db = openStore(directory, { readOnly: true });
  const run = db.latest();
  db.close();
  assert.deepEqual(run.issues, ['blocked:scan-limit']);
  assert.equal(run.complete, false);
  assert.equal(run.calls.search, 0);
});

test('불완전 표시는 비교에만 전달하고 비교 오류는 기존 기록과 분리한다', async () => {
  const order = [];
  let input;
  const { runner, calls } = fixture({
    feeds: FEEDS.slice(0, 1),
    deps: {
      createOctokit: () => ({ rest: { search: { repos: async () => ({
        data: { incomplete_results: true, items: [rawItem(55)], total_count: 300 },
      }) } } }),
      recordReelSnapshot: () => order.push('baseline'),
      shadow: data => {
        order.push('comparison');
        input = data;
        throw new Error('private failure details');
      },
    },
  });
  const result = await runner.runPublicCollection();
  assert.deepEqual(order, ['baseline', 'comparison']);
  assert.equal(result.snapshots_inserted, 1);
  assert.equal(result.feeds_ok, 1);
  assert.deepEqual(input.issues, ['incomplete:all:all']);
  assert.equal(input.feeds[0].data.total_count, 300);
  assert.equal(input.baselineSearch, 1);
  assert.equal(JSON.stringify(calls.warnings).includes('private failure details'), false);
});

test('기준 순위 기록 실패 시 호출 수와 측정 중단 사유를 전달한다', async () => {
  let comparison;
  const { runner } = fixture({
    insertRankHistory: async () => { throw new Error('unavailable'); },
    deps: { shadow: data => { comparison = data; } },
  });
  await runner.runPublicCollection();
  assert.equal(comparison.baselineSearch, 3);
  assert.deepEqual(comparison.issues, ['blocked:baseline']);
});

test('릴스는 all/all의 순위 기록 성공 후에만 정상 빈 성공본도 받는다', async () => {
  const seen = [];
  const deps = { recordReelSnapshot: snapshot => seen.push(snapshot) };
  await fixture({deps}).runner.runPublicCollection();
  assert.deepEqual(seen.map(s => s.rows), [[]]);
  await fixture({deps, insertRankHistory: async () => { throw new Error('rank unavailable'); }}).runner.runPublicCollection();
  assert.equal(seen.length, 1);
});

test('릴스는 전체 피드에서만 50위까지 순서대로 받는다', async () => {
  const seen = [];
  const { runner } = fixture({
    candidates: feed => Array.from({length: 51}, (_, i) => candidate(feed * 100 + i, 2000 - i)),
    deps: { recordReelSnapshot: snapshot => seen.push(snapshot.rows.map(r => r.id)) },
  });
  await runner.runPublicCollection();
  assert.deepEqual(seen, [Array.from({length: 50}, (_, i) => 100 + i)]);
});

test('공개 수집: 기본 33개 피드를 설정 순서대로 검색하고 시작 간격은 2100ms 이상이다', async () => {
  const { runner, calls } = fixture({ feeds: FEEDS });
  const result = await runner.runPublicCollection();
  assert.deepEqual(result, {
    feeds_total: 33, feeds_ok: 33, feeds_failed: 0, repos_upserted: 0, snapshots_inserted: 0, ranks_recorded: 0, aborted: false,
  });
  assert.equal(calls.searches.length, 33);
  calls.searches.forEach((call, index) => {
    assert.equal(call.q, buildPublicSearchQuery(FEEDS[index], { createdAfter: '2026-10-04', minStars: 20 }));
    assert.equal(call.sort, 'stars');
    assert.equal(call.order, 'desc');
    assert.equal(call.per_page, 100);
    if (index > 0) assert.ok(call.startedAt - calls.searches[index - 1].startedAt >= 2100);
  });
  assert.equal(calls.sleeps.length, 32);
  assert.deepEqual(calls.octokit, ['tok-secret']);
  assert.equal(modelCalls(calls, 'markFeedAttempt').length, 33);
  assert.ok(modelCalls(calls, 'markFeedResult').every(([, result]) => result.status === 'ok' && result.errorCode === null));
  assert.equal(runner.isPublicCollectionRunning(), false);
});

test('공개 수집: 느린 검색 뒤에는 추가 sleep 없이 다음 검색을 시작한다', async () => {
  const { runner, calls } = fixture({ search: (_index, _query, advance) => { advance(3000); return []; } });
  await runner.runPublicCollection();
  assert.deepEqual(calls.sleeps, []);
  assert.deepEqual(calls.searches.map((call) => call.startedAt), [NOW, NOW + 3000, NOW + 6000]);
});

test('공개 수집: 피드 간 스냅샷은 github_id로 중복 제거하고 멤버십은 각각 저장한다', async () => {
  const { runner, calls } = fixture({ feeds: FEEDS.slice(0, 2), search: () => [rawItem(7)] });
  const result = await runner.runPublicCollection();
  assert.equal(result.repos_upserted, 2);
  assert.equal(result.snapshots_inserted, 1);
  assert.equal(modelCalls(calls, 'upsertPublicRepo').length, 2);
  const snapshots = modelCalls(calls, 'insertPublicSnapshot');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0][0], 1007);
  assert.equal(snapshots[0][1].stars, 100);
  assert.equal(snapshots[0][1].forks, 10);
  assert.equal(snapshots[0][1].open_issues, 2);
  assert.equal(snapshots[0][1].watchers, 5);
  assert.deepEqual(snapshots[0][1].github_created_at, new Date('2026-10-10T00:00:00Z'));
  assert.deepEqual(snapshots[0][2], new Date(NOW));
  assert.deepEqual(modelCalls(calls, 'upsertFeedMembership'), [[1, 1007, new Date(NOW)], [2, 1007, new Date(NOW)]]);
});

test('공개 수집: private:true 항목은 정규화·upsert·snapshot·membership 없이 제외한다', async () => {
  let normalized = 0;
  const { runner, calls } = fixture({ search: () => [rawItem(7, { private: true })], deps: {
    normalizeRepo: (raw) => { normalized++; return normalizeRepo(raw); },
  } });
  const result = await runner.runPublicCollection();
  assert.equal(normalized, 0);
  assert.equal(result.repos_upserted, 0);
  for (const method of ['upsertPublicRepo', 'insertPublicSnapshot', 'upsertFeedMembership']) {
    assert.deepEqual(modelCalls(calls, method), []);
  }
});

test('공개 수집: 두 번째 피드 500은 해당 피드만 실패로 기록하고 나머지는 계속한다', async () => {
  const { runner, calls } = fixture({ search: (index) => {
    if (index === 2) throw Object.assign(new Error('GitHub unavailable'), { status: 500 });
    return [];
  } });
  const result = await runner.runPublicCollection();
  assert.equal(result.feeds_ok, 2);
  assert.equal(result.feeds_failed, 1);
  assert.equal(result.aborted, false);
  assert.equal(calls.searches.length, 3);
  assert.deepEqual(modelCalls(calls, 'markFeedResult').map(([id, result]) => [id, result.status, result.errorCode]),
    [[1, 'ok', null], [2, 'error', '500'], [3, 'ok', null]]);
  assert.match(calls.errors[0][0], /^\[public-etl\] language:python status=500 name=Error message=GitHub unavailable$/);
});

test('공개 수집: 401은 남은 피드를 중단하고 로그의 토큰·Authorization을 제거한다', async () => {
  const { runner, calls } = fixture({ search: () => {
    throw Object.assign(new Error('tok-secret Authorization: Bearer other-secret'), {
      status: 401, name: 'tok-secret', request: { headers: { authorization: 'tok-secret' } },
    });
  } });
  const result = await runner.runPublicCollection();
  assert.equal(result.aborted, true);
  assert.equal(result.feeds_failed, 1);
  assert.equal(calls.searches.length, 1);
  assert.equal(modelCalls(calls, 'markFeedAttempt').length, 1);
  assert.equal(modelCalls(calls, 'markFeedResult')[0][1].errorCode, '401');
  assert.doesNotMatch(JSON.stringify(calls.errors), /tok-secret|Authorization|other-secret|headers|request/);
  assert.equal(runner.isPublicCollectionRunning(), false);
});

test('공개 수집: 오류 메시지는 200자로 제한하고 코드·이름도 원본 객체 없이 기록한다', async () => {
  const { runner, calls } = fixture({ feeds: FEEDS.slice(0, 1), search: () => {
    throw Object.assign(new Error('x'.repeat(300)), { code: 'ESEARCH' });
  } });
  await runner.runPublicCollection();
  assert.equal(calls.errors[0].length, 1);
  assert.equal(typeof calls.errors[0][0], 'string');
  assert.equal(calls.errors[0][0].split('message=')[1], 'x'.repeat(200));
  assert.equal(modelCalls(calls, 'markFeedResult')[0][1].errorCode, 'ESEARCH');
});

test('공개 수집: 모듈 guard는 같은 인스턴스·다른 인스턴스의 중복 실행을 건너뛴다', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = fixture({ search: () => gate });
  const second = fixture();
  const pending = first.runner.runPublicCollection();
  try {
    assert.equal(first.runner.isPublicCollectionRunning(), true);
    assert.equal(second.runner.isPublicCollectionRunning(), true);
    assert.deepEqual(await first.runner.runPublicCollection(), { skipped: true, reason: 'running' });
    assert.deepEqual(await second.runner.runPublicCollection(), { skipped: true, reason: 'running' });
    assert.deepEqual(second.calls.model, []);
    assert.deepEqual(second.calls.octokit, []);
  } finally {
    release([]);
    await pending;
  }
  assert.equal(first.runner.isPublicCollectionRunning(), false);
  assert.equal((await second.runner.runPublicCollection()).feeds_ok, 3);
});

test('공개 수집: ensureFeeds 예외 후 guard를 해제해 다음 실행이 가능하다', async () => {
  const { runner, model } = fixture();
  const ensureFeeds = model.ensureFeeds;
  model.ensureFeeds = async () => { throw new Error('DB unavailable'); };
  await assert.rejects(runner.runPublicCollection(), /DB unavailable/);
  assert.equal(runner.isPublicCollectionRunning(), false);
  model.ensureFeeds = ensureFeeds;
  assert.equal((await runner.runPublicCollection()).feeds_ok, 3);
});

test('공개 수집: Octokit 생성 예외 후에도 guard가 해제된다', async () => {
  const { runner } = fixture({ deps: { createOctokit: () => { throw new Error('client unavailable'); } } });
  await assert.rejects(runner.runPublicCollection(), /client unavailable/);
  assert.equal(runner.isPublicCollectionRunning(), false);
  assert.equal((await fixture().runner.runPublicCollection()).feeds_ok, 3);
});

test('공개 수집: 토큰 없음은 경고 1회, DB·GitHub·pacer 접근 없이 건너뛴다', async () => {
  const { runner, calls } = fixture({ deps: { token: undefined } });
  assert.deepEqual(await runner.runPublicCollection(), { skipped: true, reason: 'no_token' });
  assert.deepEqual(calls.warnings, [['[public-etl] PUBLIC_GITHUB_TOKEN 미설정 — 공개 수집 건너뜀']]);
  assert.deepEqual(calls.model, []);
  assert.deepEqual(calls.octokit, []);
  assert.deepEqual(calls.searches, []);
  assert.deepEqual(calls.sleeps, []);
  assert.equal(runner.isPublicCollectionRunning(), false);
});

test('공개 수집: 다른 실행에서도 같은 레포의 새 스냅샷을 다시 적재한다', async () => {
  const { runner, calls } = fixture({ feeds: FEEDS.slice(0, 1), search: () => [rawItem(9)] });
  await runner.runPublicCollection();
  await runner.runPublicCollection();
  assert.equal(modelCalls(calls, 'insertPublicSnapshot').length, 2);
});

test('공개 수집: 설정 오류는 실행 시점에 기록하고 DB·GitHub 없이 건너뛴다', async () => {
  const { runner, calls } = fixture({ deps: {
    feeds: () => allFeeds({ PUBLIC_TOPICS: 'tok-secret' }),
  } });
  assert.deepEqual(await runner.runPublicCollection(), { skipped: true, reason: 'invalid_config' });
  assert.match(calls.errors[0][0], /config.*PUBLIC_TOPICS: unknown slug \[redacted\]/);
  assert.doesNotMatch(JSON.stringify(calls.errors), /tok-secret/);
  assert.deepEqual(calls.model, []);
  assert.deepEqual(calls.octokit, []);
  assert.equal(runner.isPublicCollectionRunning(), false);
});

test('공개 수집: 잘못된 피드 환경변수로 모듈을 import해도 HTTP 서버 기동을 막지 않는다', () => {
  const moduleUrl = new URL('../src/etl/public-pipeline.js', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { createServer } from 'node:http';
    const { runPublicCollection } = await import(${JSON.stringify(moduleUrl)});
    const server = createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    assert.ok(server.address().port > 0);
    assert.deepEqual(await runPublicCollection(), { skipped: true, reason: 'invalid_config' });
    await new Promise(resolve => server.close(resolve));
    console.log('server-like start ok');
  `;
  for (const key of ['PUBLIC_TOPICS', 'PUBLIC_LANGUAGES']) {
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, PUBLIC_GITHUB_TOKEN: 'tok-secret', PUBLIC_TOPICS: '', PUBLIC_LANGUAGES: '', [key]: 'unknown-slug' },
      encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.match(stdout, /server-like start ok/);
    assert.doesNotMatch(stdout, /tok-secret/);
  }
});

test('공개 수집: 저장 오류 코드는 64자로 제한해 나머지 피드를 계속한다', async () => {
  const { runner, calls } = fixture({ search: (index) => {
    if (index === 2) throw Object.assign(new Error('search failed'), { code: 'E'.repeat(100) });
    return [];
  } });
  const result = await runner.runPublicCollection();
  assert.equal(result.feeds_ok, 2);
  assert.equal(result.feeds_failed, 1);
  assert.equal(modelCalls(calls, 'markFeedResult')[1][1].errorCode, 'E'.repeat(64));
  assert.equal(calls.searches.length, 3);
});

test('공개 수집: 실패 기록 DB 오류도 격리하고 로그의 비밀을 제거한다', async () => {
  const { runner, calls, model } = fixture({ search: (index) => {
    if (index === 2) throw Object.assign(new Error('search failed'), { status: 500 });
    return [];
  } });
  const markFeedResult = model.markFeedResult;
  model.markFeedResult = async (feedId, result) => {
    await markFeedResult(feedId, result);
    if (result.status === 'error') throw Object.assign(new Error('tok-secret Authorization: Bearer hidden'), { code: 'EDB' });
  };
  const result = await runner.runPublicCollection();
  assert.equal(result.feeds_ok, 2);
  assert.equal(result.feeds_failed, 1);
  assert.equal(result.aborted, false);
  assert.equal(calls.searches.length, 3);
  assert.match(calls.errors[1][0], /language:python record status=EDB/);
  assert.doesNotMatch(JSON.stringify(calls.errors), /tok-secret|Authorization|hidden/);
});

test('공개 수집: 401 실패 기록이 실패해도 남은 피드를 중단하고 guard를 해제한다', async () => {
  const { runner, calls, model } = fixture({ search: () => {
    throw Object.assign(new Error('Bad credentials'), { status: 401 });
  } });
  model.markFeedResult = async () => { throw new Error('DB unavailable'); };
  const result = await runner.runPublicCollection();
  assert.equal(result.aborted, true);
  assert.equal(result.feeds_failed, 1);
  assert.equal(calls.searches.length, 1);
  assert.equal(calls.errors.length, 2);
  assert.equal(runner.isPublicCollectionRunning(), false);
});

function candidate(id, stars) {
  return {
    id, github_id: id, full_name: `octo/repo-${id}`, owner: 'octo', name: `repo-${id}`,
    github_created_at: new Date(NOW - 20 * 3600000),
    snapshots: [{ id: id * 10, stars, captured_at: new Date(NOW) }],
    earliest: { id: id * 10, stars, captured_at: new Date(NOW) },
  };
}

test('순위 기록: 성공한 피드마다 실행 시작 시각으로 상위 순위를 저장한다', async () => {
  const { runner, calls } = fixture({
    feeds: FEEDS.slice(0, 2),
    search: (index) => {
      if (index === 2) throw Object.assign(new Error('search failed'), { status: 500 });
      return [];
    },
    candidates: () => [candidate(2, 200), candidate(1, 1500)],
  });
  const result = await runner.runPublicCollection();
  const inserts = modelCalls(calls, 'insertRankHistory');
  assert.equal(inserts.length, 1);
  const [feedId, capturedAt, rows] = inserts[0];
  assert.equal(feedId, 1);
  assert.equal(capturedAt.getTime(), NOW);
  assert.deepEqual(rows.map((row) => [row.id, row.rank, row.baseline_source]), [[1, 1, 'creation'], [2, 2, 'creation']]);
  assert.equal(result.ranks_recorded, 2);
});

test('순위 기록: 한 피드의 저장 실패는 다른 피드 기록과 수집 결과를 막지 않는다', async () => {
  const { runner, calls } = fixture({
    feeds: FEEDS.slice(0, 2),
    candidates: () => [candidate(1, 1500)],
    insertRankHistory: async (feedId) => { if (feedId === 1) throw new Error('DB unavailable'); },
  });
  const result = await runner.runPublicCollection();
  assert.equal(result.feeds_ok, 2);
  assert.equal(result.ranks_recorded, 1);
  assert.equal(modelCalls(calls, 'insertRankHistory').length, 2);
  assert.equal(calls.errors.length, 1);
  assert.equal(runner.isPublicCollectionRunning(), false);
});

test('순위 기록: 401로 중단된 실행은 순위를 남기지 않는다', async () => {
  const { runner, calls } = fixture({
    search: (index) => {
      if (index === 2) throw Object.assign(new Error('Bad credentials'), { status: 401 });
      return [];
    },
    candidates: () => [candidate(1, 1500)],
  });
  const result = await runner.runPublicCollection();
  assert.equal(result.aborted, true);
  assert.equal(modelCalls(calls, 'insertRankHistory').length, 0);
});

test('README 판정: 수집한 저장소를 github_id당 한 번, 순위 기록 전에 같은 octokit으로 검사한다', async () => {
  const order = [];
  const scans = [];
  const { runner, calls } = fixture({
    feeds: FEEDS.slice(0, 2),
    search: () => [rawItem(7, { pushed_at: '2026-10-18T00:00:00Z', language: null, forks_count: 0, size: 1 }), rawItem(8)],
    candidates: () => { order.push('rank'); return []; },
    deps: { scanRepos: async (octokit, targets) => { order.push('scan'); scans.push({ octokit, targets }); } },
  });
  await runner.runPublicCollection();
  assert.equal(scans.length, 1);
  assert.ok(scans[0].octokit.rest.search, '수집과 같은 octokit');
  assert.deepEqual(scans[0].targets, [
    { github_id: 7, owner: 'octo', name: 'repo-7', pushed_at: '2026-10-18T00:00:00Z', language: null, forks: 0, size: 1, created_at: '2026-10-10T00:00:00Z' },
    { github_id: 8, owner: 'octo', name: 'repo-8', pushed_at: null, language: 'Python', forks: 10, size: null, created_at: '2026-10-10T00:00:00Z' },
  ]);
  assert.deepEqual(order, ['scan', 'rank', 'rank']);
  assert.equal(calls.searches.length, 2);
});

test('README 판정: 검사 실패는 수집 결과와 순위 기록을 막지 않고 로그에 오류 원문을 남기지 않는다', async () => {
  const { runner, calls } = fixture({
    feeds: FEEDS.slice(0, 1),
    search: () => [rawItem(7)],
    candidates: () => [candidate(1, 1500)],
    deps: { scanRepos: async () => { throw Object.assign(new Error('Too many connections tok-secret'), { code: 'ER_CON_COUNT_ERROR' }); } },
  });
  const result = await runner.runPublicCollection();
  assert.deepEqual(result, {
    feeds_total: 1, feeds_ok: 1, feeds_failed: 0, repos_upserted: 1, snapshots_inserted: 1, ranks_recorded: 1, aborted: false,
  });
  assert.equal(calls.errors.length, 1);
  assert.match(calls.errors[0][0], /readme-scan failed name=Error code=ER_CON_COUNT_ERROR/);
  assert.doesNotMatch(calls.errors[0][0], /tok-secret|Too many/);
});

test('README 판정: 401로 중단된 실행은 검사하지 않는다', async () => {
  let scanned = false;
  const { runner } = fixture({
    search: () => { throw Object.assign(new Error('Bad credentials'), { status: 401 }); },
    deps: { scanRepos: async () => { scanned = true; } },
  });
  const result = await runner.runPublicCollection();
  assert.equal(result.aborted, true);
  assert.equal(scanned, false);
});
