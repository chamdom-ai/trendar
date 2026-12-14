"""python -m unittest frontend/scripts/test_reel_make.py — 네트워크·더빙·AI 없이 도는 부분만 본다."""
import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import reel_make as rm  # noqa: E402

README = [
    '# demo',
    '',
    'Demo is a tiny tool that turns pictures into text.',
    '',
    'It starts in about 2 ms and the binary is 3 MB.',
    '',
    '```bash',
    'demo input.png',
    '```',
    '',
    '> Demo 0.1 is experimental. The format may change.',
]


def good_draft() -> dict:
    return {
        'card': {'name': 'demo', 'category': '변환 도구', 'use': '그림을 글로 바꿔요.', 'proofTitle': '실행 명령', 'origin': 'README.md',
                 'proofLines': [8, 8], 'artifact': [{'code': 'demo input.png', 'label': '명령'}], 'caption': '그림 파일 하나를 넘기는 명령이에요.',
                 'proofLabel': '원본 README 보기', 'summary': '명령과 한계'},
        'palette': 'forest',
        'sentences': [
            {'caption': '그림을 글로\n바꿔 주는 도구예요.', 'speak': '그림을 글로 바꿔 주는 도구예요.', 'file': 'README.md', 'lines': [3, 3],
             'quote': 'turns pictures into text'},
            {'caption': '2밀리초 만에\n켜진대요.', 'speak': '이 밀리초 만에 켜진대요.', 'file': 'README.md', 'lines': [5, 5], 'quote': 'It starts in about 2 ms'},
            {'caption': '실행 파일은\n3MB래요.', 'speak': '실행 파일은 삼 메가래요.', 'file': 'README.md', 'lines': [5, 5], 'quote': 'the binary is 3 MB'},
            {'caption': '명령은\n이게 전부예요.', 'speak': '명령은 이게 전부예요.', 'file': 'README.md', 'lines': [8, 8], 'quote': 'demo input.png'},
            {'caption': '다만 아직\n실험 단계예요.', 'speak': '다만 아직 실험 단계예요.', 'file': 'README.md', 'lines': [11, 11],
             'quote': 'Demo 0.1 is experimental'},
        ],
        'scenes': [
            {'sentences': [1], 'layers': [{'type': 'doc', 'file': 'README.md', 'lines': [[3, 3]], 'strip': 'markdown'}],
             'highlights': [{'layer': 0, 'sentence': 1, 'match': 'turns pictures into text'}]},
            {'sentences': [2, 3], 'layers': [{'type': 'doc', 'file': 'README.md', 'lines': [[5, 5]], 'strip': 'markdown'}],
             'highlights': [{'layer': 0, 'sentence': 2, 'match': 'about 2 ms'}, {'layer': 0, 'sentence': 3, 'match': '3 MB'}]},
            {'sentences': [4], 'layers': [{'type': 'code', 'file': 'README.md', 'lines': [[8, 8]]}], 'highlights': [{'layer': 0, 'sentence': 4, 'line': 8}]},
            {'sentences': [5], 'layers': [{'type': 'doc', 'file': 'README.md', 'lines': [[11, 11]], 'strip': 'markdown'}],
             'highlights': [{'layer': 0, 'sentence': 5, 'match': 'experimental'}]},
        ],
        'longRead': {'title': '그림을 글로 바꾸는 demo', 'intro': 'demo는 그림을 글로 바꾸는 도구예요.', 'shown': 'README의 소개와 명령을 담았어요.',
                     'unverified': '설치하거나 실행해 보지 않았어요.'},
        'doubts': [],
    }


class CheckDraft(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.src = Path(self.tmp.name)
        (self.src / 'README.md').write_text('\n'.join(README) + '\n', encoding='utf8')
        (self.src / '_TREE.tsv').write_text('1\tREADME.md\n', encoding='utf8')

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def check(self, change=None):
        draft = good_draft()
        if change:
            change(draft)
        errors, warnings = rm.check_draft(draft, self.src, {})
        return draft, errors, warnings

    def test_grounded_draft_has_no_errors(self) -> None:
        _, errors, _ = self.check()
        self.assertEqual(errors, [])

    def test_each_kind_of_ungrounded_or_malformed_text_is_an_error(self) -> None:
        cases = {
            '지어낸 인용': lambda d: d['sentences'][0].update(quote='turns pictures into poems'),
            '지어낸 발췌': lambda d: d['card']['artifact'][0].update(code='demo --fast input.png'),
            'speak의 숫자': lambda d: d['sentences'][1].update(speak='2 밀리초 만에 켜진대요.'),
            'speak의 영문': lambda d: d['sentences'][3].update(speak='demo 명령은 이게 전부예요.'),
            '긴 자막': lambda d: d['sentences'][0].update(caption='그림을 글로 아주 빠르게 바꿔 주는 작은 도구예요.'),
            '세 줄 자막': lambda d: d['sentences'][0].update(caption='그림을\n글로\n바꿔요.'),
            '과장': lambda d: d['card'].update(use='그림을 글로 바꾸는 최고의 도구예요.'),
            '근거 없는 숫자': lambda d: d['sentences'][2].update(caption='실행 파일은\n9MB래요.'),
            '빠진 문장': lambda d: d['scenes'].pop(),
            '없는 강조': lambda d: d['scenes'][0]['highlights'][0].update(match='turns images into text'),
            '레이어 밖 줄 강조': lambda d: d['scenes'][2]['highlights'][0].update(line=3),
            '없는 파일': lambda d: d['scenes'][0]['layers'][0].update(file='docs/none.md'),
            '보조 파일': lambda d: d['scenes'][0]['layers'][0].update(file='_TREE.tsv'),
            '폴더 밖 파일': lambda d: d['sentences'][0].update(file='../README.md'),
            '코드 울타리': lambda d: d['scenes'][2]['layers'][0].update(lines=[[7, 8]]),
            '주소': lambda d: d['longRead'].update(intro='https://example.com 에서 받아요.'),
            '다른 문장 근거의 숫자': lambda d: d['sentences'][0].update(caption='그림을 글로\n3MB로 바꿔요.'),
            '카드의 근거 없는 숫자': lambda d: d['card'].update(use='그림 999장을 글로 바꿔요.'),
            '읽을 글의 과장': lambda d: d['sentences'][0].update(speak='그림을 글로 바꿔 주는 최고의 도구예요.'),
            '폭 17자 자막': lambda d: d['sentences'][0].update(caption='가나다라마바사아자차카타파하가나다'),
            '경로 별칭': lambda d: d['sentences'][0].update(file='./README.md'),
            '다른 숫자의 일부': lambda d: d['sentences'][4].update(caption='다만 아직\n1단계예요.'),
            '카드 링크 글의 숫자': lambda d: d['card'].update(proofLabel='원본 999줄 보기'),
        }
        for name, change in cases.items():
            with self.subTest(name):
                _, errors, _ = self.check(change)
                self.assertTrue(errors, f'{name}: 오류로 잡혀야 해요')

    def test_wrong_line_numbers_are_repaired_not_rejected(self) -> None:
        def shift(d):
            d['sentences'][1]['lines'] = [3, 3]
            d['card']['proofLines'] = [0, 8]
            d['card']['artifact'][0]['code'] = 'demo   input.png'
        draft, errors, warnings = self.check(shift)
        self.assertEqual(errors, [])
        self.assertEqual(draft['sentences'][1]['lines'], [5, 5])
        self.assertEqual(draft['card']['proofLines'], [8, 8])
        self.assertEqual(draft['card']['artifact'][0]['code'], 'demo input.png')
        self.assertEqual(len([w for w in warnings if '고쳤어요' in w or '바꿨어요' in w]), 3)

    def test_only_fetched_repository_files_count_as_evidence(self) -> None:
        (self.src / 'notes.md').write_text('\n'.join(README) + '\n', encoding='utf8')  # 받아 온 목록에 없는 파일
        draft = good_draft()
        draft['sentences'][0]['file'] = 'notes.md'
        self.assertEqual(rm.check_draft(good_draft(), self.src, {}, ['README.md'])[0], [])
        self.assertTrue(rm.check_draft(draft, self.src, {}, ['README.md'])[0])


class Timing(unittest.TestCase):
    def test_cut_prefers_the_long_pause_at_the_sentence_end(self) -> None:
        # 3문장, 문장 안의 짧은 쉼(0.1초)과 문장 끝의 긴 쉼(0.5초)이 섞여 있다.
        gaps = [(1.0, 1.1), (2.9, 3.4), (4.4, 4.5), (6.0, 6.5), (7.6, 7.7)]
        cuts = rm.sentence_cuts(9.0, gaps, [10, 10, 10])
        self.assertEqual([round(c, 2) for c in cuts], [3.15, 6.25])

    def test_cut_leaves_pauses_for_the_sentences_after_it(self) -> None:
        # 쉼이 딱 두 개: 첫 경계가 뒤쪽의 긴 쉼을 가져가면 둘째 경계를 둘 곳이 없다.
        self.assertEqual([round(c, 2) for c in rm.sentence_cuts(5.0, [(1.0, 1.2), (2.2, 2.6)], [10, 10, 10])], [1.1, 2.4])

    def test_cut_keeps_later_pauses_far_enough_apart(self) -> None:
        # 뒤에 쉼이 둘 남아도 서로 0.4초 안이면 경계 하나 몫이다.
        cuts = rm.sentence_cuts(4.0, [(0.9, 1.1), (1.9, 2.1), (2.6, 2.7), (2.8, 2.9)], [10, 10, 10, 10])
        self.assertEqual([round(c, 2) for c in cuts[:2]], [1.0, 2.0])
        self.assertEqual(len(cuts), 3)

    def test_total_is_whole_seconds_with_a_tail(self) -> None:
        self.assertEqual(rm.total_seconds(20.76), 22.0)  # 0.25+20.76=21.01 → 22
        self.assertEqual(rm.total_seconds(21.40), 22.0)  # 21.65 → 끝 여백 0.35
        self.assertEqual(rm.total_seconds(21.50), 23.0)  # 21.75 → 22면 여백 0.25뿐

    def test_heard_score_tolerates_latin_spelling_but_flags_a_cut_sentence(self) -> None:
        speak, caption = '블렌더를 에이아이에 이어 주는 러스트 엠씨피예요.', 'Blender를 AI에 이어 주는\nRust MCP예요.'
        self.assertGreaterEqual(rm.heard_score('블렌더를 AI에 이어주는 러스트 MCP예요.', speak, caption), rm.HEARD_OK)
        self.assertLess(rm.heard_score('설치는 스크립트', '설치는 스크립트 한 줄이에요.', '설치는\n스크립트 한 줄이에요.'), rm.HEARD_OK)
        self.assertEqual(rm.heard_score('', speak, caption), 0.0)

    def test_storyboard_follows_sentence_times(self) -> None:
        draft = good_draft()
        edges = [0.0, 3.0, 6.0, 9.0, 12.0, 15.0]
        times = rm.sentence_times(edges, 16.0)
        board = rm.build_storyboard(draft, 'demo', 'a' * 40, times)
        self.assertEqual(sum(s['seconds'] for s in board['scenes']), 16.0)
        self.assertEqual(board['scenes'][0]['seconds'], 3.25)
        two = board['scenes'][1]['layers'][0]['highlight']
        self.assertEqual([h['match'] for h in two], ['about 2 ms', '3 MB'])
        self.assertLess(two[0]['at'], 3.0)   # 문장 2 구간(장면 시작부터 3초)
        self.assertGreater(two[1]['at'], 3.0)  # 문장 3 구간


class Selection(unittest.TestCase):
    def test_pick_files_takes_readme_first_and_skips_noise(self) -> None:
        tree = [('README.zh-CN.md', 900), ('README.md', 1000), ('LICENSE', 1000), ('src/big.rs', 90_000), ('docs/guide.md', 3000),
                ('examples/hello.rs', 800), ('assets/demo.gif', 500_000), ('assets/favicon.png', 300), ('docs/images/huge.png', 9_000_000),
                ('node_modules/x/README.md', 10)]
        picked = rm.pick_files(tree)
        self.assertEqual(picked[0], 'README.md')
        for path in ('LICENSE', 'docs/guide.md', 'examples/hello.rs', 'assets/demo.gif'):
            self.assertIn(path, picked)
        for path in ('src/big.rs', 'assets/favicon.png', 'docs/images/huge.png', 'node_modules/x/README.md'):
            self.assertNotIn(path, picked)

    def test_readme_images_resolve_relative_and_same_repo_urls(self) -> None:
        tree = {'docs/shot.png', '.github/media/showcase.gif', 'README.md'}
        text = '![a](./docs/shot.png)\n<img src="https://raw.githubusercontent.com/o/n/main/.github/media/showcase.gif" alt="x">\n![b](https://img.shields.io/badge/x.svg)'
        self.assertEqual(rm.readme_images(text, tree), ['docs/shot.png', '.github/media/showcase.gif'])

    def test_eligibility(self) -> None:
        self.assertEqual(rm.eligibility({}, 'MIT OR Apache-2.0'), [])
        self.assertEqual(rm.eligibility({}, '(MIT OR Apache-2.0)'), [])
        self.assertTrue(rm.eligibility({}, '(MIT'))
        self.assertTrue(rm.eligibility({}, 'MIT Apache-2.0'))
        self.assertTrue(rm.eligibility({}, 'NOASSERTION'))
        self.assertTrue(rm.eligibility({}, 'MIT AND Proprietary'))
        self.assertTrue(rm.eligibility({'archived': True}, 'MIT'))
        self.assertTrue(rm.eligibility({'fork': True}, 'MIT'))


class Record(unittest.TestCase):
    def setUp(self) -> None:
        self.source = {'fullName': 'acme/demo', 'id': 42, 'commit': 'a' * 40, 'license': 'MIT', 'licenseBasis': 'GitHub 라이선스 API', 'licenseFile': 'LICENSE'}
        self.security = {'ruleVersion': 6, 'verdict': 'clean', 'releaseLure': False, 'checkedAt': '2026-12-08T00:00:00Z'}
        draft = good_draft()
        times = rm.sentence_times([0.0, 3.0, 6.0, 9.0, 12.0, 15.0], 16.0)
        self.dub = {'total': 16.0, 'cues': [[round(a, 2), round(b, 2), s['caption']] for (a, b), s in zip(times, draft['sentences'])]}
        self.record = rm.build_record(draft, self.source, self.security, self.dub, {'label': '합성 목소리'}, 'demo', 80, 'test-model', '2026-12-08')

    def test_community_keeps_unrounded_score_and_transcript(self) -> None:
        sample = {'score': 26 / 29, 'heard': '확인할 문장'}
        self.assertEqual(rm.speech_evidence(sample, False), {'score': .9})
        self.assertLess(rm.speech_evidence(sample, True)['score'], .9)
        self.assertEqual(rm.speech_evidence(sample, True)['heard'], sample['heard'])

    def test_community_requires_opt_in_at_drafting_and_assembly(self) -> None:
        packed = {'draft': good_draft(), 'community': True}
        self.source['meta'] = {'language': 'Rust'}
        with mock.patch.dict(rm.os.environ, {'REEL_COMMUNITY_DRAFT': '0'}):
            base = rm.draft_brief(self.source)
            self.assertEqual(rm.community_evidence(packed, self.source, self.record), {})
            self.assertNotIn('language', self.record['repo'])
        with mock.patch.dict(rm.os.environ, {'REEL_COMMUNITY_DRAFT': '1'}):
            self.assertNotEqual(rm.draft_brief(self.source), base)
            self.assertEqual(rm.community_evidence({'draft': good_draft()}, self.source, self.record), {})
            evidence = rm.community_evidence(packed, self.source, self.record)
            self.assertEqual(evidence['scenes'][1], {'sentences': [2, 3], 'visual': False})
            self.assertEqual(self.record['repo']['language'], 'Rust')

    def test_record_is_held_and_links_point_at_the_pinned_commit(self) -> None:
        self.assertEqual(self.record['status'], 'held')
        self.assertEqual(self.record['card']['proofUrl'], f'https://github.com/acme/demo/blob/{"a" * 40}/README.md#L8-L8')
        links = [b['href'] for b in self.record['longRead']['blocks'] if b['kind'] == 'link']
        self.assertTrue(all(f'/blob/{"a" * 40}/' in href for href in links))
        self.assertEqual(self.record['cues'][0][0], 0.0)
        self.assertEqual(self.record['cues'][-1][1], 16.0)

    @unittest.skipUnless(rm.shutil.which('node'), 'node가 없으면 게이트를 돌릴 수 없다')
    def test_record_passes_the_feed_gate_once_approved_and_fails_when_tampered(self) -> None:
        self.assertEqual(rm.gate_reasons(self.record), [])
        bad = copy.deepcopy(self.record)
        bad['review']['security']['verdict'] = 'suspicious'
        self.assertTrue(rm.gate_reasons(bad))

    def test_install_takes_only_the_reviewed_passing_draft(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work, content = Path(tmp) / 'work', Path(tmp) / 'content'
            out = work / 'demo' / 'out'
            out.mkdir(parents=True)
            rm.save(out / 'reel.json', self.record)
            (out / 'video.mp4').write_bytes(b'v')
            (out / 'poster.webp').write_bytes(b'p')
            files = {name: rm.sha256(out / name) for name in rm.INSTALLED}
            argv = ['install', 'demo', '--work', str(work), '--content', str(content)]
            rm.save(out / 'report.json', {'gate': '제외 사유: 영상 길이 없음', 'files': files})
            self.assertEqual(rm.main(argv), 1)
            rm.save(out / 'report.json', {'gate': '통과(approved 가정)', 'files': files})
            (out / 'video.mp4').write_bytes(b'other')  # 점검한 뒤 바뀐 파일
            self.assertEqual(rm.main(argv), 1)
            self.assertFalse((content / 'demo').exists())
            (out / 'video.mp4').write_bytes(b'v')
            self.assertEqual(rm.main(argv), 0)
            installed = json.loads((content / 'demo' / 'reel.json').read_text('utf8'))
            self.assertEqual((installed['status'], installed['review']['reasons']), ('approved', []))
            self.assertEqual(rm.main(argv), 1)  # 이미 있음
            self.assertEqual(rm.main([*argv, '--replace']), 0)
            self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()), ['content', 'work'])  # 임시 폴더가 남지 않는다
            original = Path.rename
            with mock.patch.object(Path, 'rename', lambda self, to: (_ for _ in ()).throw(OSError('잠김')) if self.name.endswith('.installing') else original(self, to)):
                self.assertEqual(rm.main([*argv, '--replace']), 1)  # 바꾸다 실패하면 원래 편이 남는다
            self.assertTrue((content / 'demo' / 'reel.json').is_file())
            self.assertEqual(rm.main(['install', '../demo', '--work', str(work), '--content', str(content)]), 1)

    def test_a_rejected_security_verdict_is_not_reused_as_a_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'demo'
            (work / 'source').mkdir(parents=True)
            (work / 'source' / 'README.md').write_text('x\n', encoding='utf8')
            rm.save(work / 'source.json', {**self.source, 'readme': 'README.md', 'meta': {}, 'releaseAssets': []})
            ran = []
            verdict = {'ruleVersion': 6, 'verdict': 'malicious', 'signals': ['lure'], 'releaseLure': False, 'baitLink': None}
            fake = type('R', (), {'returncode': 0, 'stdout': json.dumps(verdict), 'stderr': ''})()
            argv = ['draft', 'acme/demo', '--work', tmp]
            with mock.patch.object(rm, 'run', return_value=fake), mock.patch.dict(rm.RUNNERS, {'draft': lambda *a: ran.append('draft')}):
                self.assertEqual(rm.main(argv), 1)
                self.assertEqual(rm.main(argv), 1)  # 다시 실행해도 판정에서 멈춘다
            self.assertEqual(ran, [])
            self.assertEqual(rm.main(['draft', 'other/demo', '--work', tmp]), 1)  # 같은 이름의 다른 저장소


if __name__ == '__main__':
    unittest.main()
