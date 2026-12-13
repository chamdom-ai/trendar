import { pool } from '../config/db.js';
import { RULE_VERSION } from '../services/readme-scan.js';
import { discover } from './search.js';
import { assess } from './quality.js';
import { analyze } from './signal.js';
import { openStore } from './store.js';

const DAY = 86_400_000;

function requestOptions() {
  return { signal: AbortSignal.timeout(10_000) };
}

async function readVerdicts(ids) {
  if (!ids.length) return new Map();
  const [rows] = await pool.query(
    `SELECT github_id, verdict, cluster_hidden, rule_version, repo_pushed_at, release_lure
       FROM repo_security_verdicts WHERE github_id IN (?)`, [ids]);
  return new Map(rows.map(row => [Number(row.github_id), row]));
}

// The latest attempt owns lookup deferrals even when the last usable ranking is older.
function deferredLookups(last) {
  const ids = new Set();
  for (const code of last?.issues ?? []) {
    const match = /^(?:error:unavailable|deferred:lookup):(\d+)$/.exec(code);
    if (match) ids.add(Number(match[1]));
  }
  return ids;
}

function followUp(last, deferred) {
  if (!last) return [];
  const priority = new Map();
  for (const list of [last.analysis.ranked, last.baseline, last.analysis.review, last.observations]) {
    for (const { id, name } of list) {
      if (!deferred.has(id)) priority.set(id, { id, name });
    }
  }
  return priority.values();
}

async function sampleActivity(items, octokit, pacer, issues, calls) {
  const activity = new Map();
  const sample = items.slice().sort((a, b) => b.raw.stargazers_count - a.raw.stargazers_count).slice(0, 10);
  for (const { raw } of sample) {
    const [owner, repo] = raw.full_name.split('/');
    await pacer.pace();
    calls.commits++;
    try {
      const { data } = await octokit.rest.repos.listCommits({ owner, repo, per_page: 10, request: requestOptions() });
      activity.set(raw.id, data);
    } catch (error) {
      issues.push(`error:sample:${raw.id}`);
      if ([401, 403, 429].includes(error.status)) break;
    }
  }
  return activity;
}

export async function runShadow({ at, feeds, baseline, octokit, pacer, baselineSearch, issues }, {
  directory = process.env.DISCOVERY_SHADOW_DIR, verdicts = readVerdicts,
} = {}) {
  if (!directory) return;
  const store = openStore(directory);
  try {
    const last = store.latest();
    if (last && (at <= last.at || at - store.firstAt() > 14 * DAY)) return;
    const calls = { baselineSearch, search: 0, lookup: 0, commits: 0 };
    const gaps = [...issues];
    const deferred = deferredLookups(last);
    function record(complete, observations, analysis) {
      // A skipped lookup is a coverage gap, not another failed request or evidence of deletion.
      for (const id of deferred) gaps.push(`deferred:lookup:${id}`);
      store.save({ at, baseline, issues: gaps, complete, observations, analysis, calls });
    }
    function interrupted() {
      record(false, [], analyze([], at));
    }
    if (gaps.some(code => code.startsWith('blocked:'))) return interrupted();
    const result = await discover({
      at, feeds, tracked: followUp(last?.complete ? last : store.latestComplete(), deferred),
      async search(params) {
        await pacer.pace();
        return (await octokit.rest.search.repos({ ...params, request: requestOptions() })).data;
      },
      async lookup(name) {
        const [owner, repo] = name.split('/');
        await pacer.pace();
        return (await octokit.rest.repos.get({ owner, repo, request: requestOptions() })).data;
      },
    });
    const { items } = result;
    Object.assign(calls, result.calls);
    gaps.push(...result.issues);
    let states;
    try {
      states = await verdicts(items.map(({ raw }) => raw.id));
    } catch {
      gaps.push('error:verdicts');
      return interrupted();
    }
    const activity = gaps.some(code => code.startsWith('blocked:')) ? new Map()
      : await sampleActivity(items, octokit, pacer, gaps, calls);
    const quality = assess(items, states, activity, RULE_VERSION);
    const history = store.history(at);
    const observations = [];
    const rows = [];
    for (const { raw, feeds: memberships } of items) {
      const { id, full_name: name } = raw;
      const assessment = quality.get(id);
      if (!assessment || assessment.state === 'hidden') continue;
      const point = { stars: raw.stargazers_count, forks: raw.forks_count, issues: raw.open_issues_count };
      observations.push({ id, name, ...point });
      const points = history.get(id) ?? [];
      points.push({ at, ...point });
      rows.push({ id, name, created: Date.parse(raw.created_at), feeds: memberships, points, quality: assessment });
    }
    // Planned search caps describe coverage, not a failed response. Keep both in the report.
    const complete = gaps.every(code => code.startsWith('cap:') || code.startsWith('retry:'));
    if (complete && deferred.size) {
      for (const { id } of observations) deferred.delete(id);
    }
    record(complete, observations, analyze(rows, at));
  } finally {
    store.close();
  }
}
