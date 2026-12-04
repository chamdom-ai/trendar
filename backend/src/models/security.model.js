import { pool } from '../config/db.js';

// 판정은 github_id 기준이라 대시보드(repos)와 공개 풀(public_repos)이 같은 결과를 공유한다(D-007).
// README 판정 malicious와 파생 숨김 표시(cluster_hidden — 배포형 캠페인 군집 D-014, 릴리스 미끼 묶음 D-018, 신생 계정 보류 D-019)를 조회에서만 뺀다.
export function MALICIOUS_FILTER(alias) {
  return `NOT EXISTS (SELECT 1 FROM repo_security_verdicts v WHERE v.github_id = ${alias}.github_id AND (v.verdict = 'malicious' OR v.cluster_hidden = 1))`;
}

export async function findVerdicts(githubIds) {
  if (!githubIds.length) return new Map();
  const [rows] = await pool.query(
    `SELECT github_id, verdict, rule_version, repo_pushed_at FROM repo_security_verdicts
      WHERE github_id IN (${githubIds.map(() => '?').join(', ')})`,
    githubIds.map(Number)
  );
  return new Map(rows.map((row) => [Number(row.github_id), row]));
}

// release_lure 저장 값(D-019): 0 릴리스 미끼 아님 · 1 소스 없는 릴리스 미끼(K1·K2·보류 대상) · 2 language가 있는 100KB 이하 릴리스 미끼(K1에만 참여).
const RELEASE_LURE_SOURCELESS = 1;
const RELEASE_LURE_SMALL = 2;

export async function upsertVerdict({
  github_id, verdict, rule_version, evidence, repo_pushed_at, scanned_at, owner_login = null, text_key = null, skeleton_key = null, lure = false,
  release_lure = false, sourceless = false, owner_created_at = null, repo_created_at = null,
}) {
  // unknown은 조회 실패 기록이라 다른 수집이 먼저 저장한 판정을 덮지 않는다(D-008, 동시 수집 경쟁 포함).
  if (verdict === 'unknown') {
    await pool.query(
      `INSERT IGNORE INTO repo_security_verdicts (github_id, verdict, rule_version, evidence, repo_pushed_at, scanned_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [Number(github_id), verdict, rule_version, evidence, repo_pushed_at, scanned_at]
    );
    return;
  }
  // cluster_hidden은 refreshClusters만 바꾼다.
  await pool.query(
    `INSERT INTO repo_security_verdicts
       (github_id, verdict, rule_version, evidence, repo_pushed_at, scanned_at, owner_login, text_key, skeleton_key, lure,
        release_lure, owner_created_at, repo_created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE verdict = VALUES(verdict), rule_version = VALUES(rule_version), evidence = VALUES(evidence),
       repo_pushed_at = VALUES(repo_pushed_at), scanned_at = VALUES(scanned_at), owner_login = VALUES(owner_login),
       text_key = VALUES(text_key), skeleton_key = VALUES(skeleton_key), lure = VALUES(lure),
       release_lure = VALUES(release_lure), owner_created_at = VALUES(owner_created_at), repo_created_at = VALUES(repo_created_at)`,
    [
      Number(github_id), verdict, rule_version, evidence, repo_pushed_at, scanned_at, owner_login, text_key, skeleton_key, lure ? 1 : 0,
      release_lure ? (sourceless ? RELEASE_LURE_SOURCELESS : RELEASE_LURE_SMALL) : 0, owner_created_at, repo_created_at,
    ]
  );
}

// 군집(D-014·D-015): 미끼 표시가 있는 판정 중 같은 본문 키나 골격 키를 서로 다른 소유자 3명 이상이 쓰면 표시한다.
// 릴리스 미끼 묶음(D-018·D-019): 릴리스 미끼 판정마다, 자기 소유자 계정 생성 시각(K1) 또는 저장소 생성 시각(K2)의 앞뒤 10분 안에
// 같은 시각 값을 가진 릴리스 미끼 판정의 소유자가 자신을 포함해 3명 이상이면 표시한다. 창은 저장소마다 따로 세고 이어 붙이지 않는다.
// K1은 릴리스 미끼 두 종류를 모두 세고, K2는 소스 없는 릴리스 미끼끼리만 센다(전체로 넓히면 생성 시각이 우연히 겹친 정상 저장소가 묶였다).
// 보류(D-019): 소스 없는 릴리스 미끼는 소유자 계정이 계산 시점 기준 90일 이내인 동안 표시한다. 악성으로 확인했다는 뜻이 아니라 verdict는 그대로다.
// 저장된 판정 전체에서 매번 다시 계산해 조건이 사라지면 표시도 풀린다. 표시가 바뀌는 행만 쓴다.
const CLUSTER_MIN_OWNERS = 3;
const RELEASE_CLUSTER_WINDOW_MINUTES = 10;
const HOLD_ACCOUNT_DAYS = 90;

const releaseCluster = (column, alias, level) => `
     LEFT JOIN (SELECT a.github_id FROM repo_security_verdicts a
                JOIN repo_security_verdicts b ON b.release_lure ${level}
                 AND b.${column} BETWEEN a.${column} - INTERVAL ? MINUTE AND a.${column} + INTERVAL ? MINUTE
                WHERE a.release_lure ${level} AND a.${column} IS NOT NULL
                GROUP BY a.github_id HAVING COUNT(DISTINCT b.owner_login) >= ?) ${alias} ON ${alias}.github_id = v.github_id`;

// 모든 항이 0 또는 1이어야 한다. NULL이 섞이면 아래 WHERE 비교가 NULL이 되어 이전 표시가 남는다.
const CLUSTER_HIDDEN = `((v.lure = 1 AND (t.k IS NOT NULL OR s.k IS NOT NULL)) OR ro.github_id IS NOT NULL OR rr.github_id IS NOT NULL
       OR (v.release_lure = ${RELEASE_LURE_SOURCELESS} AND v.owner_created_at IS NOT NULL AND v.owner_created_at >= ? - INTERVAL ? DAY))`;

export async function refreshClusters(now = new Date()) {
  const window = [RELEASE_CLUSTER_WINDOW_MINUTES, RELEASE_CLUSTER_WINDOW_MINUTES, CLUSTER_MIN_OWNERS];
  const hold = [now, HOLD_ACCOUNT_DAYS];
  await pool.query(
    `UPDATE repo_security_verdicts v
     LEFT JOIN (SELECT text_key AS k FROM repo_security_verdicts WHERE lure = 1 AND text_key IS NOT NULL
                GROUP BY text_key HAVING COUNT(DISTINCT owner_login) >= ?) t ON t.k = v.text_key
     LEFT JOIN (SELECT skeleton_key AS k FROM repo_security_verdicts WHERE lure = 1 AND skeleton_key IS NOT NULL
                GROUP BY skeleton_key HAVING COUNT(DISTINCT owner_login) >= ?) s ON s.k = v.skeleton_key${releaseCluster('owner_created_at', 'ro', '> 0')}${releaseCluster('repo_created_at', 'rr', `= ${RELEASE_LURE_SOURCELESS}`)}
     SET v.cluster_hidden = ${CLUSTER_HIDDEN}
     WHERE v.cluster_hidden <> ${CLUSTER_HIDDEN}`,
    [CLUSTER_MIN_OWNERS, CLUSTER_MIN_OWNERS, ...window, ...window, ...hold, ...hold]
  );
  const [[row]] = await pool.query('SELECT COUNT(*) AS n FROM repo_security_verdicts WHERE cluster_hidden = 1');
  return Number(row.n);
}
