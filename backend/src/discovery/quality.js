function promotion(raw) {
  const text = raw.description?.trim().toLowerCase().replace(/\s+/g, ' ');
  if (text?.length >= 24 && /\b(download|free|unlock|giveaway|install now|click here)\b|https?:\/\//.test(text)) return text;
  return null;
}

function evaluate(raw, verdict, commits, ruleVersion, repeated) {
  if (verdict?.verdict === 'malicious' || Number(verdict?.cluster_hidden) === 1) {
    return { state: 'hidden', reasons: ['existing_block'] };
  }
  const reasons = [];
  if (verdict?.verdict !== 'clean') reasons.push('unverified');
  else if (Number(verdict.rule_version) !== ruleVersion || !verdict.repo_pushed_at || !raw.pushed_at ||
    +new Date(verdict.repo_pushed_at) !== Date.parse(raw.pushed_at)) reasons.push('stale');
  if (Number(verdict?.release_lure) > 0) reasons.push('release_lure');
  const pending = reasons.length > 0;
  if (repeated) reasons.push('repeated_promotion');
  const empty = raw.size === 0 || (raw.language === null && raw.size <= 100);
  if (empty) reasons.push('thin_source');
  else if (raw.language && raw.size > 0) reasons.push('source_present');
  const starsOnly = raw.stargazers_count >= 100 && raw.forks_count === 0 && raw.open_issues_count === 0;
  if (starsOnly) reasons.push('stars_only');
  if (commits) {
    const authors = new Set(commits.map(c => c.author?.login).filter(Boolean));
    if (commits.length <= 1) reasons.push('sparse_history');
    if (authors.size > 1) reasons.push('multiple_authors');
  } else if (empty && starsOnly) {
    reasons.push('history_unavailable');
  }
  if (raw.description) {
    const terms = [raw.name, raw.language, ...(raw.topics ?? [])].filter(s => s?.length >= 3);
    if (terms.length) {
      const text = raw.description.toLowerCase();
      reasons.push(terms.some(term => text.includes(term.toLowerCase())) ? 'text_match' : 'weak_text_match');
    }
  }
  const suspicious = (repeated && (empty || reasons.includes('weak_text_match'))) ||
    (empty && starsOnly && (!commits || commits.length <= 1));
  return { state: pending || suspicious ? 'review' : 'eligible', reasons };
}

export function assess(items, verdicts, activity, ruleVersion) {
  const owners = new Map();
  for (const { raw } of items) {
    const text = promotion(raw);
    if (!text || !raw.owner?.login) continue;
    if (!owners.has(text)) owners.set(text, new Set());
    owners.get(text).add(raw.owner.login.toLowerCase());
  }
  const results = new Map();
  for (const { raw } of items) {
    const repeated = owners.get(promotion(raw))?.size > 1;
    results.set(raw.id, evaluate(raw, verdicts.get(raw.id), activity.get(raw.id), ruleVersion, repeated));
  }
  return results;
}
