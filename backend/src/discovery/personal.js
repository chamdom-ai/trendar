import { pool } from '../config/db.js';
import { MALICIOUS_FILTER } from '../models/security.model.js';
import { risingRepos } from '../models/repo.model.js';
import { publicRisingConfig } from '../utils/limits.js';
import { RISING_NOTIFY_LIMIT } from '../services/webhook-rising.js';
import { analyze } from './signal.js';

// Match sets and the simulated shortlist live only for the duration of one user's run.
export async function comparePersonal(userId, matches, { db = pool, baseline = risingRepos, now = Date.now } = {}) {
  const at = now();
  const previous = await baseline(userId, { config: { ...publicRisingConfig(), limit: RISING_NOTIFY_LIMIT }, now: new Date(at) });
  const oldIds = new Set(previous.map(row => Number(row.github_id)));
  if (oldIds.size) {
    const [sent] = await db.query(
      'SELECT github_id FROM webhook_notified_repos WHERE user_id = ? AND github_id IN (?)', [userId, [...oldIds]]);
    for (const row of sent) oldIds.delete(Number(row.github_id));
  }
  if (!matches.size) return { matches: 0, multi: 0, baseline: oldIds.size, proposed: 0, overlap: 0, movers: 0 };
  const [points] = await db.query(
    `SELECT r.github_id, r.github_created_at, s.stars, s.forks, s.open_issues, s.captured_at,
            n.github_id IS NOT NULL AS notified
       FROM repos r JOIN repo_snapshots s ON s.repo_id = r.id
       LEFT JOIN webhook_notified_repos n ON n.user_id = r.user_id AND n.github_id = r.github_id
      WHERE r.user_id = ? AND r.github_id IN (?) AND ${MALICIOUS_FILTER('r')}
        AND s.captured_at >= DATE_SUB(NOW(), INTERVAL 8 DAY)
      ORDER BY r.id, s.captured_at, s.id`, [userId, [...matches.keys()]]);
  const rows = new Map();
  const notified = new Set();
  for (const point of points) {
    const id = Number(point.github_id);
    if (!point.github_created_at) continue;
    if (!rows.has(id)) {
      rows.set(id, { id, name: String(id), created: +new Date(point.github_created_at),
        matchCount: matches.get(id).size, feeds: [], points: [], quality: { state: 'eligible', reasons: [] } });
      if (point.notified) notified.add(id);
    }
    const history = rows.get(id).points;
    const at = +new Date(point.captured_at);
    if (history.at(-1)?.at === at) history.pop();
    history.push({ at, stars: Number(point.stars), forks: Number(point.forks), issues: Number(point.open_issues) });
  }
  const { ranked, movers } = analyze([...rows.values()], at);
  const proposed = ranked.slice(0, RISING_NOTIFY_LIMIT).filter(row => !notified.has(row.id));
  return {
    matches: matches.size,
    multi: [...matches.values()].filter(group => group.size > 1).length,
    baseline: oldIds.size,
    proposed: proposed.length,
    overlap: proposed.filter(row => oldIds.has(row.id)).length,
    movers: movers.length,
  };
}
