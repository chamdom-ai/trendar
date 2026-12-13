const DAY = 86_400_000;
const WINDOWS = [[1, 5], [3, 15], [7, 30], [15, 50], [90, 100]];
const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export async function discover({ at, feeds, tracked, search, lookup, budget = 48, trackLimit = 50 }) {
  const found = new Map();
  const calls = { search: 0, lookup: 0 };
  const issues = [];
  const queue = [];
  let blocked = false;

  function failure(error, key) {
    blocked = [401, 403, 429].includes(error.status);
    issues.push(`${blocked ? 'blocked' : 'error'}:${key}`);
  }

  function add(raw, key) {
    if (raw.private !== false || !Number.isSafeInteger(raw.id) || raw.id <= 0) return;
    const prev = found.get(raw.id);
    if (!prev) found.set(raw.id, { raw, feeds: [key] });
    else if (!prev.feeds.includes(key)) prev.feeds.push(key);
  }

  function consume({ key, query, page, feed, retry }, data) {
    for (const raw of data.items) add(raw, feed);
    if (data.incomplete_results && !retry) {
      issues.push(`retry:incomplete:${key}:${page}`);
      queue.push({ key, query, page, feed, retry: true });
      return;
    }
    if (data.incomplete_results) issues.push(`error:incomplete:${key}:${page}`);
    if (data.total_count > 1000 && page === 1) issues.push(`cap:github:${key}`);
    const more = data.total_count == null ? data.items.length === 100 : data.total_count > page * 100;
    if (!more) return;
    if (page < 10) queue.push({ key, query, page: page + 1, feed });
    else if (data.total_count == null) issues.push(`cap:github:${key}`);
  }

  // FIFO: all age bands before extra pages, then one page per saturated search per round.
  let upper = at;
  for (const [days, stars] of WINDOWS) {
    const lower = at - days * DAY;
    const query = `is:public created:${iso(lower + 1000)}..${iso(upper)} stars:>=${stars}`;
    queue.push({ key: `age${days}`, feed: 'all:all', query, page: 1 });
    upper = lower;
  }
  for (const { key, query, data } of feeds) consume({ key, query, feed: key, page: 1 }, data);
  while (queue.length && !blocked && calls.search < budget) {
    const job = queue.shift();
    calls.search++;
    try {
      const data = await search({ q: job.query, page: job.page, per_page: 100, sort: 'stars', order: 'desc' });
      consume(job, data);
    } catch (error) {
      failure(error, `${job.key}:${job.page}`);
    }
  }
  for (const job of queue) issues.push(`${job.retry ? 'error:incomplete' : 'cap:search'}:${job.key}:${job.page}`);
  for (const { id, name } of tracked) {
    if (blocked) break;
    if (found.has(id)) continue;
    if (calls.lookup >= trackLimit) {
      issues.push('cap:lookup');
      break;
    }
    calls.lookup++;
    try {
      const raw = await lookup(name);
      if (raw.id !== id || raw.private !== false) issues.push(`error:unavailable:${id}`);
      else add(raw, 'all:all');
    } catch (error) {
      if (error.status === 404 || error.status === 410) issues.push(`error:unavailable:${id}`);
      else failure(error, `lookup:${id}`);
    }
  }
  return { items: [...found.values()], calls, issues };
}
