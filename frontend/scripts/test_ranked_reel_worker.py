"""cd frontend/scripts && python -m unittest test_ranked_reel_worker

외부 네트워크·유료 API·실제 키 열람 없이 IF-02 고정 루프백 서버와 임시 SQLite 원장으로
T2(순위 재배열, 동시 4요청, 서울 자정, 과금 직후 중단, 재실행, 비용 미확인, 선별 탈락, 안전 재검증)를 검증한다.
"""
from __future__ import annotations

import base64
import datetime as dt
import http.server
import io
import json
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from argparse import Namespace
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ranked_reel_worker as wrk  # noqa: E402
import reel_make as rm  # noqa: E402

TEST_TOKEN = 'test-worker-token-loopback-only'


def make_realistic_draft_output(work_dir: Path, repo_id: int, full_name: str, commit: str) -> Path:
    """reel_make.build_record를 사용해 실제 조립 결과 구조(out/reel.json, report.json, video.mp4, poster.webp)를 만든다."""
    reel_id = f'ranked-{repo_id}'
    out = work_dir / reel_id / 'out'
    out.mkdir(parents=True, exist_ok=True)
    draft = {
        'card': {
            'name': full_name.split('/')[1],
            'category': '개발 도구',
            'use': '저장소 구조를 빠르게 정리해요.',
            'proofTitle': '실행 예시',
            'origin': 'README.md',
            'proofLines': [1, 2],
            'artifact': [{'code': 'tool run', 'label': '실행 명령'}],
            'caption': '명령 한 줄로 실행해요.',
            'proofLabel': '원본 README 보기',
            'summary': '구조 정리 도구',
        },
        'palette': 'forest',
        'sentences': [
            {'caption': '저장소 구조를\n빠르게 정리해요.', 'speak': '저장소 구조를 빠르게 정리해요.', 'file': 'README.md', 'lines': [1, 1], 'quote': 'fast repo organizer tool'},
            {'caption': '명령 한 줄로\n바로 실행돼요.', 'speak': '명령 한 줄로 바로 실행돼요.', 'file': 'README.md', 'lines': [2, 2], 'quote': 'run with a single command'},
            {'caption': '설정 없이도\n기본값이 동작해요.', 'speak': '설정 없이도 기본값이 동작해요.', 'file': 'README.md', 'lines': [3, 3], 'quote': 'works with zero config'},
            {'caption': '테스트 코드가\n함께 들어 있어요.', 'speak': '테스트 코드가 함께 들어 있어요.', 'file': 'README.md', 'lines': [4, 4], 'quote': 'includes unit test suite'},
            {'caption': '아직 초기\n버전이에요.', 'speak': '아직 초기 버전이에요.', 'file': 'README.md', 'lines': [5, 5], 'quote': 'early release version'},
        ],
        'longRead': {
            'title': f'{full_name.split("/")[1]} 살펴보기',
            'intro': '저장소 구조를 정리하는 도구예요.',
            'shown': 'README의 소개와 실행 명령을 담았어요.',
            'unverified': '직접 설치하거나 실행해 보지 않았어요.',
        },
        'doubts': [],
    }
    source = {
        'fullName': full_name,
        'id': repo_id,
        'commit': commit,
        'license': 'MIT',
        'licenseBasis': 'GitHub 라이선스 API(기본 브랜치 기준)',
        'licenseFile': 'LICENSE',
    }
    security = {'ruleVersion': 6, 'verdict': 'clean', 'releaseLure': False, 'checkedAt': '2026-12-09T00:00:00Z'}
    times = rm.sentence_times([0.0, 3.0, 6.0, 9.0, 12.0, 15.0], 16.0)
    dub = {'total': 16.0, 'cues': [[round(a, 2), round(b, 2), s['caption']] for (a, b), s in zip(times, draft['sentences'])]}
    record = rm.build_record(draft, source, security, dub, {'label': '합성 목소리'}, reel_id, 100, 'test-model', '2026-12-09')

    rm.save(out / 'reel.json', record)
    (out / 'video.mp4').write_bytes(b'\x00\x00\x00\x18ftypmp42-test-video-' + str(repo_id).encode('ascii'))
    (out / 'poster.webp').write_bytes(b'RIFF\x10\x00\x00\x00WEBP-test-poster-' + str(repo_id).encode('ascii'))
    files_sha = {name: rm.sha256(out / name) for name in rm.INSTALLED}
    report = {
        'id': reel_id,
        'repo': full_name,
        'commit': commit,
        'model': 'test-model',
        'attempt': 1,
        'video': {'seconds': 16.0, 'streams': [{'codec_name': 'h264', 'width': 1080, 'height': 2160}, {'codec_name': 'aac'}]},
        'gate': '통과(approved 가정)',
        'warnings': [],
        'doubts': [],
        'sentences': [{'n': i + 1, 'caption': s['caption'], 'speak': s['speak'], 'file': s['file'], 'lines': s['lines'], 'quote': s['quote'], 'score': 1.0}
                      for i, s in enumerate(draft['sentences'])],
        'files': files_sha,
    }
    rm.save(out / 'report.json', report)
    return out


class LoopbackQueueServer:
    """IF-02 고정 응답을 제공하는 테스트용 루프백 HTTP 서버."""

    def __init__(self) -> None:
        self.snapshot: dict[str, Any] | None = None
        self.redirect_snapshot = False
        self.fail_next_upload_status: int | None = None
        self.uploaded_drafts: list[dict[str, Any]] = []
        self.recheck_posts: list[dict[str, Any]] = []
        self.seen_auth: list[str] = []
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _check_auth(self) -> bool:
                auth = self.headers.get('Authorization', '')
                parent.seen_auth.append(auth)
                if auth != f'Bearer {TEST_TOKEN}':
                    self.send_response(401)
                    self.end_headers()
                    return False
                return True

            def do_GET(self) -> None:  # noqa: N802
                if self.path != '/api/reel-queue/worker/snapshot':
                    self.send_response(404)
                    self.end_headers()
                    return
                if not self._check_auth():
                    return
                if parent.redirect_snapshot:
                    self.send_response(302)
                    self.send_header('Location', 'http://127.0.0.1/redirected')
                    self.end_headers()
                    return
                if parent.snapshot is None:
                    self.send_response(204)
                    self.end_headers()
                    return
                body = json.dumps(parent.snapshot).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:  # noqa: N802
                if not self._check_auth():
                    return
                length = int(self.headers.get('Content-Length', '0'))
                raw = self.rfile.read(length)
                data = json.loads(raw.decode('utf-8'))
                if self.path == '/api/reel-queue/worker/drafts':
                    if parent.fail_next_upload_status is not None:
                        code = parent.fail_next_upload_status
                        parent.fail_next_upload_status = None
                        self.send_response(code)
                        self.end_headers()
                        self.wfile.write(b'{"error":"temporary"}')
                        return
                    parent.uploaded_drafts.append(data)
                    resp = b'{"ok":true}'
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(resp)))
                    self.end_headers()
                    self.wfile.write(resp)
                    return
                if self.path == '/api/reel-queue/worker/recheck':
                    parent.recheck_posts.append(data)
                    resp = b'{"ok":true}'
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(resp)))
                    self.end_headers()
                    self.wfile.write(resp)
                    return
                self.send_response(404)
                self.end_headers()

        self._server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self._server.server_address[1]}'
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class TransportAndCliTests(unittest.TestCase):
    def test_validate_api_base_enforces_https_for_non_loopback(self) -> None:
        self.assertEqual(wrk.validate_api_base('https://api.example.com'), 'https://api.example.com/api/reel-queue')
        self.assertEqual(wrk.validate_api_base('http://127.0.0.1:4000'), 'http://127.0.0.1:4000/api/reel-queue')
        self.assertEqual(wrk.validate_api_base('http://localhost:4000/api/reel-queue/'), 'http://localhost:4000/api/reel-queue')
        with self.assertRaises(wrk.WorkerError):
            wrk.validate_api_base('http://api.example.com')
        with self.assertRaises(wrk.WorkerError):
            wrk.validate_api_base('https://user:pass@api.example.com')

    def test_redirects_are_blocked_without_leaking_token(self) -> None:
        server = LoopbackQueueServer()
        try:
            server.redirect_snapshot = True
            client = wrk.WorkerHttpClient(server.url, TEST_TOKEN)
            with self.assertRaises(wrk.RedirectBlockedError) as ctx:
                client.fetch_snapshot()
            self.assertNotIn(TEST_TOKEN, str(ctx.exception))
        finally:
            server.close()

    def test_cli_help_documents_all_cost_caps_and_defaults(self) -> None:
        buf = io.StringIO()
        parser = wrk.build_parser()
        parser.print_help(buf)
        text = buf.getvalue()
        for keyword in ('--allow-billing', '--prepaid-confirmed', '--prepaid-balance-usd', '--daily-cost-cap-usd', '--max-reel-cost-usd', '--daily-slot-limit', '자동 결제·충전 없음'):
            self.assertIn(keyword, text)


class WorkerFlowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db = self.root / 'worker.sqlite3'
        self.work = self.root / 'work'
        self.content = self.root / 'content'
        self.content.mkdir(parents=True, exist_ok=True)
        self.server = LoopbackQueueServer()
        wrk.WorkerLedger(self.db).record_snapshot('2026-01-01T00:00:00Z', [], wrk.utc_now())

    def tearDown(self) -> None:
        self.server.close()
        self.tmp.cleanup()

    def _paid_policy(self, *, prepaid: float = 20.0, daily_cap: float = 3.0, max_cost: float = 1.0, slot_limit: int = 3) -> wrk.CostPolicy:
        return wrk.CostPolicy(
            allow_billing=True,
            prepaid_confirmed=True,
            prepaid_balance_usd=prepaid,
            daily_cost_cap_usd=daily_cap,
            max_reel_cost_usd=max_cost,
            daily_slot_limit=slot_limit,
        )

    def _config(self, policy: wrk.CostPolicy | None = None) -> wrk.WorkerConfig:
        return wrk.WorkerConfig(
            api_base=self.server.url,
            token=TEST_TOKEN,
            db_path=self.db,
            work_dir=self.work,
            content_dir=self.content,
            policy=policy or wrk.CostPolicy(),
        )

    def test_automatic_script_validation_never_retries_model(self) -> None:
        rm.save(self.root / 'source.json', {'fullName': 'acme/initial', 'commit': 'a'*40})
        for single, expected in [(True, 1), (False, 2)]:
            args = Namespace(model='test', id='ranked-71', single_attempt=single)
            with patch.object(rm, 'ask_agy', return_value=({}, {})) as ask, patch.object(rm, 'verify_draft', return_value=(['invalid'], [], None)):
                with self.assertRaises(rm.Stop):
                    rm.stage_draft(self.root, args)
                self.assertEqual(ask.call_count, expected)

    def test_expanded_window_obeys_server_baseline_until_reentry(self) -> None:
        rows = [{'id': i, 'fullName': f'acme/r{i}'} for i in range(1, 51)]
        selections = []
        def observe(hour, current, **extra):
            self.server.snapshot = {'at': f'2026-12-09T{hour}:00:00Z', 'rows': current, **extra}
            return wrk.run_once(self._config(), evidence_runner=lambda _, data: selections.append(data) or {'eligible': []})
        for bad in ({}, {'baselineIds': None}, {'baselineIds': [51]}, {'baselineIds': [True]}, {'baselineIds': [1, 1]}):
            with self.assertRaises(wrk.WorkerError):
                observe('00', rows, **bad)
        with self.assertRaises(wrk.WorkerError):
            observe('00', rows + [{'id': 51, 'fullName': 'acme/overflow'}], baselineIds=[])
        observe('06', rows, baselineIds=list(range(1, 51)))
        observe('12', rows[:-1], baselineIds=list(range(1, 50)))
        self.assertEqual(selections, [])
        observe('18', rows, baselineIds=list(range(1, 50)))
        self.assertEqual(selections[0]['limit'], 50)
        self.assertEqual(set(range(1, 51)) - set(selections[0]['knownIds']), {50})

    def test_contract_downgrade_and_missed_exit(self) -> None:
        self.db = self.root / 'first.sqlite'
        row = {'id': 9, 'fullName': 'acme/r9'}
        calls = []
        def observe(hour, **fields):
            self.server.snapshot = {'at': f'2026-12-09T{hour}:00:00Z', 'rows': [row], **fields}
            return wrk.run_once(self._config(), evidence_runner=lambda _, data: calls.append(data) or {'eligible': []})
        observe('06', baselineIds=[9])
        with self.assertRaises(wrk.WorkerError):
            observe('06')
        self.assertEqual(calls, [])
        observe('18', baselineIds=[])
        self.assertNotIn(9, calls[0]['knownIds'])

    def test_first_observation_does_not_create_until_exit_and_reentry(self) -> None:
        self.db = self.root / 'new-ledger.sqlite'
        a = {'id': 71, 'fullName': 'acme/initial'}
        calls = []
        def observe(hour, rows):
            self.server.snapshot = {'at': f'2026-12-09T{hour}:00:00Z', 'rows': rows, 'known': [], 'recheck': []}
            return wrk.run_once(self._config(), evidence_runner=lambda mode, data: calls.append(data) or {'eligible': []})
        observe('00', [a])
        observe('06', [a])
        observe('12', [])
        self.assertEqual(calls, [])
        observe('18', [a])
        self.assertEqual(calls[0]['rows'], [a])
        self.assertIsNotNone(self._paid_policy(slot_limit=4).block_reason())
        self.assertIsNotNone(self._paid_policy(prepaid=0, max_cost=1e-9).block_reason())

    def test_cost_unconfirmed_or_default_disabled_blocks_maker(self) -> None:
        self.server.snapshot = {
            'at': '2026-12-09T03:00:00Z',
            'rows': [{'id': 101, 'fullName': 'acme/alpha'}],
            'known': [],
            'recheck': [],
        }
        called: list[str] = []

        def evidence(mode: str, payload: dict[str, Any]) -> dict[str, Any]:
            self.assertEqual(mode, 'select')
            return {'eligible': [{'id': 101, 'fullName': 'acme/alpha', 'rank': 1, 'commit': 'a' * 40, 'tree': 'b' * 40}], 'skipped': []}

        for bad_policy in (
            wrk.CostPolicy(),  # 기본 비활성
            wrk.CostPolicy(allow_billing=True, prepaid_confirmed=False, prepaid_balance_usd=10.0, daily_cost_cap_usd=3.0, max_reel_cost_usd=1.0),
            wrk.CostPolicy(allow_billing=True, prepaid_confirmed=True, prepaid_balance_usd=None, daily_cost_cap_usd=3.0, max_reel_cost_usd=1.0),
            wrk.CostPolicy(allow_billing=True, prepaid_confirmed=True, prepaid_balance_usd=10.0, daily_cost_cap_usd=None, max_reel_cost_usd=1.0),
            wrk.CostPolicy(allow_billing=True, prepaid_confirmed=True, prepaid_balance_usd=10.0, daily_cost_cap_usd=3.0, max_reel_cost_usd=None),
        ):
            res = wrk.run_once(
                self._config(bad_policy),
                now_fn=lambda: dt.datetime(2026, 12, 9, 3, 0, tzinfo=dt.timezone.utc),
                evidence_runner=evidence,
                maker_runner=lambda *a: called.append(str(a)),
            )
            self.assertEqual(res['status'], 'cost_blocked')
            self.assertTrue(res['costBlocked'])
        self.assertEqual(called, [])

    def test_rank_rearrangement_selection_drop_and_realistic_upload_payload(self) -> None:
        # 기존 수동 편 1개 배치(읽기 전용 제외 확인)
        manual_dir = self.content / 'manual-one'
        manual_dir.mkdir(parents=True)
        (manual_dir / 'reel.json').write_text(json.dumps({'repo': {'id': 100, 'owner': 'manual', 'name': 'kept'}}), encoding='utf-8')

        self.server.snapshot = {
            'at': '2026-12-09T03:00:00Z',
            'rows': [
                {'id': 100, 'fullName': 'manual/kept'},
                {'id': 102, 'fullName': 'acme/dropped'},
                {'id': 103, 'fullName': 'acme/promoted'},
                {'id': 101, 'fullName': 'acme/second'},
            ],
            'known': [],
            'recheck': [],
        }
        seen_evidence_inputs: list[dict[str, Any]] = []
        maker_calls: list[tuple[str, str, str]] = []

        def evidence(mode: str, payload: dict[str, Any]) -> dict[str, Any]:
            self.assertEqual(mode, 'select')
            seen_evidence_inputs.append(payload)
            return {
                'eligible': [
                    {'id': 103, 'fullName': 'acme/promoted', 'rank': 1, 'commit': '3' * 40, 'tree': 'c' * 40},
                    {'id': 101, 'fullName': 'acme/second', 'rank': 2, 'commit': '1' * 40, 'tree': 'a' * 40},
                ],
                'skipped': [
                    {'id': 100, 'fullName': 'manual/kept', 'reasons': ['기존 수동 편 ID와 중복']},
                    {'id': 102, 'fullName': 'acme/dropped', 'reasons': ['라이선스 미확인']},
                ],
            }

        def maker(full_name: str, reel_id: str, commit: str, work: Path) -> None:
            maker_calls.append((full_name, reel_id, commit))
            repo_id = int(reel_id.split('-', 1)[1])
            make_realistic_draft_output(work, repo_id, full_name, commit)

        res = wrk.run_once(
            self._config(self._paid_policy()),
            now_fn=lambda: dt.datetime(2026, 12, 9, 3, 0, tzinfo=dt.timezone.utc),
            evidence_runner=evidence,
            maker_runner=maker,
        )
        self.assertEqual(res['status'], 'ok')
        self.assertEqual(seen_evidence_inputs[0]['manualIds'], [100])
        self.assertEqual(seen_evidence_inputs[0]['manualRepos'], ['manual/kept'])
        self.assertEqual(maker_calls, [
            ('acme/promoted', 'ranked-103', '3' * 40),
            ('acme/second', 'ranked-101', '1' * 40),
        ])
        self.assertEqual(len(self.server.uploaded_drafts), 2)
        first_upload = self.server.uploaded_drafts[0]
        # IF-02 계약: report는 JSON 객체, record/video/poster는 base64 원본
        self.assertIsInstance(first_upload['report'], dict)
        for field in ('record', 'video', 'poster'):
            self.assertIsInstance(first_upload[field], str)
        raw_record = base64.b64decode(first_upload['record'])
        raw_video = base64.b64decode(first_upload['video'])
        raw_poster = base64.b64decode(first_upload['poster'])
        self.assertEqual(wrk.sha256_bytes(raw_record), first_upload['report']['files']['reel.json'])
        self.assertEqual(wrk.sha256_bytes(raw_video), first_upload['report']['files']['video.mp4'])
        self.assertEqual(wrk.sha256_bytes(raw_poster), first_upload['report']['files']['poster.webp'])
        self.assertEqual(json.loads(raw_record.decode('utf-8'))['repo']['id'], 103)

    def test_concurrent_four_requests_respect_daily_slot_limit_atomically(self) -> None:
        ledger = wrk.WorkerLedger(self.db)
        policy = self._paid_policy(daily_cap=10.0, max_cost=1.0, slot_limit=3)
        now = dt.datetime(2026, 12, 9, 3, 0, tzinfo=dt.timezone.utc)
        barrier = threading.Barrier(4)
        results: list[tuple[bool, str, int | None]] = []
        lock = threading.Lock()

        def worker(idx: int) -> None:
            barrier.wait()
            r = ledger.reserve_draft_slot(
                repo_id=500 + idx,
                full_name=f'acme/repo-{idx}',
                commit_oid=f'{idx}' * 40,
                tree_oid=f'{idx + 4}' * 40,
                work_dir=self.work,
                policy=policy,
                now=now,
            )
            with lock:
                results.append(r)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        succeeded = [r for r in results if r[0]]
        rejected = [r for r in results if not r[0]]
        self.assertEqual(len(succeeded), 3)
        self.assertEqual(len(rejected), 1)
        self.assertEqual(rejected[0][1], 'daily_slot_limit')
        self.assertEqual(ledger.day_usage('2026-12-09'), (3, 3.0))

    def test_seoul_midnight_rollover_and_failed_run_consumes_slot(self) -> None:
        ledger = wrk.WorkerLedger(self.db)
        policy = self._paid_policy(prepaid=20.0, daily_cap=3.0, max_cost=1.0, slot_limit=3)
        before_midnight = dt.datetime(2026, 12, 9, 14, 59, 59, tzinfo=dt.timezone.utc)  # 2026-12-09 23:59:59 KST
        after_midnight = dt.datetime(2026, 12, 9, 15, 0, 0, tzinfo=dt.timezone.utc)     # 2026-12-10 00:00:00 KST

        for i in range(3):
            ok, _, slot_id = ledger.reserve_draft_slot(
                repo_id=600 + i,
                full_name=f'acme/day1-{i}',
                commit_oid=f'{i + 1}' * 40,
                tree_oid=f'{i + 5}' * 40,
                work_dir=self.work,
                policy=policy,
                now=before_midnight,
            )
            self.assertTrue(ok)
            if i == 0:
                # 실패한 실행도 슬롯과 비용을 소비해야 한다.
                ledger.update_state(600 + i, 'maker_failed', before_midnight, slot_id=slot_id, slot_status='failed', last_error='boom')

        ok4, reason4, _ = ledger.reserve_draft_slot(
            repo_id=603,
            full_name='acme/day1-3',
            commit_oid='9' * 40,
            tree_oid='e' * 40,
            work_dir=self.work,
            policy=policy,
            now=before_midnight,
        )
        self.assertFalse(ok4)
        self.assertEqual(reason4, 'daily_slot_limit')

        ok_next, reason_next, _ = ledger.reserve_draft_slot(
            repo_id=604,
            full_name='acme/day2-0',
            commit_oid='a' * 40,
            tree_oid='f' * 40,
            work_dir=self.work,
            policy=policy,
            now=after_midnight,
        )
        self.assertTrue(ok_next)
        self.assertEqual(reason_next, 'reserved')
        self.assertEqual(ledger.day_usage('2026-12-09'), (3, 3.0))
        self.assertEqual(ledger.day_usage('2026-12-10'), (1, 1.0))

    def test_crash_after_billing_marks_interrupted_and_never_reinvokes_maker(self) -> None:
        ledger = wrk.WorkerLedger(self.db)
        policy = self._paid_policy()
        t0 = dt.datetime(2026, 12, 9, 4, 0, tzinfo=dt.timezone.utc)
        ok, _, _ = ledger.reserve_draft_slot(
            repo_id=701,
            full_name='acme/crashed-mid-dub',
            commit_oid='7' * 40,
            tree_oid='8' * 40,
            work_dir=self.work,
            policy=policy,
            now=t0,
        )
        self.assertTrue(ok)
        # 외부 유료 호출 직후 프로세스 강제 종료된 상태 시뮬레이션
        ledger.update_state(701, 'making', t0)

        self.server.snapshot = {
            'at': '2026-12-09T04:05:00Z',
            'rows': [{'id': 701, 'fullName': 'acme/crashed-mid-dub'}],
            'known': [],
            'recheck': [],
        }
        maker_called: list[str] = []

        def evidence(mode: str, payload: dict[str, Any]) -> dict[str, Any]:
            # 701은 이미 로컬 영구 중복 원장에 있으므로 knownIds에 포함되어야 한다.
            self.assertIn(701, payload['knownIds'])
            return {'eligible': [], 'skipped': [{'id': 701, 'reasons': ['이미 처리·등록된 저장소 ID']}]}

        res = wrk.run_once(
            self._config(policy),
            now_fn=lambda: dt.datetime(2026, 12, 9, 4, 5, tzinfo=dt.timezone.utc),
            evidence_runner=evidence,
            maker_runner=lambda *a: maker_called.append(str(a)),
        )
        self.assertEqual(res['interrupted'], [701])
        self.assertEqual(maker_called, [])
        entry = ledger.get_ledger_entry(701)
        assert entry is not None
        self.assertEqual(entry['status'], 'interrupted')
        self.assertEqual(ledger.day_usage('2026-12-09'), (1, 1.0))

    def test_upload_interruption_resumes_exact_same_bytes_without_recharging(self) -> None:
        self.server.snapshot = {
            'at': '2026-12-09T05:00:00Z',
            'rows': [{'id': 801, 'fullName': 'acme/retry-upload'}],
            'known': [],
            'recheck': [],
        }
        self.server.fail_next_upload_status = 503
        maker_calls: list[str] = []

        def evidence(mode: str, payload: dict[str, Any]) -> dict[str, Any]:
            if 801 in payload.get('knownIds', []):
                return {'eligible': [], 'skipped': []}
            return {'eligible': [{'id': 801, 'fullName': 'acme/retry-upload', 'rank': 1, 'commit': '8' * 40, 'tree': '9' * 40}], 'skipped': []}

        def maker(full_name: str, reel_id: str, commit: str, work: Path) -> None:
            maker_calls.append(reel_id)
            make_realistic_draft_output(work, 801, full_name, commit)

        # 1차 실행: 조립 성공, 업로드 503 실패
        res1 = wrk.run_once(
            self._config(self._paid_policy()),
            now_fn=lambda: dt.datetime(2026, 12, 9, 5, 0, tzinfo=dt.timezone.utc),
            evidence_runner=evidence,
            maker_runner=maker,
        )
        self.assertEqual(res1['drafted'][0]['status'], 'upload_failed')
        self.assertEqual(len(maker_calls), 1)
        self.assertEqual(len(self.server.uploaded_drafts), 0)

        # 2차 실행: 비용 비활성 상태에서도 동일 바이트 재전송만 안전하게 재개되며 maker 재호출·추가 슬롯 소비 없음
        res2 = wrk.run_once(
            self._config(wrk.CostPolicy(allow_billing=False)),
            now_fn=lambda: dt.datetime(2026, 12, 9, 5, 10, tzinfo=dt.timezone.utc),
            evidence_runner=evidence,
            maker_runner=maker,
        )
        self.assertEqual(len(maker_calls), 1)
        self.assertEqual(len(res2['resumedUploads']), 1)
        self.assertEqual(res2['resumedUploads'][0]['id'], 801)
        self.assertEqual(len(self.server.uploaded_drafts), 1)
        ledger = wrk.WorkerLedger(self.db)
        self.assertEqual(ledger.get_ledger_entry(801)['status'], 'uploaded')
        self.assertEqual(ledger.day_usage('2026-12-09'), (1, 1.0))

    def test_tampered_bytes_are_refused_on_upload_resume(self) -> None:
        self.server.snapshot = {
            'at': '2026-12-09T06:00:00Z',
            'rows': [{'id': 802, 'fullName': 'acme/tampered'}],
            'known': [],
            'recheck': [],
        }
        self.server.fail_next_upload_status = 503
        maker_calls: list[str] = []

        def evidence(mode: str, payload: dict[str, Any]) -> dict[str, Any]:
            if 802 in payload.get('knownIds', []):
                return {'eligible': [], 'skipped': []}
            return {'eligible': [{'id': 802, 'fullName': 'acme/tampered', 'rank': 1, 'commit': '2' * 40, 'tree': '4' * 40}], 'skipped': []}

        def maker(full_name: str, reel_id: str, commit: str, work: Path) -> None:
            maker_calls.append(reel_id)
            make_realistic_draft_output(work, 802, full_name, commit)

        wrk.run_once(
            self._config(self._paid_policy()),
            now_fn=lambda: dt.datetime(2026, 12, 9, 6, 0, tzinfo=dt.timezone.utc),
            evidence_runner=evidence,
            maker_runner=maker,
        )
        # 조립 후 파일 바이트 변조
        (self.work / 'ranked-802' / 'out' / 'video.mp4').write_bytes(b'corrupted-bytes')

        res2 = wrk.run_once(
            self._config(wrk.CostPolicy(allow_billing=False)),
            now_fn=lambda: dt.datetime(2026, 12, 9, 6, 5, tzinfo=dt.timezone.utc),
            evidence_runner=evidence,
            maker_runner=maker,
        )
        self.assertEqual(len(maker_calls), 1)
        self.assertEqual(res2['resumedUploads'], [])
        self.assertEqual(len(res2['uploadErrors']), 1)
        self.assertIn('SHA-256', res2['uploadErrors'][0]['error'])
        self.assertEqual(len(self.server.uploaded_drafts), 0)

    def test_safe_recheck_runs_without_billing_and_posts_contract_payload(self) -> None:
        self.server.snapshot = {
            'at': '2026-12-09T07:00:00Z',
            'rows': [
                {'id': 901, 'fullName': 'acme/restorable'},
                {'id': 902, 'fullName': 'acme/changed'},
            ],
            'known': [901, 902],
            'recheck': [
                {'id': 901, 'commit': 'a' * 40, 'digest': 'dig-901'},
                {'id': 902, 'commit': 'b' * 40, 'digest': 'dig-902'},
            ],
        }
        maker_called: list[str] = []

        def evidence(mode: str, payload: dict[str, Any]) -> dict[str, Any]:
            if mode == 'recheck':
                return {
                    'results': [
                        {'id': 901, 'commit': 'a' * 40, 'digest': 'dig-901', 'eligible': True},
                        {'id': 902, 'commit': 'b' * 40, 'digest': 'dig-902', 'eligible': False},
                    ]
                }
            return {'eligible': [], 'skipped': []}

        # 비용 비활성 상태에서도 안전 재검증은 실행된다(제작기 호출 0회)
        res = wrk.run_once(
            self._config(wrk.CostPolicy(allow_billing=False)),
            now_fn=lambda: dt.datetime(2026, 12, 9, 7, 0, tzinfo=dt.timezone.utc),
            evidence_runner=evidence,
            maker_runner=lambda *a: maker_called.append(str(a)),
        )
        self.assertEqual(maker_called, [])
        self.assertEqual(res['rechecked'], [
            {'id': 901, 'commit': 'a' * 40, 'digest': 'dig-901', 'eligible': True},
            {'id': 902, 'commit': 'b' * 40, 'digest': 'dig-902', 'eligible': False},
        ])
        self.assertEqual(self.server.recheck_posts, res['rechecked'])


if __name__ == '__main__':
    unittest.main()
