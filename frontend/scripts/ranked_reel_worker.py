"""순위 릴스 단발 작업자 (IF-03).

Windows 작업 스케줄러의 단발 실행(6시간 주기, start-when-available, 중복 실행 금지)을 전제로 한다.
- GET  /api/reel-queue/worker/snapshot → 최신 순위·알려진 ID·재검증 대상({id, commit, digest}) 조회
- POST /api/reel-queue/worker/recheck  → 비용 없는 보안·자격 재점검 결과 제출
- POST /api/reel-queue/worker/drafts   → 조립 완료 산출물({record, report, video, poster}) 업로드

비용 정책(기본 비활성, 자동 결제·충전 없음):
- --allow-billing(또는 REEL_BILLING_ENABLED=1)이 없으면 유료 제작기(reel_make.py draft)를 호출하지 않는다.
- 운영자가 확인한 선불 한도(--prepaid-confirmed + --prepaid-balance-usd), 일일 비용 상한(--daily-cost-cap-usd),
  한 편 최악 비용(--max-reel-cost-usd), 서울 날짜별 일일 슬롯 상한(--daily-slot-limit)을 모두 확인하고
  로컬 SQLite 원장에 트랜잭션으로 사전 예약할 수 있을 때만 제작을 시작한다.
- 실패하거나 중단된 호출도 슬롯과 비용을 소비하며, 외부 호출 중 중단된 항목은 자동 재호출하지 않는다.
- 조립이 끝난 뒤 업로드만 중단된 항목은 기록된 SHA-256/digest와 일치하는 동일 바이트만 재전송한다.
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import hashlib
import json
import math
import os
import re
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SEOUL_TZ = dt.timezone(dt.timedelta(hours=9))
MAX_UPLOAD_BYTES = 16 * 1024 * 1024
OID_RE = re.compile(r'^[0-9a-f]{40}$')
EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
LOOPBACK_HOSTS = {'localhost', '127.0.0.1', '::1'}
DEFAULT_DB = ROOT / '.reel-work' / 'ranked-worker.sqlite3'
DEFAULT_WORK = ROOT / '.reel-work'
DEFAULT_CONTENT = ROOT / 'frontend' / 'src' / 'reels' / 'content'
DEFAULT_EVIDENCE_SCRIPT = ROOT / 'backend' / 'scripts' / 'ranked-reel-evidence.mjs'
DEFAULT_REEL_MAKE_SCRIPT = HERE / 'reel_make.py'


class WorkerError(Exception):
    """작업자 실행 중단 오류."""


class RedirectBlockedError(WorkerError):
    """리다이렉트 응답이 차단됨."""


class UploadHttpError(WorkerError):
    """HTTP 요청 실패."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def utc_now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def iso_utc(when: dt.datetime) -> str:
    return when.astimezone(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def seoul_date_of(when: dt.datetime) -> str:
    return when.astimezone(SEOUL_TZ).strftime('%Y-%m-%d')


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def bundle_digest(files_sha256: dict[str, str]) -> str:
    canonical = json.dumps(files_sha256, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return sha256_bytes(canonical)


def validate_api_base(raw_url: str) -> str:
    """API 기본 주소를 검증한다. 비로컬은 HTTPS만 허용하고 자격 증명이 포함된 URL은 거부한다."""
    if not isinstance(raw_url, str) or not raw_url.strip():
        raise WorkerError('API 주소(--api-base 또는 REEL_API_BASE)가 필요합니다.')
    parsed = urllib.parse.urlparse(raw_url.strip())
    if parsed.username or parsed.password:
        raise WorkerError('API 주소에 자격 증명을 포함할 수 없습니다.')
    host = (parsed.hostname or '').lower()
    if not host:
        raise WorkerError('API 주소에 호스트가 없습니다.')
    is_loopback = host in LOOPBACK_HOSTS
    if parsed.scheme == 'http':
        if not is_loopback:
            raise WorkerError('비로컬 API 주소는 https://만 허용합니다.')
    elif parsed.scheme != 'https':
        raise WorkerError(f'허용되지 않은 URL 스킴입니다: {parsed.scheme}')
    base = raw_url.strip().rstrip('/')
    if not base.endswith('/api/reel-queue'):
        base = f'{base}/api/reel-queue'
    return base


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        raise RedirectBlockedError(f'리다이렉트({code})는 보안상 금지되어 있습니다.')


class WorkerHttpClient:
    """IF-02 전용 HTTP 클라이언트(리다이렉트 금지, 토큰 로그 금지)."""

    def __init__(self, api_base: str, token: str, timeout: int = 30) -> None:
        self.base = validate_api_base(api_base)
        if not isinstance(token, str) or not token.strip():
            raise WorkerError('REEL_WORKER_TOKEN이 비어 있습니다.')
        self._token = token.strip()
        self.timeout = timeout
        self._opener = urllib.request.build_opener(_NoRedirectHandler())

    def _scrub(self, text: str) -> str:
        return text.replace(self._token, '***') if self._token else text

    def _request(self, method: str, path: str, body_bytes: bytes | None = None) -> tuple[int, bytes]:
        url = f'{self.base}{path}'
        headers = {
            'Authorization': f'Bearer {self._token}',
            'Accept': 'application/json',
        }
        if body_bytes is not None:
            headers['Content-Type'] = 'application/json'
        req = urllib.request.Request(url, data=body_bytes, headers=headers, method=method)
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                return int(resp.status), resp.read()
        except RedirectBlockedError:
            raise
        except urllib.error.HTTPError as err:
            detail = ''
            try:
                detail = err.read().decode('utf-8', errors='replace')[:300]
            except Exception:
                detail = str(err.reason)
            if 300 <= err.code < 400:
                raise RedirectBlockedError(f'리다이렉트({err.code})는 보안상 금지되어 있습니다.') from None
            raise UploadHttpError(int(err.code), f'HTTP {err.code} ({path}): {self._scrub(detail)}') from None
        except urllib.error.URLError as err:
            raise WorkerError(f'네트워크 오류({path}): {self._scrub(str(err.reason))}') from None

    def fetch_snapshot(self) -> dict[str, Any] | None:
        status, raw = self._request('GET', '/worker/snapshot')
        if status == 204 or not raw.strip():
            return None
        try:
            data = json.loads(raw.decode('utf-8'))
        except (ValueError, UnicodeDecodeError) as err:
            raise WorkerError(f'스냅샷 JSON 해석 실패: {err}') from None
        if not isinstance(data, dict) or not isinstance(data.get('at'), str) or not isinstance(data.get('rows'), list):
            raise WorkerError('스냅샷 응답 형식이 올바르지 않습니다.')
        return data

    def upload_draft(self, payload: dict[str, Any]) -> dict[str, Any]:
        encoded = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        if len(encoded) > MAX_UPLOAD_BYTES:
            raise WorkerError(f'업로드 요청 크기({len(encoded)}B)가 16MiB 상한을 넘습니다.')
        status, raw = self._request('POST', '/worker/drafts', encoded)
        if not raw.strip():
            return {'status': status}
        try:
            return json.loads(raw.decode('utf-8'))
        except ValueError:
            return {'status': status}

    def post_recheck(self, item: dict[str, Any]) -> dict[str, Any]:
        body = {
            'id': int(item['id']),
            'commit': str(item['commit']),
            'digest': str(item['digest']),
            'eligible': bool(item['eligible']),
        }
        encoded = json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        status, raw = self._request('POST', '/worker/recheck', encoded)
        if not raw.strip():
            return {'status': status}
        try:
            return json.loads(raw.decode('utf-8'))
        except ValueError:
            return {'status': status}


@dataclass(frozen=True)
class CostPolicy:
    """유료 제작 비용 정책. 기본 비활성, 자동 결제·충전 없음."""

    allow_billing: bool = False
    prepaid_confirmed: bool = False
    prepaid_balance_usd: float | None = None
    daily_cost_cap_usd: float | None = None
    max_reel_cost_usd: float | None = None
    daily_slot_limit: int = 3

    def block_reason(self) -> str | None:
        if not self.allow_billing:
            return '비용 정책이 기본 비활성 상태입니다(--allow-billing 필요, 자동 결제·충전 없음).'
        if not self.prepaid_confirmed:
            return '운영자 선불 한도 확인(--prepaid-confirmed)이 없어 유료 호출을 중지합니다.'
        if self.prepaid_balance_usd is None or not math.isfinite(self.prepaid_balance_usd) or self.prepaid_balance_usd < 0:
            return '선불 잔액(--prepaid-balance-usd)을 확인할 수 없어 유료 호출을 중지합니다.'
        if self.daily_cost_cap_usd is None or not math.isfinite(self.daily_cost_cap_usd) or self.daily_cost_cap_usd <= 0:
            return '일일 비용 상한(--daily-cost-cap-usd)을 확인할 수 없어 유료 호출을 중지합니다.'
        if self.max_reel_cost_usd is None or not math.isfinite(self.max_reel_cost_usd) or self.max_reel_cost_usd <= 0:
            return '한 편 최악 비용(--max-reel-cost-usd)을 확인할 수 없어 유료 호출을 중지합니다.'
        if type(self.daily_slot_limit) is not int or not 1 <= self.daily_slot_limit <= 3:
            return '일일 시작 슬롯 상한(--daily-slot-limit)은 1~3이어야 합니다.'
        if self.max_reel_cost_usd > self.daily_cost_cap_usd:
            return '한 편 최악 비용이 일일 비용 상한을 초과합니다.'
        if self.max_reel_cost_usd > self.prepaid_balance_usd:
            return '한 편 최악 비용이 확인된 선불 한도를 초과합니다.'
        return None


class WorkerLedger:
    """Windows 단일 운영자 PC용 로컬 SQLite 원장."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA busy_timeout = 15000')
        conn.execute('PRAGMA foreign_keys = ON')
        return conn

    def _begin_immediate(self, conn: sqlite3.Connection) -> None:
        for attempt in range(40):
            try:
                conn.execute('BEGIN IMMEDIATE')
                return
            except sqlite3.OperationalError as err:
                if 'locked' not in str(err).lower() and 'busy' not in str(err).lower():
                    raise
                if attempt == 39:
                    raise
                time.sleep(0.025)

    def _init_schema(self) -> None:
        conn = self._connect()
        try:
            conn.execute('PRAGMA journal_mode = WAL')
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS observed_snapshots (
                    snapshot_at TEXT PRIMARY KEY,
                    observed_at TEXT NOT NULL,
                    top_ids_json TEXT NOT NULL,
                    rows_json TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS baseline_members (repo_id INTEGER PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS dedupe_ledger (
                    repo_id INTEGER PRIMARY KEY,
                    full_name TEXT NOT NULL,
                    tree_oid TEXT,
                    commit_oid TEXT,
                    reel_id TEXT NOT NULL,
                    status TEXT NOT NULL,
                    digest TEXT,
                    files_sha256_json TEXT,
                    seoul_date TEXT NOT NULL,
                    reserved_cost_usd REAL NOT NULL DEFAULT 0,
                    work_dir TEXT,
                    last_error TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_dedupe_tree_oid
                    ON dedupe_ledger(tree_oid)
                    WHERE tree_oid IS NOT NULL;
                CREATE TABLE IF NOT EXISTS daily_slots (
                    slot_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    seoul_date TEXT NOT NULL,
                    repo_id INTEGER NOT NULL,
                    reserved_cost_usd REAL NOT NULL,
                    status TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_daily_slots_date ON daily_slots(seoul_date);
                CREATE TABLE IF NOT EXISTS candidate_queue (
                    repo_id INTEGER PRIMARY KEY,
                    full_name TEXT NOT NULL,
                    commit_oid TEXT NOT NULL,
                    tree_oid TEXT NOT NULL,
                    rank INTEGER NOT NULL,
                    snapshot_at TEXT NOT NULL,
                    queued_at TEXT NOT NULL,
                    status TEXT NOT NULL
                );
                """
            )
        finally:
            conn.close()

    def latest_snapshot_at(self) -> str | None:
        conn = self._connect()
        try:
            row = conn.execute('SELECT MAX(snapshot_at) AS latest FROM observed_snapshots').fetchone()
            return row['latest'] if row and row['latest'] else None
        finally:
            conn.close()

    def record_snapshot(self, snapshot_at: str, rows: list[dict[str, Any]], now: dt.datetime,
                        server_baseline: list[int] | None = None) -> bool:
        """최신 성공 스냅샷만 기록한다. 과거 시각 스냅샷이면 False."""
        conn = self._connect()
        try:
            self._begin_immediate(conn)
            row = conn.execute('SELECT MAX(snapshot_at) AS latest FROM observed_snapshots').fetchone()
            latest = row['latest'] if row else None
            if latest and snapshot_at < latest:
                conn.execute('ROLLBACK')
                return False
            has_server_baseline = conn.execute('PRAGMA user_version').fetchone()[0] == 1
            if has_server_baseline and server_baseline is None:
                raise WorkerError('이전에 관측한 서버 기준선 계약이 누락되었습니다.')
            top_ids = [int(r['id']) for r in rows if isinstance(r, dict) and isinstance(r.get('id'), int)]
            if latest is None:
                conn.executemany('INSERT INTO baseline_members VALUES (?)', ((i,) for i in top_ids))
            elif latest == snapshot_at:
                previous = conn.execute('SELECT rows_json FROM observed_snapshots WHERE snapshot_at=?', (latest,)).fetchone()
                if json.loads(previous['rows_json']) != rows:
                    raise WorkerError('같은 시각의 순위 성공본이 바뀌었습니다.')
            else:
                conn.execute('DELETE FROM baseline_members WHERE repo_id NOT IN (SELECT value FROM json_each(?))', (json.dumps(top_ids),))
            if server_baseline is not None:
                if not has_server_baseline:
                    conn.execute('PRAGMA user_version = 1')
                # These IDs are excluded by the server until an observed exit, even if the PC misses it.
                conn.execute('DELETE FROM baseline_members WHERE repo_id IN (SELECT value FROM json_each(?))',
                             (json.dumps(server_baseline),))
            conn.execute(
                """
                INSERT INTO observed_snapshots(snapshot_at, observed_at, top_ids_json, rows_json)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(snapshot_at) DO UPDATE SET observed_at = excluded.observed_at
                """,
                (snapshot_at, iso_utc(now), json.dumps(top_ids), json.dumps(rows, ensure_ascii=False)),
            )
            conn.execute('COMMIT')
            return True
        except Exception:
            if conn.in_transaction:
                conn.execute('ROLLBACK')
            raise
        finally:
            conn.close()

    def baseline_members(self) -> set[int]:
        conn = self._connect()
        try:
            return {r[0] for r in conn.execute('SELECT repo_id FROM baseline_members')}
        finally:
            conn.close()

    def known_dedupe(self) -> tuple[set[int], set[str]]:
        conn = self._connect()
        try:
            rows = conn.execute('SELECT repo_id, tree_oid FROM dedupe_ledger').fetchall()
            ids = {int(r['repo_id']) for r in rows}
            trees = {str(r['tree_oid']) for r in rows if r['tree_oid']}
            return ids, trees
        finally:
            conn.close()

    def replace_queue(self, snapshot_at: str, candidates: list[dict[str, Any]], now: dt.datetime) -> None:
        conn = self._connect()
        try:
            self._begin_immediate(conn)
            conn.execute("UPDATE candidate_queue SET status = 'dropped' WHERE status = 'pending'")
            ts = iso_utc(now)
            for c in candidates:
                conn.execute(
                    """
                    INSERT INTO candidate_queue(repo_id, full_name, commit_oid, tree_oid, rank, snapshot_at, queued_at, status)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
                    ON CONFLICT(repo_id) DO UPDATE SET
                        full_name = excluded.full_name,
                        commit_oid = excluded.commit_oid,
                        tree_oid = excluded.tree_oid,
                        rank = excluded.rank,
                        snapshot_at = excluded.snapshot_at,
                        queued_at = excluded.queued_at,
                        status = 'pending'
                    """,
                    (int(c['id']), c['fullName'], c['commit'], c['tree'], int(c['rank']), snapshot_at, ts),
                )
            conn.execute('COMMIT')
        except Exception:
            if conn.in_transaction:
                conn.execute('ROLLBACK')
            raise
        finally:
            conn.close()

    def reconcile_interrupted(self, now: dt.datetime) -> list[int]:
        """외부 유료 호출 중 중단된 항목을 interrupted로 표시한다(자동 재호출 금지)."""
        conn = self._connect()
        try:
            self._begin_immediate(conn)
            rows = conn.execute(
                "SELECT repo_id FROM dedupe_ledger WHERE status IN ('reserved', 'making')"
            ).fetchall()
            interrupted_ids = [int(r['repo_id']) for r in rows]
            if interrupted_ids:
                ts = iso_utc(now)
                reason = '이전 실행이 외부 제작 호출 중 중단되어 재호출하지 않음(수동 확인 필요)'
                conn.executemany(
                    "UPDATE dedupe_ledger SET status = 'interrupted', last_error = ?, updated_at = ? WHERE repo_id = ?",
                    [(reason, ts, rid) for rid in interrupted_ids],
                )
                conn.executemany(
                    "UPDATE daily_slots SET status = 'interrupted', updated_at = ? WHERE repo_id = ? AND status = 'reserved'",
                    [(ts, rid) for rid in interrupted_ids],
                )
            conn.execute('COMMIT')
            return interrupted_ids
        except Exception:
            if conn.in_transaction:
                conn.execute('ROLLBACK')
            raise
        finally:
            conn.close()

    def pending_uploads(self) -> list[dict[str, Any]]:
        conn = self._connect()
        try:
            rows = conn.execute(
                """
                SELECT repo_id, full_name, commit_oid, reel_id, status, digest, files_sha256_json, work_dir
                FROM dedupe_ledger
                WHERE status IN ('assembled', 'uploading', 'upload_failed')
                  AND digest IS NOT NULL
                  AND files_sha256_json IS NOT NULL
                ORDER BY created_at ASC
                """
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def reserve_draft_slot(
        self,
        *,
        repo_id: int,
        full_name: str,
        commit_oid: str,
        tree_oid: str | None,
        work_dir: Path,
        policy: CostPolicy,
        now: dt.datetime,
    ) -> tuple[bool, str, int | None]:
        """서울 날짜 슬롯·비용·영구 중복을 단일 BEGIN IMMEDIATE 트랜잭션으로 원자적 예약한다."""
        blocked = policy.block_reason()
        if blocked:
            return False, blocked, None
        assert policy.max_reel_cost_usd is not None
        assert policy.daily_cost_cap_usd is not None
        assert policy.prepaid_balance_usd is not None

        seoul_day = seoul_date_of(now)
        ts = iso_utc(now)
        norm_tree = tree_oid.lower() if isinstance(tree_oid, str) and OID_RE.fullmatch(tree_oid.lower()) and tree_oid.lower() != EMPTY_TREE else None
        reel_id = f'ranked-{repo_id}'

        conn = self._connect()
        try:
            self._begin_immediate(conn)
            if conn.execute('SELECT 1 FROM dedupe_ledger WHERE repo_id = ?', (repo_id,)).fetchone():
                conn.execute('ROLLBACK')
                return False, 'duplicate_repo_id', None
            if norm_tree and conn.execute('SELECT 1 FROM dedupe_ledger WHERE tree_oid = ?', (norm_tree,)).fetchone():
                conn.execute('ROLLBACK')
                return False, 'duplicate_tree', None

            day_row = conn.execute(
                'SELECT COUNT(*) AS cnt, COALESCE(SUM(reserved_cost_usd), 0.0) AS spent FROM daily_slots WHERE seoul_date = ?',
                (seoul_day,),
            ).fetchone()
            used_slots = int(day_row['cnt'])
            day_spent = float(day_row['spent'])
            if used_slots >= policy.daily_slot_limit:
                conn.execute('ROLLBACK')
                return False, 'daily_slot_limit', None
            if day_spent + policy.max_reel_cost_usd > policy.daily_cost_cap_usd:
                conn.execute('ROLLBACK')
                return False, 'daily_cost_cap', None

            total_row = conn.execute('SELECT COALESCE(SUM(reserved_cost_usd), 0.0) AS spent FROM daily_slots').fetchone()
            total_spent = float(total_row['spent'])
            if total_spent + policy.max_reel_cost_usd > policy.prepaid_balance_usd:
                conn.execute('ROLLBACK')
                return False, 'prepaid_balance_exhausted', None

            cur = conn.execute(
                """
                INSERT INTO daily_slots(seoul_date, repo_id, reserved_cost_usd, status, created_at, updated_at)
                VALUES (?, ?, ?, 'reserved', ?, ?)
                """,
                (seoul_day, repo_id, policy.max_reel_cost_usd, ts, ts),
            )
            slot_id = int(cur.lastrowid)
            conn.execute(
                """
                INSERT INTO dedupe_ledger(
                    repo_id, full_name, tree_oid, commit_oid, reel_id, status,
                    seoul_date, reserved_cost_usd, work_dir, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?)
                """,
                (repo_id, full_name, norm_tree, commit_oid, reel_id, seoul_day, policy.max_reel_cost_usd, str(work_dir), ts, ts),
            )
            conn.execute("UPDATE candidate_queue SET status = 'consumed' WHERE repo_id = ?", (repo_id,))
            conn.execute('COMMIT')
            return True, 'reserved', slot_id
        except sqlite3.IntegrityError:
            if conn.in_transaction:
                conn.execute('ROLLBACK')
            return False, 'duplicate_constraint', None
        except Exception:
            if conn.in_transaction:
                conn.execute('ROLLBACK')
            raise
        finally:
            conn.close()

    def update_state(
        self,
        repo_id: int,
        status: str,
        now: dt.datetime,
        *,
        slot_id: int | None = None,
        slot_status: str | None = None,
        digest: str | None = None,
        files_sha256: dict[str, str] | None = None,
        last_error: str | None = None,
    ) -> None:
        conn = self._connect()
        try:
            self._begin_immediate(conn)
            ts = iso_utc(now)
            conn.execute(
                """
                UPDATE dedupe_ledger
                SET status = ?,
                    digest = COALESCE(?, digest),
                    files_sha256_json = COALESCE(?, files_sha256_json),
                    last_error = ?,
                    updated_at = ?
                WHERE repo_id = ?
                """,
                (
                    status,
                    digest,
                    json.dumps(files_sha256, sort_keys=True) if files_sha256 is not None else None,
                    last_error,
                    ts,
                    repo_id,
                ),
            )
            if slot_id is not None and slot_status is not None:
                conn.execute(
                    'UPDATE daily_slots SET status = ?, updated_at = ? WHERE slot_id = ?',
                    (slot_status, ts, slot_id),
                )
            conn.execute('COMMIT')
        except Exception:
            if conn.in_transaction:
                conn.execute('ROLLBACK')
            raise
        finally:
            conn.close()

    def get_ledger_entry(self, repo_id: int) -> dict[str, Any] | None:
        conn = self._connect()
        try:
            row = conn.execute('SELECT * FROM dedupe_ledger WHERE repo_id = ?', (repo_id,)).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def day_usage(self, seoul_day: str) -> tuple[int, float]:
        conn = self._connect()
        try:
            row = conn.execute(
                'SELECT COUNT(*) AS cnt, COALESCE(SUM(reserved_cost_usd), 0.0) AS spent FROM daily_slots WHERE seoul_date = ?',
                (seoul_day,),
            ).fetchone()
            return int(row['cnt']), float(row['spent'])
        finally:
            conn.close()


def read_manual_content(content_dir: Path) -> tuple[set[int], set[str]]:
    """기존 수동 편(frontend/src/reels/content/*/reel.json)의 저장소 ID와 이름을 읽기 전용으로 수집한다."""
    ids: set[int] = set()
    repos: set[str] = set()
    if not content_dir.is_dir():
        return ids, repos
    for path in content_dir.glob('*/reel.json'):
        try:
            data = json.loads(path.read_text('utf-8'))
        except (OSError, ValueError):
            continue
        repo = data.get('repo') if isinstance(data, dict) else None
        if not isinstance(repo, dict):
            continue
        rid = repo.get('id')
        if isinstance(rid, int) and rid > 0:
            ids.add(rid)
        owner, name = repo.get('owner'), repo.get('name')
        if isinstance(owner, str) and isinstance(name, str) and owner and name:
            repos.add(f'{owner}/{name}'.lower())
    return ids, repos


def load_assembled_bundle(
    work_dir: Path,
    reel_id: str,
    *,
    expected_repo_id: int,
    expected_commit: str,
    expected_digest: str | None = None,
    expected_files_sha256: dict[str, str] | None = None,
) -> tuple[dict[str, Any], str, dict[str, str]]:
    """조립된 out/ 산출물을 검증하고 IF-02 업로드 페이로드({record, report, video, poster})를 만든다."""
    out_dir = Path(work_dir) / reel_id / 'out'
    needed = ('reel.json', 'report.json', 'video.mp4', 'poster.webp')
    raw_files: dict[str, bytes] = {}
    for name in needed:
        target = out_dir / name
        if not target.is_file():
            raise WorkerError(f'조립 산출물 누락: {target}')
        raw_files[name] = target.read_bytes()

    files_sha = {name: sha256_bytes(raw_files[name]) for name in needed}
    digest = bundle_digest(files_sha)

    if expected_files_sha256 is not None and files_sha != expected_files_sha256:
        raise WorkerError('산출물 바이트 SHA-256이 기록된 값과 달라 재전송을 중단합니다.')
    if expected_digest is not None and digest != expected_digest:
        raise WorkerError('산출물 digest가 기록된 값과 달라 재전송을 중단합니다.')

    try:
        record = json.loads(raw_files['reel.json'].decode('utf-8'))
        report = json.loads(raw_files['report.json'].decode('utf-8'))
    except (ValueError, UnicodeDecodeError) as err:
        raise WorkerError(f'조립 JSON 해석 실패: {err}') from None

    if not isinstance(report, dict) or not str(report.get('gate', '')).startswith('통과'):
        raise WorkerError(f'게이트를 통과하지 못한 초안입니다: {report.get("gate") if isinstance(report, dict) else report}')
    reported_files = report.get('files') if isinstance(report.get('files'), dict) else {}
    for name in ('reel.json', 'video.mp4', 'poster.webp'):
        if reported_files.get(name) != files_sha[name]:
            raise WorkerError(f'report.json의 {name} SHA-256이 실제 파일과 다릅니다.')

    repo = record.get('repo') if isinstance(record, dict) else None
    review = record.get('review') if isinstance(record, dict) else None
    if not isinstance(repo, dict) or repo.get('id') != expected_repo_id:
        raise WorkerError('조립된 reel.json의 repo.id가 대상 저장소와 다릅니다.')
    if not isinstance(review, dict) or review.get('commit') != expected_commit:
        raise WorkerError('조립된 reel.json의 커밋이 핀 커밋과 다릅니다.')

    payload = {
        'record': base64.b64encode(raw_files['reel.json']).decode('ascii'),
        'report': report,
        'video': base64.b64encode(raw_files['video.mp4']).decode('ascii'),
        'poster': base64.b64encode(raw_files['poster.webp']).decode('ascii'),
    }
    encoded_size = len(json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
    if encoded_size > MAX_UPLOAD_BYTES:
        raise WorkerError(f'업로드 페이로드({encoded_size}B)가 16MiB 상한을 초과합니다.')
    return payload, digest, files_sha


def _child_env_without_worker_token() -> dict[str, str]:
    return {k: v for k, v in os.environ.items() if k != 'REEL_WORKER_TOKEN'}


def default_evidence_runner(mode: str, payload: dict[str, Any], script_path: Path = DEFAULT_EVIDENCE_SCRIPT) -> dict[str, Any]:
    """Node ranked-reel-evidence.mjs를 실행해 후보 선별 또는 재검증을 수행한다."""
    result = subprocess.run(
        ['node', str(script_path), '--mode', mode],
        input=json.dumps(payload, ensure_ascii=False),
        capture_output=True,
        text=True,
        encoding='utf-8',
        errors='replace',
        timeout=300,
        env=_child_env_without_worker_token(),
        check=False,
    )
    if result.returncode != 0:
        raise WorkerError(f'증거 선별 실패({result.returncode}): {(result.stderr or result.stdout)[-400:]}')
    try:
        return json.loads(result.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError) as err:
        raise WorkerError(f'증거 선별 JSON 출력 해석 실패: {err}') from None


def default_maker_runner(
    full_name: str,
    reel_id: str,
    commit: str,
    work_dir: Path,
    reel_make_script: Path = DEFAULT_REEL_MAKE_SCRIPT,
) -> None:
    """reel_make.py draft를 고정 커밋·작업 폴더로 실행한다."""
    cmd = [
        sys.executable,
        str(reel_make_script),
        'draft',
        full_name,
        '--single-attempt',
        '--id',
        reel_id,
        '--commit',
        commit,
        '--work',
        str(work_dir),
    ]
    result = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding='utf-8',
        errors='replace',
        timeout=3600,
        env=_child_env_without_worker_token(),
        check=False,
    )
    if result.returncode != 0:
        raise WorkerError(f'reel_make.py draft 실패({result.returncode}): {(result.stderr or result.stdout)[-400:]}')


@dataclass
class WorkerConfig:
    api_base: str
    token: str
    db_path: Path = DEFAULT_DB
    work_dir: Path = DEFAULT_WORK
    content_dir: Path = DEFAULT_CONTENT
    evidence_script: Path = DEFAULT_EVIDENCE_SCRIPT
    reel_make_script: Path = DEFAULT_REEL_MAKE_SCRIPT
    policy: CostPolicy = CostPolicy()
    dry_run: bool = False


def run_once(config: WorkerConfig, **options: Any) -> dict[str, Any]:
    # 프로세스 종료 시 OS가 해제한다. 살아 있는 제작을 중단으로 오인하지 않는다.
    config.db_path.parent.mkdir(parents=True, exist_ok=True)
    lock = sqlite3.connect(str(config.db_path) + '.lock', timeout=0, isolation_level=None)
    try:
        try:
            lock.execute('BEGIN EXCLUSIVE')
        except sqlite3.OperationalError as err:
            if err.sqlite_errorcode == sqlite3.SQLITE_BUSY:
                return {'status': 'busy'}
            raise
        return _run_locked(config, **options)
    finally:
        lock.close()


def _run_locked(
    config: WorkerConfig,
    *,
    now_fn: Callable[[], dt.datetime] = utc_now,
    http_client: WorkerHttpClient | None = None,
    evidence_runner: Callable[[str, dict[str, Any]], dict[str, Any]] | None = None,
    maker_runner: Callable[[str, str, str, Path], None] | None = None,
) -> dict[str, Any]:
    """단발 실행 진입점: 중단 정리 → 미완료 업로드 재개 → 스냅샷 소비 → 재검증 → 선별·제작·업로드."""
    ledger = WorkerLedger(config.db_path)
    client = http_client or WorkerHttpClient(config.api_base, config.token)
    run_evidence = evidence_runner or (lambda mode, payload: default_evidence_runner(mode, payload, config.evidence_script))
    run_maker = maker_runner or (lambda full_name, reel_id, commit, work: default_maker_runner(full_name, reel_id, commit, work, config.reel_make_script))

    now = now_fn()
    summary: dict[str, Any] = {
        'at': iso_utc(now),
        'seoulDate': seoul_date_of(now),
        'interrupted': [],
        'resumedUploads': [],
        'uploadErrors': [],
        'snapshotAt': None,
        'rechecked': [],
        'drafted': [],
        'skipped': [],
        'costBlocked': None,
    }

    # 1) 이전 실행에서 외부 호출 중 중단된 항목을 표시(자동 재호출 금지)
    summary['interrupted'] = ledger.reconcile_interrupted(now_fn())

    # 2) 조립 완료 후 업로드만 중단된 항목은 동일 바이트 검증 후 재전송
    for item in ledger.pending_uploads():
        repo_id = int(item['repo_id'])
        try:
            expected_files = json.loads(item['files_sha256_json'])
            payload, digest, _ = load_assembled_bundle(
                Path(item['work_dir']),
                item['reel_id'],
                expected_repo_id=repo_id,
                expected_commit=item['commit_oid'],
                expected_digest=item['digest'],
                expected_files_sha256=expected_files,
            )
            ledger.update_state(repo_id, 'uploading', now_fn())
            client.upload_draft(payload)
            ledger.update_state(repo_id, 'uploaded', now_fn(), last_error=None)
            summary['resumedUploads'].append({'id': repo_id, 'digest': digest})
        except Exception as err:
            ledger.update_state(repo_id, 'upload_failed', now_fn(), last_error=str(err)[:400])
            summary['uploadErrors'].append({'id': repo_id, 'error': str(err)[:400]})

    # 3) 최신 스냅샷 조회
    snapshot = client.fetch_snapshot()
    if snapshot is None:
        summary['status'] = 'no_snapshot'
        return summary

    snap_at = str(snapshot['at'])
    rows = snapshot['rows']
    if len(rows) > 50 or any(not isinstance(r, dict) or type(r.get('id')) is not int or r['id'] <= 0 or not isinstance(r.get('fullName'), str) for r in rows):
        raise WorkerError('올바르지 않은 순위 스냅샷입니다.')
    row_ids = {r['id'] for r in rows}
    baseline = snapshot.get('baselineIds', [] if len(rows) <= 8 else None)
    if (len(row_ids) != len(rows) or not isinstance(baseline, list)
            or any(type(i) is not int or i not in row_ids for i in baseline)
            or len(set(baseline)) != len(baseline)):
        raise WorkerError('순위 스냅샷의 ID 또는 기준선이 올바르지 않습니다.')
    summary['snapshotAt'] = snap_at
    if not ledger.record_snapshot(snap_at, rows, now_fn(), snapshot.get('baselineIds')):
        summary['status'] = 'stale_snapshot'
        return summary

    # 4) 숨김 해제 재검증(비용 없는 증거 재확인)
    recheck_raw = snapshot.get('recheck') or []
    recheck_items = [
        item for item in recheck_raw
        if isinstance(item, dict)
        and isinstance(item.get('id'), int)
        and isinstance(item.get('commit'), str)
        and isinstance(item.get('digest'), str)
    ]
    if recheck_items:
        recheck_out = run_evidence('recheck', {'rows': rows, 'recheck': recheck_items})
        for res in recheck_out.get('results', []):
            client.post_recheck(res)
            summary['rechecked'].append({
                'id': res['id'],
                'commit': res['commit'],
                'digest': res['digest'],
                'eligible': bool(res['eligible']),
            })

    # 5) 후보 선별(기존 수동 편 + 서버 known + 로컬 영구 중복 원장 제외)
    manual_ids, manual_repos = read_manual_content(config.content_dir)
    local_ids, local_trees = ledger.known_dedupe()
    server_known = {int(x) for x in (snapshot.get('known') or []) if isinstance(x, int)}
    known_ids = sorted(local_ids | server_known | ledger.baseline_members() | set(baseline))
    if not any(r['id'] not in known_ids and r['id'] not in manual_ids for r in rows):
        summary['status'] = 'no_candidates'
        return summary

    selection = run_evidence(
        'select',
        {
            'rows': rows,
            'limit': len(rows),
            'manualIds': sorted(manual_ids),
            'manualRepos': sorted(manual_repos),
            'knownIds': known_ids,
            'knownTrees': sorted(local_trees),
        },
    )
    available = {r['id'] for r in rows}.difference(known_ids)
    eligible = [c for c in selection.get('eligible', []) if c['id'] in available]
    summary['skipped'] = list(selection.get('skipped') or [])
    ledger.replace_queue(snap_at, eligible, now_fn())

    if not eligible:
        summary['status'] = 'no_candidates'
        return summary

    if config.dry_run:
        summary['status'] = 'dry_run'
        return summary

    # 6) 비용 정책 확인(확인 불가 또는 비활성이면 유료 제작기 호출 금지)
    blocked = config.policy.block_reason()
    if blocked:
        summary['costBlocked'] = blocked
        summary['status'] = 'cost_blocked'
        return summary

    # 7) 후보 순서대로 원자적 슬롯·비용 예약 후 제작 및 업로드
    for cand in eligible:
        repo_id = int(cand['id'])
        full_name = str(cand['fullName'])
        commit = str(cand['commit'])
        tree = str(cand.get('tree') or '')
        if repo_id in manual_ids or full_name.lower() in manual_repos:
            continue

        ok, reason, slot_id = ledger.reserve_draft_slot(
            repo_id=repo_id,
            full_name=full_name,
            commit_oid=commit,
            tree_oid=tree,
            work_dir=config.work_dir,
            policy=config.policy,
            now=now_fn(),
        )
        if not ok:
            if reason in ('daily_slot_limit', 'daily_cost_cap', 'prepaid_balance_exhausted'):
                summary['costBlocked'] = reason
                break
            continue

        reel_id = f'ranked-{repo_id}'
        ledger.update_state(repo_id, 'making', now_fn())
        try:
            run_maker(full_name, reel_id, commit, config.work_dir)
        except Exception as err:
            # 실패도 슬롯과 비용을 소비한 상태로 남긴다.
            ledger.update_state(repo_id, 'maker_failed', now_fn(), slot_id=slot_id, slot_status='failed', last_error=str(err)[:400])
            summary['drafted'].append({'id': repo_id, 'status': 'maker_failed', 'error': str(err)[:400]})
            continue

        try:
            payload, digest, files_sha = load_assembled_bundle(
                config.work_dir,
                reel_id,
                expected_repo_id=repo_id,
                expected_commit=commit,
            )
            ledger.update_state(
                repo_id,
                'assembled',
                now_fn(),
                slot_id=slot_id,
                slot_status='succeeded',
                digest=digest,
                files_sha256=files_sha,
                last_error=None,
            )
        except Exception as err:
            ledger.update_state(repo_id, 'maker_failed', now_fn(), slot_id=slot_id, slot_status='failed', last_error=str(err)[:400])
            summary['drafted'].append({'id': repo_id, 'status': 'assemble_invalid', 'error': str(err)[:400]})
            continue

        try:
            ledger.update_state(repo_id, 'uploading', now_fn())
            client.upload_draft(payload)
            ledger.update_state(repo_id, 'uploaded', now_fn(), last_error=None)
            summary['drafted'].append({'id': repo_id, 'status': 'uploaded', 'digest': digest})
        except Exception as err:
            ledger.update_state(repo_id, 'upload_failed', now_fn(), last_error=str(err)[:400])
            summary['drafted'].append({'id': repo_id, 'status': 'upload_failed', 'digest': digest, 'error': str(err)[:400]})

    summary['status'] = 'ok'
    return summary


def _env_bool(name: str) -> bool:
    return os.environ.get(name, '').strip().lower() in ('1', 'true', 'yes', 'on')


def _env_float(name: str) -> float | None:
    raw = os.environ.get(name, '').strip()
    if not raw:
        return None
    try:
        return float(raw)
    except ValueError:
        return None


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, '').strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def build_parser() -> argparse.ArgumentParser:
    epilog = """\
비용 정책 및 상한 동작(자동 결제·충전 없음):
  1. 기본값은 비용 비활성(--allow-billing 미지정)이며, 이 상태에서는 스냅샷 관측·재검증·기존 산출물 업로드 재개만 수행합니다.
  2. 유료 제작(reel_make.py draft)을 시작하려면 아래 항목이 모두 확인되어야 하며, 하나라도 비어 있으면 중지합니다:
     - --allow-billing 또는 REEL_BILLING_ENABLED=1
     - --prepaid-confirmed 또는 REEL_PREPAID_CONFIRMED=1 (운영자가 선불 잔액을 직접 확인했음을 명시)
     - --prepaid-balance-usd 또는 REEL_PREPAID_BALANCE_USD (확인된 선불 한도, USD)
     - --daily-cost-cap-usd 또는 REEL_DAILY_COST_CAP_USD (서울 날짜 기준 일일 비용 상한, USD)
     - --max-reel-cost-usd 또는 REEL_MAX_REEL_COST_USD (한 편 제작의 알려진 최악 비용, USD)
     - --daily-slot-limit 또는 REEL_DAILY_SLOT_LIMIT (서울 날짜 기준 일일 시작 슬롯 상한, 기본 3)
  3. 슬롯·비용은 로컬 SQLite 원장에 BEGIN IMMEDIATE 트랜잭션으로 사전 예약되며, 실패·중단도 소비됩니다.
  4. 외부 호출 중 중단된 항목은 interrupted로 표시하고 재호출하지 않습니다. 업로드만 중단된 산출물은 동일 바이트만 재전송합니다.
  5. 통신 보안: REEL_WORKER_TOKEN 환경변수만 사용하며, 비로컬 주소는 https://만 허용하고 HTTP 리다이렉트를 차단합니다.
"""
    parser = argparse.ArgumentParser(
        prog='ranked_reel_worker.py',
        description='순위 릴스 단발 작업자 — 후보 선별·원자적 비용 예약·안전한 재개',
        epilog=epilog,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest='command', required=True)
    run_cmd = sub.add_parser(
        'run',
        help='단발 1회 실행(작업 스케줄러 진입점)',
        epilog=epilog,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    run_cmd.add_argument('--api-base', default=os.environ.get('REEL_API_BASE', ''), help='서버 기본 URL(비로컬은 https:// 필수, 리다이렉트 금지)')
    run_cmd.add_argument('--db', type=Path, default=DEFAULT_DB, help=f'로컬 SQLite 원장 경로(기본: {DEFAULT_DB})')
    run_cmd.add_argument('--work', type=Path, default=DEFAULT_WORK, help=f'초안 작업 폴더(기본: {DEFAULT_WORK})')
    run_cmd.add_argument('--content', type=Path, default=DEFAULT_CONTENT, help=f'기존 수동 편 폴더(읽기 전용, 기본: {DEFAULT_CONTENT})')
    run_cmd.add_argument('--evidence-script', type=Path, default=DEFAULT_EVIDENCE_SCRIPT, help='ranked-reel-evidence.mjs 경로')
    run_cmd.add_argument('--reel-make-script', type=Path, default=DEFAULT_REEL_MAKE_SCRIPT, help='reel_make.py 경로')
    run_cmd.add_argument('--dry-run', action='store_true', help='선별·재검증·업로드 재개까지만 실행하고 새 제작을 시작하지 않음')
    run_cmd.add_argument('--allow-billing', action='store_true', default=_env_bool('REEL_BILLING_ENABLED'),
                         help='유료 제작 허용(기본 비활성, 자동 결제·충전 없음; env: REEL_BILLING_ENABLED=1)')
    run_cmd.add_argument('--prepaid-confirmed', action='store_true', default=_env_bool('REEL_PREPAID_CONFIRMED'),
                         help='운영자가 선불 한도를 직접 확인했음을 표시(env: REEL_PREPAID_CONFIRMED=1)')
    run_cmd.add_argument('--prepaid-balance-usd', type=float, default=_env_float('REEL_PREPAID_BALANCE_USD'),
                         help='운영자가 확인한 선불 한도(USD; env: REEL_PREPAID_BALANCE_USD)')
    run_cmd.add_argument('--daily-cost-cap-usd', type=float, default=_env_float('REEL_DAILY_COST_CAP_USD'),
                         help='서울 날짜 기준 일일 비용 상한(USD; env: REEL_DAILY_COST_CAP_USD)')
    run_cmd.add_argument('--max-reel-cost-usd', type=float, default=_env_float('REEL_MAX_REEL_COST_USD'),
                         help='한 편 제작의 알려진 최악 비용(USD; env: REEL_MAX_REEL_COST_USD)')
    run_cmd.add_argument('--daily-slot-limit', type=int, default=_env_int('REEL_DAILY_SLOT_LIMIT', 3),
                         help='서울 날짜 기준 일일 시작 슬롯 상한(기본 3, 실패도 소비; env: REEL_DAILY_SLOT_LIMIT)')
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    token = os.environ.get('REEL_WORKER_TOKEN', '').strip()
    policy = CostPolicy(
        allow_billing=bool(args.allow_billing),
        prepaid_confirmed=bool(args.prepaid_confirmed),
        prepaid_balance_usd=args.prepaid_balance_usd,
        daily_cost_cap_usd=args.daily_cost_cap_usd,
        max_reel_cost_usd=args.max_reel_cost_usd,
        daily_slot_limit=int(args.daily_slot_limit),
    )
    config = WorkerConfig(
        api_base=args.api_base,
        token=token,
        db_path=args.db.resolve(),
        work_dir=args.work.resolve(),
        content_dir=args.content.resolve(),
        evidence_script=args.evidence_script,
        reel_make_script=args.reel_make_script,
        policy=policy,
        dry_run=bool(args.dry_run),
    )
    try:
        result = run_once(config)
    except WorkerError as err:
        print(f'중단: {err}', file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return int(bool(result.get('uploadErrors') or any('error' in d for d in result.get('drafted', []))))


if __name__ == '__main__':
    raise SystemExit(main())
