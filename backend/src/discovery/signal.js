const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function interval(points, end, hours, tolerance) {
  const target = end.at - hours * HOUR;
  let start;
  for (const point of points) {
    const distance = Math.abs(point.at - target);
    if (distance <= tolerance * HOUR && (!start || distance < Math.abs(start.at - target))) start = point;
  }
  if (!start) return null;
  const span = end.at - start.at;
  const delta = end.stars - start.stars;
  const rate = delta * DAY / span;
  return { start, delta, rate, growth: rate / Math.max(start.stars, 1) };
}

function classify(row, points, end) {
  const age = end.at - row.created;
  const day = interval(points, end, 24, 4);
  const recent = interval(points, end, 6, 2);
  const prior = recent && interval(points, recent.start, 6, 2);
  const yesterday = day && interval(points, day.start, 24, 4);
  const before = yesterday && interval(points, yesterday.start, 24, 4);
  const partial = !day && interval(points, end, 8, 4);
  const estimate = age <= DAY ? end.stars * DAY / Math.max(age, DAY / 2)
    : partial ? partial.delta * DAY / Math.max(end.at - partial.start.at, DAY / 2) : null;
  const rate24 = day?.rate ?? estimate;
  const growth24 = day?.growth ?? (age > DAY && partial ? estimate / Math.max(partial.start.stars, 1) : null);
  const confidence = day ? 'measured' : estimate != null ? 'estimated' : 'insufficient';
  const acceleration = prior ? recent.rate / Math.max(4, prior.rate) : null;
  const tags = [];
  if (age <= DAY && end.stars >= 5) tags.push('newborn');
  if (prior && recent.delta >= 30 && acceleration >= 2) tags.push('burst');
  if (age <= 15 * DAY && rate24 >= 100 && (growth24 >= 0.1 || rate24 >= 500 || (!day && age <= DAY))) tags.push('rising');
  if (before && Math.min(day.rate, yesterday.rate, before.rate) >= 20) tags.push('steady');
  if (age > 15 * DAY && before && day.rate >= 100 && day.rate >= yesterday.rate + before.rate) tags.push('revival');
  if (day) {
    const forks = end.forks - day.start.forks;
    if (end.stars < 500 && day.rate >= 30 && growth24 >= 0.2 && forks > 0) tags.push('gem');
    if (forks >= 5 || (forks >= 2 && end.issues - day.start.issues >= 3)) tags.push('developer');
  }
  const boost = acceleration == null ? 1 : Math.min(1.5, Math.max(0.75, 1 + (acceleration - 1) / 4));
  const volume = Math.max(0, rate24 ?? 0, tags.includes('burst') ? recent.delta : 0);
  const relevance = 1 + 0.1 * Math.min(3, (row.matchCount ?? 1) - 1);
  const score = Math.log1p(volume) * (1 + Math.min(1, Math.max(0, growth24 ?? 0))) * boost * (day ? 1 : 0.65) * relevance;
  const { id, name, feeds, quality } = row;
  return { id, name, stars: end.stars, score, rate24, growth24, confidence, tags, feeds, quality };
}

function top(rows) {
  return rows.sort((a, b) => b.score - a.score || a.id - b.id).slice(0, 50);
}

export function analyze(rows, now) {
  const ranked = [], review = [], movers = [];
  const totals = new Map();
  for (const row of rows) {
    if (row.quality.state === 'hidden' || !Number.isFinite(row.created)) continue;
    const points = row.points.filter(p => p.at >= row.created).sort((a, b) => a.at - b.at);
    const end = points.at(-1);
    if (!end || end.at > now || now - end.at > 13 * HOUR) continue;
    const item = classify(row, points, end);
    if (row.quality.state === 'review') {
      if (item.tags.length) review.push(item);
      continue;
    }
    if (item.tags.length) ranked.push(item);
    const previous = points.at(-2);
    if (previous && end.stars >= 1000 && end.stars > previous.stars && previous.stars > 0) {
      const span = end.at - previous.at;
      if (span >= HOUR && span <= 36 * HOUR) {
        movers.push({ id: row.id, growth24: (end.stars - previous.stars) / previous.stars * DAY / span });
      }
    }
    if (item.confidence !== 'measured' || item.rate24 <= 0) continue;
    for (const feed of new Set(row.feeds)) {
      if (feed === 'all:all') continue;
      const sector = totals.get(feed) ?? { feed, count: 0, rate24: 0 };
      sector.count++;
      sector.rate24 += item.rate24;
      totals.set(feed, sector);
    }
  }
  const sectors = [...totals.values()].filter(s => s.count >= 3)
    .sort((a, b) => b.rate24 - a.rate24 || a.feed.localeCompare(b.feed));
  movers.sort((a, b) => b.growth24 - a.growth24 || a.id - b.id);
  return { ranked: top(ranked), review: top(review), movers: movers.slice(0, 10), sectors };
}
