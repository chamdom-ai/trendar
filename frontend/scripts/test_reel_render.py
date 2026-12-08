"""Trendar 릴스 영상 렌더러 단위·통합 테스트."""

from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from contextlib import redirect_stderr

from PIL import Image

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import reel_render as rr  # noqa: E402

SAMPLE_COMMIT = "35d3900d23d745c5b422c77b14170c0604181c57"
SAMPLE_THEME = {
    "bgTop": "#efe6cf",
    "bgBottom": "#d8ccae",
    "card": "#fffdf5",
    "cardInk": "#1c2329",
    "codeBg": "#fffdf5",
    "codeInk": "#1c2329",
    "highlight": "#f5cf73",
    "muted": "#6b6658",
}


def _env_fonts() -> rr.FontPack | None:
    mono = os.environ.get("REEL_FONT_MONO")
    mono_bold = os.environ.get("REEL_FONT_MONO_BOLD")
    sans = os.environ.get("REEL_FONT_SANS")
    if not (mono and mono_bold and sans):
        return None
    paths = (Path(mono), Path(mono_bold), Path(sans))
    if not all(p.is_file() for p in paths):
        return None
    return rr.FontPack(*paths)


def _has_ffmpeg_and_ffprobe() -> bool:
    return shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def _make_sample_repo(root: Path) -> None:
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "assets").mkdir(parents=True, exist_ok=True)

    # CRLF와 탭이 섞인 코드 파일
    code_content = (
        "def run():\r\n"
        "\tif True:\r\n"
        "\t\tscores = logits[[i for i, _ in legal]]\r\n"
        "\t\t# skipped comment line\r\n"
        "\t\t\tk = int(scores.argmax())\r\n"
        "\t\tout.append(legal[k][1])\r\n"
        "\t\tvery_long_expression = compute_something_with_many_arguments(alpha_value, beta_value, gamma_value, delta_value)\r\n"
    )
    (root / "src" / "engine.py").write_bytes(code_content.encode("utf-8"))

    # 마크다운 표와 굵게 기호가 있는 문서 파일
    doc_content = (
        "# Title\n"
        "| DeepMind puzzle set (10,000 Lichess puzzles) | **74.6%** |\n"
        "Estimated Elo on Stockfish scale: **2109**.\n"
        "Plain line with *single* and `ticks` kept intact.\n"
        "This is a deliberately long documentation paragraph line that must wrap cleanly on word boundaries without splitting ordinary words in half.\n"
    )
    (root / "README.md").write_text(doc_content, encoding="utf-8")

    # 높이를 확실히 넘기는 긴 파일
    overflow_lines = [f"line_{i:02d} = compute_value({i}) + another_term({i * 2})" for i in range(1, 35)]
    (root / "src" / "overflow.py").write_text("\n".join(overflow_lines) + "\n", encoding="utf-8")

    # 정지 PNG (320x180, GIF 끝 프레임 파랑과 뚜렷이 구분되는 노랑)
    static_img = Image.new("RGB", (320, 180), (240, 220, 40))
    static_img.save(root / "assets" / "still.png", format="PNG")

    # 3프레임 애니메이션 GIF (각 200ms = 총 0.6초). Pillow GIF 저장은 투명 프레임을 보존하지 않으므로
    # 프레임마다 불투명한 다른 색을 써서 "어느 프레임이 그려졌는가"를 가장자리·중앙 색으로 구분한다.
    f0 = Image.new("RGB", (160, 90), (220, 40, 40))
    f1 = Image.new("RGB", (160, 90), (250, 250, 240))
    for x in range(40, 120):
        for y in range(20, 70):
            f1.putpixel((x, y), (40, 200, 60))
    f2 = Image.new("RGB", (160, 90), (40, 80, 220))
    f0.save(
        root / "assets" / "demo.gif",
        save_all=True,
        append_images=[f1, f2],
        duration=[200, 200, 200],
        loop=0,
    )


def _base_storyboard(scenes: list[dict], *, poster_at: float = 0.5) -> dict:
    return {
        "reel": "sample",
        "commit": SAMPLE_COMMIT,
        "posterAt": poster_at,
        "theme": dict(SAMPLE_THEME),
        "scenes": scenes,
    }


def _write_sb(path: Path, data: dict) -> Path:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


class StoryboardValidationTests(unittest.TestCase):
    """R2(금지 필드)·R4(없는 파일/줄/문자열/구간)·R5(리포트) 순수 검증."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)
        self.repo = self.tmp_path / "repo"
        _make_sample_repo(self.repo)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_r2_read_lines_preserves_source_with_crlf_and_raw_tabs(self) -> None:
        lines = rr.read_lines(self.repo / "src" / "engine.py", [(3, 3), (5, 6)])
        self.assertEqual([ln.number for ln in lines], [3, 5, 6])
        self.assertEqual([ln.gap_before for ln in lines], [False, True, False])
        # CRLF만 정리하고 탭은 치환하지 않는다.
        self.assertEqual(lines[0].text, "\t\tscores = logits[[i for i, _ in legal]]")
        self.assertEqual(lines[1].text, "\t\t\tk = int(scores.argmax())")
        self.assertEqual(lines[2].text, "\t\tout.append(legal[k][1])")

        dedented = rr.dedent_lines(lines)
        self.assertEqual(
            [ln.text for ln in dedented],
            [
                "scores = logits[[i for i, _ in legal]]",
                "\tk = int(scores.argmax())",
                "out.append(legal[k][1])",
            ],
        )

        # 공백만 있는 줄도 통째로 비우지 않고 공통 접두부만 제거한다.
        ws_lines = [
            rr.SourceLine(1, "    alpha"),
            rr.SourceLine(2, "      "),
            rr.SourceLine(3, "  "),
            rr.SourceLine(4, "    beta"),
        ]
        self.assertEqual(
            [ln.text for ln in rr.dedent_lines(ws_lines)],
            ["alpha", "  ", "  ", "beta"],
        )

    def test_r2_doc_strip_only_removes_allowed_markdown_symbols(self) -> None:
        # strip 없음: 원문 그대로
        raw_plain = rr.read_lines(self.repo / "README.md", [(4, 4)])[0].text
        self.assertEqual(rr.strip_doc_line(raw_plain, None), raw_plain)

        # markdown: **만 제거
        raw_md = rr.read_lines(self.repo / "README.md", [(3, 3)])[0].text
        self.assertEqual(
            rr.strip_doc_line(raw_md, "markdown"),
            "Estimated Elo on Stockfish scale: 2109.",
        )

        # markdown-table: | 와 ** 만 제거, 공백 추가·변형 없음
        raw_tbl = rr.read_lines(self.repo / "README.md", [(2, 2)])[0].text
        stripped_tbl = rr.strip_doc_line(raw_tbl, "markdown-table")
        self.assertEqual(stripped_tbl, " DeepMind puzzle set (10,000 Lichess puzzles)  74.6% ")
        self.assertEqual(stripped_tbl, raw_tbl.replace("**", "").replace("|", ""))
        self.assertEqual(rr.strip_doc_line("|a|b|", "markdown-table"), "ab")
        self.assertEqual(rr.strip_doc_line("|**a**|b|", "markdown-table"), "ab")
        # 링크는 보이는 글자만 남긴다(주소·괄호 제거)
        self.assertEqual(
            rr.strip_doc_line("from the public [Lichess database](https://database.lichess.org/#evals).", "markdown"),
            "from the public Lichess database.",
        )
        self.assertEqual(
            rr.strip_doc_line("See [chess](https://en.wikipedia.org/wiki/Pawn_(chess)) today", "markdown"),
            "See chess today",
        )

    def test_r2_rejects_free_text_and_unknown_keys(self) -> None:
        valid_layer = {"type": "doc", "file": "README.md", "lines": [[3, 3]]}

        for bad_key in ("text", "caption", "label", "unknownField"):
            with self.subTest(location="layer", key=bad_key):
                layer = dict(valid_layer)
                layer[bad_key] = "임의 문구"
                sb_path = _write_sb(
                    self.tmp_path / f"bad_layer_{bad_key}.json",
                    _base_storyboard([{"seconds": 2, "layers": [layer]}]),
                )
                with self.assertRaises(rr.StoryboardError) as ctx:
                    rr.load_storyboard(sb_path, self.repo)
                self.assertIn("scenes[0].layers[0]", str(ctx.exception))
                self.assertIn(bad_key, str(ctx.exception))

        # 최상위 및 장면 수준의 금지 필드·제거된 fps 필드 거부
        bad_root = _base_storyboard([{"seconds": 2, "layers": [valid_layer]}])
        bad_root["text"] = "임의 제목"
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.load_storyboard(_write_sb(self.tmp_path / "bad_root.json", bad_root), self.repo)
        self.assertIn("text", str(ctx.exception))

        bad_fps = _base_storyboard([{"seconds": 2, "layers": [valid_layer]}])
        bad_fps["fps"] = 30
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.load_storyboard(_write_sb(self.tmp_path / "bad_fps.json", bad_fps), self.repo)
        self.assertIn("fps", str(ctx.exception))

        bad_scene = _base_storyboard([{"seconds": 2, "caption": "임의 설명", "layers": [valid_layer]}])
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.load_storyboard(_write_sb(self.tmp_path / "bad_scene.json", bad_scene), self.repo)
        self.assertIn("scenes[0]", str(ctx.exception))

    def test_fullmatch_rejects_trailing_newline_in_commit_and_color(self) -> None:
        valid_layer = {"type": "doc", "file": "README.md", "lines": [[3, 3]]}

        for label, bad_commit in (
            ("trailing_lf", SAMPLE_COMMIT + "\n"),
            ("uppercase", SAMPLE_COMMIT.upper()),
        ):
            with self.subTest(commit=label):
                sb = _base_storyboard([{"seconds": 1, "layers": [valid_layer]}])
                sb["commit"] = bad_commit
                with self.assertRaises(rr.StoryboardError) as ctx:
                    rr.load_storyboard(_write_sb(self.tmp_path / f"commit_{label}.json", sb), self.repo)
                self.assertIn("root.commit", str(ctx.exception))

        sb_color = _base_storyboard([{"seconds": 1, "layers": [valid_layer]}])
        sb_color["theme"]["bgTop"] = "#efe6cf\n"
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.load_storyboard(_write_sb(self.tmp_path / "color_lf.json", sb_color), self.repo)
        self.assertIn("root.theme.bgTop", str(ctx.exception))

    def test_total_frames_uses_fixed_fps_and_minimum_one(self) -> None:
        valid_layer = {"type": "doc", "file": "README.md", "lines": [[3, 3]]}
        sb_short = rr.load_storyboard(
            _write_sb(
                self.tmp_path / "short.json",
                _base_storyboard([{"seconds": 0.01, "layers": [valid_layer]}], poster_at=0.0),
            ),
            self.repo,
        )
        self.assertEqual(sb_short.total_frames, 1)

        sb_one_sec = rr.load_storyboard(
            _write_sb(
                self.tmp_path / "one_sec.json",
                _base_storyboard([{"seconds": 1.0, "layers": [valid_layer]}], poster_at=0.5),
            ),
            self.repo,
        )
        self.assertEqual(sb_one_sec.total_frames, 30)

    def test_r4_missing_file_raises_error_with_location(self) -> None:
        sb = _base_storyboard(
            [{"seconds": 2, "layers": [{"type": "code", "file": "src/missing.py", "lines": [[1, 1]]}]}]
        )
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.load_storyboard(_write_sb(self.tmp_path / "missing_file.json", sb), self.repo)
        msg = str(ctx.exception)
        self.assertIn("scenes[0].layers[0]", msg)
        self.assertIn("src/missing.py", msg)

    def test_r4_invalid_line_ranges_raise_error(self) -> None:
        # 파일 끝(7줄) 초과
        sb_oob = _base_storyboard(
            [{"seconds": 2, "layers": [{"type": "code", "file": "src/engine.py", "lines": [[6, 8]]}]}]
        )
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.load_storyboard(_write_sb(self.tmp_path / "oob_lines.json", sb_oob), self.repo)
        self.assertIn("scenes[0].layers[0]", str(ctx.exception))

        # 겹치는 범위
        sb_overlap = _base_storyboard(
            [
                {
                    "seconds": 2,
                    "layers": [{"type": "code", "file": "src/engine.py", "lines": [[2, 4], [4, 5]]}],
                }
            ]
        )
        with self.assertRaises(rr.StoryboardError):
            rr.load_storyboard(_write_sb(self.tmp_path / "overlap.json", sb_overlap), self.repo)

        # highlight.line이 선택 범위 밖
        sb_hl_line = _base_storyboard(
            [
                {
                    "seconds": 2,
                    "layers": [
                        {
                            "type": "code",
                            "file": "src/engine.py",
                            "lines": [[3, 3]],
                            "highlight": [{"at": 0.5, "line": 5}],
                        }
                    ],
                }
            ]
        )
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.load_storyboard(_write_sb(self.tmp_path / "hl_line.json", sb_hl_line), self.repo)
        self.assertIn("highlight[0]", str(ctx.exception))

    def test_r4_missing_and_whitespace_only_highlight_match_raises_error(self) -> None:
        # strip 전의 **2109**, 존재하지 않는 문자열, 빈/공백만 있는 match 모두 오류
        for bad_match in ("9999", "**2109**", "", "   ", "\t\u3000"):
            with self.subTest(match=bad_match):
                sb = _base_storyboard(
                    [
                        {
                            "seconds": 2,
                            "layers": [
                                {
                                    "type": "doc",
                                    "file": "README.md",
                                    "lines": [[3, 3]],
                                    "strip": "markdown",
                                    "highlight": [{"at": 0.5, "match": bad_match}],
                                }
                            ],
                        }
                    ]
                )
                with self.assertRaises(rr.StoryboardError) as ctx:
                    rr.load_storyboard(_write_sb(self.tmp_path / "bad_match.json", sb), self.repo)
                self.assertIn("scenes[0].layers[0].highlight[0]", str(ctx.exception))

    def test_r4_out_of_range_media_intervals_and_unsupported_clip_formats(self) -> None:
        # 지원하지 않는 형식(.mp4, .bmp) 픽스처
        (self.repo / "assets" / "clip.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom")
        Image.new("RGB", (64, 64), (10, 20, 30)).save(self.repo / "assets" / "unsupported.bmp", format="BMP")

        # GIF 길이는 0.6초: to=1.2, from<0, from>=to, 정지 PNG에 from/to 지정, 미지원 형식 모두 오류
        cases = [
            ("to_exceeds_duration", {"type": "clip", "file": "assets/demo.gif", "from": 0.1, "to": 1.2}),
            ("negative_from", {"type": "clip", "file": "assets/demo.gif", "from": -0.1, "to": 0.4}),
            ("from_ge_to", {"type": "clip", "file": "assets/demo.gif", "from": 0.4, "to": 0.4}),
            ("still_with_range", {"type": "clip", "file": "assets/still.png", "from": 0.0, "to": 0.5}),
            ("mp4_rejected", {"type": "clip", "file": "assets/clip.mp4", "from": 0.0, "to": 1.0}),
            ("bmp_rejected", {"type": "clip", "file": "assets/unsupported.bmp"}),
        ]
        for name, layer in cases:
            with self.subTest(case=name):
                sb = _base_storyboard([{"seconds": 1, "layers": [layer]}])
                with self.assertRaises(rr.StoryboardError) as ctx:
                    rr.load_storyboard(_write_sb(self.tmp_path / f"{name}.json", sb), self.repo)
                msg = str(ctx.exception)
                self.assertIn("scenes[0].layers[0]", msg)
                self.assertIn(Path(layer["file"]).name, msg)

    def test_r4_cli_exits_nonzero_without_writing_outputs(self) -> None:
        bad_sb = _write_sb(
            self.tmp_path / "bad_cli.json",
            _base_storyboard(
                [{"seconds": 1, "layers": [{"type": "code", "file": "src/nope.py", "lines": [[1, 1]]}]}]
            ),
        )
        out_dir = self.tmp_path / "out_should_not_exist"
        dummy_font = self.tmp_path / "dummy.ttf"
        dummy_font.write_bytes(b"")
        err_buf = io.StringIO()
        with redirect_stderr(err_buf):
            code = rr.main(
                [
                    str(bad_sb),
                    "--source",
                    str(self.repo),
                    "--out",
                    str(out_dir),
                    "--font-mono",
                    str(dummy_font),
                    "--font-mono-bold",
                    str(dummy_font),
                    "--font-sans",
                    str(dummy_font),
                ]
            )
        self.assertNotEqual(code, 0)
        self.assertIn("src/nope.py", err_buf.getvalue())
        self.assertFalse((out_dir / "video.mp4").exists())
        self.assertFalse((out_dir / "poster.webp").exists())
        self.assertFalse((out_dir / "report.json").exists())

    def test_r5_build_report_records_commit_sha256_lines_and_media_ranges(self) -> None:
        sb_data = _base_storyboard(
            [
                {
                    "seconds": 2,
                    "layers": [
                        {"type": "clip", "file": "assets/demo.gif", "from": 0.0, "to": 0.6},
                        {
                            "type": "code",
                            "file": "src/engine.py",
                            "lines": [[3, 3], [5, 6]],
                            "highlight": [{"at": 0.2, "line": 3}],
                        },
                        {
                            "type": "doc",
                            "file": "README.md",
                            "lines": [[2, 2]],
                            "strip": "markdown-table",
                            "highlight": [{"at": 1.0, "match": "74.6%"}],
                        },
                    ],
                }
            ],
            poster_at=1.0,
        )
        sb = rr.load_storyboard(_write_sb(self.tmp_path / "r5.json", sb_data), self.repo)
        report = rr.build_report(sb)

        self.assertEqual(report["commit"], SAMPLE_COMMIT)
        self.assertEqual(report["reel"], "sample")
        self.assertEqual(report["fps"], 30)
        self.assertEqual(report["duration"], 2.0)
        self.assertEqual(report["frames"], 60)

        expected_hashes = {
            rel: hashlib.sha256((self.repo / rel).read_bytes()).hexdigest()
            for rel in ("assets/demo.gif", "src/engine.py", "README.md")
        }
        by_type = {src["type"]: src for src in report["sources"]}
        self.assertEqual(by_type["clip"]["file"], "assets/demo.gif")
        self.assertEqual(by_type["clip"]["sha256"], expected_hashes["assets/demo.gif"])
        self.assertEqual(by_type["clip"]["mediaRange"], [0.0, 0.6])

        self.assertEqual(by_type["code"]["file"], "src/engine.py")
        self.assertEqual(by_type["code"]["sha256"], expected_hashes["src/engine.py"])
        self.assertEqual(by_type["code"]["lines"], [[3, 3], [5, 6]])

        self.assertEqual(by_type["doc"]["file"], "README.md")
        self.assertEqual(by_type["doc"]["sha256"], expected_hashes["README.md"])
        self.assertEqual(by_type["doc"]["lines"], [[2, 2]])


class LayoutAndRenderTests(unittest.TestCase):
    """글꼴이 필요한 R2(그려질 글자=원문)·R3(배치 상한/하한/넘침)·프레임 합성·R1 통합 테스트."""

    fonts: rr.FontPack | None = None

    @classmethod
    def setUpClass(cls) -> None:
        cls.fonts = _env_fonts()

    def setUp(self) -> None:
        if self.fonts is None:
            self.skipTest("REEL_FONT_MONO / REEL_FONT_MONO_BOLD / REEL_FONT_SANS 환경변수가 필요합니다")
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)
        self.repo = self.tmp_path / "repo"
        _make_sample_repo(self.repo)

    def tearDown(self) -> None:
        if hasattr(self, "_tmp"):
            self._tmp.cleanup()

    def _assert_doc_chunks_preserve_source(
        self,
        spans: list[tuple[str, int, int]],
        original: str,
    ) -> None:
        rebuilt: list[str] = []
        cursor = 0
        for text, start, end in spans:
            self.assertGreaterEqual(start, cursor)
            self.assertLessEqual(start, end)
            self.assertEqual(text, original[start:end])
            skipped = original[cursor:start]
            self.assertTrue(
                all(ch.isspace() for ch in skipped),
                f"조각 사이 버려진 구간에 공백 외 문자가 있습니다: {skipped!r}",
            )
            rebuilt.append(skipped)
            rebuilt.append(text)
            cursor = end
        tail = original[cursor:]
        self.assertTrue(
            all(ch.isspace() for ch in tail),
            f"줄 끝 버려진 구간에 공백 외 문자가 있습니다: {tail!r}",
        )
        rebuilt.append(tail)
        self.assertEqual("".join(rebuilt), original)

    def test_r2_and_r3_layout_bounds_wrapping_and_source_text_fidelity(self) -> None:
        assert self.fonts is not None
        sb_data = _base_storyboard(
            [
                {
                    "seconds": 2,
                    "layers": [
                        {
                            "type": "code",
                            "file": "src/engine.py",
                            "lines": [[3, 3], [5, 7]],
                            "highlight": [{"at": 0.0, "line": 3}, {"at": 1.0, "line": 7}],
                        },
                        {
                            "type": "doc",
                            "file": "README.md",
                            "lines": [[5, 5]],
                            "highlight": [{"at": 0.5, "match": "word boundaries"}],
                        },
                    ],
                }
            ]
        )
        sb = rr.load_storyboard(_write_sb(self.tmp_path / "layout.json", sb_data), self.repo)
        boxes = rr.layout_scene(sb.scenes[0], self.fonts)
        self.assertEqual(len(boxes), 2)

        # R3: 모든 박스가 안전 구역(x 90~990, y 389~1253) 안에 있고 글자 크기 >= 32
        for box in boxes:
            self.assertGreaterEqual(box.x, rr.CONTENT_X0)
            self.assertLessEqual(box.x + box.w, rr.CONTENT_X1)
            self.assertGreaterEqual(box.y, rr.CONTENT_Y0)
            self.assertLessEqual(box.y + box.h, rr.CONTENT_Y1)
            assert box.font_size is not None
            self.assertGreaterEqual(box.font_size, rr.MIN_FONT_SIZE)
            for ln in box.lines:
                for chunk in ln.chunks:
                    self.assertGreaterEqual(chunk.x, box.x + rr.CARD_PADDING - 1e-6)
                    self.assertLessEqual(chunk.x + chunk.w, box.x + box.w - rr.CARD_PADDING + 1.0)

        # 레이어 간격 28px 및 세로 가운데 정렬 검증
        self.assertEqual(boxes[1].y - (boxes[0].y + boxes[0].h), rr.LAYER_GAP)
        total_h = (boxes[1].y + boxes[1].h) - boxes[0].y
        expected_top = rr.CONTENT_Y0 + (rr.CONTENT_HEIGHT - total_h) // 2
        self.assertEqual(boxes[0].y, expected_top)

        # R2: code 긴 줄이 줄바꿈·들여쓰기되어도 이어 붙이면 원문(공통 들여쓰기 제거본)과 100% 일치
        code_box = boxes[0]
        assert code_box.font_size is not None
        long_code_line = code_box.lines[-1]
        self.assertGreater(len(long_code_line.chunks), 1)
        self.assertTrue(long_code_line.chunks[1].is_continuation)
        self.assertGreater(long_code_line.chunks[1].x, long_code_line.chunks[0].x)
        expected_dedented = rr.dedent_lines(
            rr.read_lines(self.repo / "src" / "engine.py", [(3, 3), (5, 7)])
        )
        for laid, expected in zip(code_box.lines, expected_dedented):
            self.assertEqual("".join(c.text for c in laid.chunks), expected.text)

        # 탭은 원문 문자로 유지되고 4칸 탭 정지점으로 폭이 계산된다.
        mono_font = self.fonts.get("mono", code_box.font_size)
        tabbed_line = code_box.lines[1]
        self.assertTrue(tabbed_line.chunks[0].text.startswith("\t"))
        self.assertAlmostEqual(
            tabbed_line.chunks[0].w,
            float(mono_font.getlength("    k = int(scores.argmax())")),
            places=3,
        )
        self.assertAlmostEqual(
            rr._measure_text("a\tb", mono_font),
            float(mono_font.getlength("a   b")),
            places=3,
        )
        self.assertAlmostEqual(
            rr._measure_text("abcd\te", mono_font),
            float(mono_font.getlength("abcd    e")),
            places=3,
        )

        # code 생략 표시는 일반 코드 줄과 같은 줄 높이를 사용한다.
        c_ascent, c_descent = mono_font.getmetrics()
        c_line_h = c_ascent + c_descent
        c_line_step = round(c_line_h * rr.CODE_LINE_HEIGHT_RATIO)
        self.assertAlmostEqual(
            code_box.lines[1].chunks[0].y - code_box.lines[0].chunks[-1].y,
            2 * c_line_step,
            places=3,
        )
        assert code_box.lines[1].ellipsis_y is not None
        self.assertAlmostEqual(
            code_box.lines[1].ellipsis_y,
            code_box.lines[0].chunks[-1].y + c_line_step + c_line_h / 2.0,
            places=3,
        )

        # R2: doc 긴 줄이 단어 단위로 줄바꿈되며 버려진 구간 포함 이어 붙이면 원문과 100% 일치
        doc_box = boxes[1]
        doc_line = doc_box.lines[0]
        self.assertGreater(len(doc_line.chunks), 1)
        original_doc_line = rr.read_lines(self.repo / "README.md", [(5, 5)])[0].text
        self.assertEqual(doc_line.source_text, original_doc_line)
        self._assert_doc_chunks_preserve_source(
            [(c.text, c.src_start, c.src_end) for c in doc_line.chunks],
            original_doc_line,
        )

    def test_r2_doc_wrap_preserves_source_with_multiple_and_unicode_spaces(self) -> None:
        assert self.fonts is not None
        font = self.fonts.get("sans", rr.DEFAULT_FONT_SIZE, weight=500)
        original = (
            "  alpha   beta\u3000gamma\u00a0delta   "
            "epsilon\tzeta\u3000eta   theta   iota\u00a0kappa  "
        )
        wrapped = rr._wrap_doc_line(original, max_w=360.0, font=font)
        self.assertGreater(len(wrapped), 2)
        self._assert_doc_chunks_preserve_source(wrapped, original)
        # 줄 안에 남은 다중 공백은 압축되지 않고 그대로 보존된다.
        self.assertTrue(any("   " in text for text, _, _ in wrapped))

    def test_doc_ellipsis_and_muted_dot_rendering(self) -> None:
        assert self.fonts is not None
        sb_data = _base_storyboard(
            [
                {
                    "seconds": 1,
                    "layers": [
                        {
                            "type": "doc",
                            "file": "README.md",
                            "lines": [[1, 1], [3, 3]],
                            "strip": "markdown",
                        }
                    ],
                }
            ],
            poster_at=0.0,
        )
        sb = rr.load_storyboard(_write_sb(self.tmp_path / "doc_ellipsis.json", sb_data), self.repo)
        boxes = rr.layout_scene(sb.scenes[0], self.fonts)
        doc_box = boxes[0]
        assert doc_box.font_size is not None
        sans_font = self.fonts.get("sans", doc_box.font_size, weight=500)
        ascent, descent = sans_font.getmetrics()
        line_h = ascent + descent
        line_step = round(line_h * rr.DOC_LINE_HEIGHT_RATIO)

        self.assertTrue(doc_box.lines[1].gap_before)
        assert doc_box.lines[1].ellipsis_y is not None
        self.assertAlmostEqual(
            doc_box.lines[1].chunks[0].y - doc_box.lines[0].chunks[-1].y,
            2 * line_step,
            places=3,
        )
        self.assertAlmostEqual(
            doc_box.lines[1].ellipsis_y,
            doc_box.lines[0].chunks[-1].y + line_step + line_h / 2.0,
            places=3,
        )

        # 점 지름 7px, theme.muted 색으로 실제로 그려지는지 픽셀 확인
        frame = rr.draw_frame(sb, [boxes], 0.0)
        cx = doc_box.x + rr.CARD_PADDING + 8
        cy = round(doc_box.lines[1].ellipsis_y)
        self.assertEqual(frame.getpixel((cx, cy)), sb.theme.muted)
        self.assertEqual(frame.getpixel((cx - 3, cy)), sb.theme.muted)
        self.assertEqual(frame.getpixel((cx + 3, cy)), sb.theme.muted)
        self.assertEqual(frame.getpixel((cx - 4, cy)), sb.theme.card)
        self.assertEqual(frame.getpixel((cx + 4, cy)), sb.theme.card)

    def test_missing_glyph_in_font_raises_storyboard_error(self) -> None:
        assert self.fonts is not None
        (self.repo / "src" / "korean.py").write_text("x = 1\n# 한\n", encoding="utf-8")
        sb_data = _base_storyboard(
            [
                {
                    "seconds": 1,
                    "layers": [
                        {"type": "code", "file": "src/korean.py", "lines": [[1, 2]]},
                    ],
                }
            ],
            poster_at=0.0,
        )
        sb = rr.load_storyboard(_write_sb(self.tmp_path / "missing_glyph.json", sb_data), self.repo)
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.layout_scene(sb.scenes[0], self.fonts)
        msg = str(ctx.exception)
        self.assertIn("src/korean.py", msg)
        self.assertIn(":2", msg)
        self.assertIn("U+D55C", msg)

    def test_r3_overflowing_scene_raises_storyboard_error(self) -> None:
        assert self.fonts is not None
        sb_data = _base_storyboard(
            [
                {
                    "seconds": 2,
                    "layers": [
                        {"type": "code", "file": "src/overflow.py", "lines": [[1, 30]]},
                    ],
                }
            ]
        )
        sb = rr.load_storyboard(_write_sb(self.tmp_path / "overflow.json", sb_data), self.repo)
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.layout_scene(sb.scenes[0], self.fonts)
        self.assertIn("scenes[0]", str(ctx.exception))

    def test_gif_frame_timing_and_scene_crossfade_rendering(self) -> None:
        assert self.fonts is not None
        sb_data = _base_storyboard(
            [
                {
                    "seconds": 1.0,
                    "layers": [{"type": "clip", "file": "assets/demo.gif", "from": 0.0, "to": 0.6}],
                },
                {
                    "seconds": 1.0,
                    "layers": [{"type": "clip", "file": "assets/still.png"}],
                },
            ],
            poster_at=0.5,
        )
        sb = rr.load_storyboard(_write_sb(self.tmp_path / "anim.json", sb_data), self.repo)
        layouts = [rr.layout_scene(s, self.fonts) for s in sb.scenes]
        renderer = rr.SceneRenderer(sb, layouts)

        clip_box = layouts[0][0]
        center_px = (clip_box.x + clip_box.w // 2, clip_box.y + clip_box.h // 2)
        corner_px = (clip_box.x + 30, clip_box.y + 30)

        # t=0.05 -> GIF 프레임 0 (빨강)
        img_start = rr.draw_frame(sb, layouts, 0.05, renderer=renderer)
        r0, g0, b0 = img_start.getpixel(center_px)
        self.assertGreater(r0, 180)
        self.assertLess(g0, 80)

        # t=0.5 -> GIF 프레임 1 (중앙 초록, 가장자리는 밝은 색 — 프레임 0의 빨강이 남으면 안 됨)
        img_mid = rr.draw_frame(sb, layouts, 0.5, renderer=renderer)
        rm, gm, bm = img_mid.getpixel(center_px)
        self.assertGreater(gm, 160)
        self.assertLess(rm, 80)
        rc, gc, bc = img_mid.getpixel(corner_px)
        # 프레임 1의 가장자리 색(250,250,240)에 가까워야 함
        self.assertGreater(gc, 200)
        self.assertGreater(bc, 200)

        # t=1.0(경계 정중앙): 장면 0 끝(파랑)과 장면 1(still.png) 50% 교차 페이드
        img_before = rr.draw_frame(sb, layouts, 0.80, renderer=renderer)
        img_cross = rr.draw_frame(sb, layouts, 1.00, renderer=renderer)
        img_after = rr.draw_frame(sb, layouts, 1.25, renderer=renderer)
        p_before = img_before.getpixel(center_px)
        p_cross = img_cross.getpixel(center_px)
        p_after = img_after.getpixel(center_px)
        for ch in range(3):
            expected_mid = (p_before[ch] + p_after[ch]) / 2.0
            self.assertAlmostEqual(p_cross[ch], expected_mid, delta=15)

    def test_render_atomic_keeps_existing_out_on_poster_save_failure(self) -> None:
        assert self.fonts is not None
        if shutil.which("ffmpeg") is None:
            self.skipTest("ffmpeg가 없어 원자적 출력 테스트를 건너뜁니다")

        sb_data = _base_storyboard(
            [
                {
                    "seconds": 0.2,
                    "layers": [{"type": "clip", "file": "assets/still.png"}],
                }
            ],
            poster_at=0.1,
        )
        sb = rr.load_storyboard(_write_sb(self.tmp_path / "atomic.json", sb_data), self.repo)
        out_dir = self.tmp_path / "atomic_out"
        out_dir.mkdir()
        existing_poster = out_dir / "poster.webp"
        existing_report = out_dir / "report.json"
        existing_poster.write_bytes(b"old-poster")
        existing_report.write_text('{"old": true}\n', encoding="utf-8")

        with mock.patch.object(Image.Image, "save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                rr.render(sb, out_dir, self.fonts)

        self.assertEqual(existing_poster.read_bytes(), b"old-poster")
        self.assertEqual(existing_report.read_text(encoding="utf-8"), '{"old": true}\n')
        self.assertFalse((out_dir / "video.mp4").exists())
        self.assertEqual(list(self.tmp_path.glob(".atomic_out.tmp-*")), [])

    def test_render_restores_previous_set_when_last_replace_fails(self) -> None:
        assert self.fonts is not None
        if shutil.which("ffmpeg") is None:
            self.skipTest("ffmpeg가 없어 출력 교체 테스트를 건너뜁니다")
        sb_data = _base_storyboard(
            [{"seconds": 0.2, "layers": [{"type": "clip", "file": "assets/still.png"}]}], poster_at=0.1
        )
        sb = rr.load_storyboard(_write_sb(self.tmp_path / "rollback.json", sb_data), self.repo)
        out_dir = self.tmp_path / "rollback_out"
        out_dir.mkdir()
        old = {"video.mp4": b"old-video", "poster.webp": b"old-poster", "report.json": b"old-report"}
        for name, data in old.items():
            (out_dir / name).write_bytes(data)

        real_replace = os.replace

        def failing_replace(src, dst):
            # 새 report.json을 out으로 옮기는 마지막 단계만 실패시킨다.
            if Path(dst) == out_dir / "report.json" and Path(src).parent.name.startswith(".rollback_out.tmp-"):
                raise PermissionError("locked")
            return real_replace(src, dst)

        with mock.patch.object(rr.os, "replace", side_effect=failing_replace):
            with self.assertRaises(PermissionError):
                rr.render(sb, out_dir, self.fonts)

        self.assertEqual({p.name: p.read_bytes() for p in out_dir.iterdir()}, old)

    def test_code_trailing_spaces_do_not_add_rows(self) -> None:
        assert self.fonts is not None
        (self.repo / "src" / "trail.py").write_text("x = 1" + " " * 80 + "\n", encoding="utf-8")
        sb_data = _base_storyboard(
            [{"seconds": 1, "layers": [{"type": "code", "file": "src/trail.py", "lines": [[1, 1]]}]}]
        )
        sb = rr.load_storyboard(_write_sb(self.tmp_path / "trail.json", sb_data), self.repo)
        box = rr.layout_scene(sb.scenes[0], self.fonts)[0]
        self.assertEqual(len(box.lines), 1)
        self.assertEqual(len(box.lines[0].chunks), 1)

    def test_fractional_crop_is_rejected(self) -> None:
        sb_data = _base_storyboard(
            [{"seconds": 1, "layers": [{"type": "clip", "file": "assets/still.png", "crop": [1.1, 1.1, 0.2, 0.2]}]}]
        )
        with self.assertRaises(rr.StoryboardError) as ctx:
            rr.load_storyboard(_write_sb(self.tmp_path / "crop.json", sb_data), self.repo)
        self.assertIn("crop", str(ctx.exception))

    def test_r1_and_r5_integration_render_1s_video_and_ffprobe(self) -> None:
        assert self.fonts is not None
        if not _has_ffmpeg_and_ffprobe():
            self.skipTest("ffmpeg 또는 ffprobe가 없어 통합 인코딩 테스트를 건너뜁니다")

        sb_data = _base_storyboard(
            [
                {
                    "seconds": 0.5,
                    "layers": [
                        {
                            "type": "clip",
                            "file": "assets/demo.gif",
                            "from": 0.0,
                            "to": 0.6,
                            "zoom": {"from": [0, 0, 160, 90], "to": [16, 9, 128, 72]},
                        }
                    ],
                },
                {
                    "seconds": 0.5,
                    "layers": [
                        {
                            "type": "code",
                            "file": "src/engine.py",
                            "lines": [[3, 3], [5, 6]],
                            "highlight": [{"at": 0.0, "line": 3}, {"at": 0.25, "line": 5}],
                        },
                        {
                            "type": "doc",
                            "file": "README.md",
                            "lines": [[2, 2]],
                            "strip": "markdown-table",
                            "highlight": [{"at": 0.1, "match": "74.6%"}],
                        },
                    ],
                },
            ],
            poster_at=0.75,
        )
        sb_path = _write_sb(self.tmp_path / "integration.json", sb_data)
        out_dir = self.tmp_path / "out"

        sb = rr.load_storyboard(sb_path, self.repo)
        rr.render(sb, out_dir, self.fonts)

        video_path = out_dir / "video.mp4"
        poster_path = out_dir / "poster.webp"
        report_path = out_dir / "report.json"
        self.assertTrue(video_path.is_file())
        self.assertTrue(poster_path.is_file())
        self.assertTrue(report_path.is_file())

        # poster.webp 크기 확인
        with Image.open(poster_path) as poster:
            self.assertEqual(poster.size, (1080, 2160))

        # ffprobe로 R1 영상 계약 검증
        probe = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_streams",
                "-show_format",
                "-of",
                "json",
                str(video_path),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        info = json.loads(probe.stdout)
        streams = info["streams"]
        self.assertEqual(len(streams), 1, f"오디오 없는 단일 비디오 스트림이어야 함: {streams}")
        v = streams[0]
        self.assertEqual(v["codec_type"], "video")
        self.assertEqual(v["codec_name"], "h264")
        self.assertEqual(int(v["width"]), 1080)
        self.assertEqual(int(v["height"]), 2160)
        self.assertEqual(v["pix_fmt"], "yuv420p")
        self.assertEqual(v["r_frame_rate"], "30/1")
        if "nb_frames" in v:
            self.assertEqual(int(v["nb_frames"]), 30)
        duration = float(info["format"]["duration"])
        self.assertAlmostEqual(duration, 1.0, delta=1.0 / 30.0 + 0.005)

        # R5: 디스크의 report.json 내용 확인
        saved_report = json.loads(report_path.read_text(encoding="utf-8"))
        self.assertEqual(saved_report["commit"], SAMPLE_COMMIT)
        self.assertEqual(saved_report["frames"], 30)
        files_by_rel = {item["file"]: item for item in saved_report["files"]}
        self.assertEqual(set(files_by_rel.keys()), {"assets/demo.gif", "src/engine.py", "README.md"})
        for rel, item in files_by_rel.items():
            expected_sha = hashlib.sha256((self.repo / rel).read_bytes()).hexdigest()
            self.assertEqual(item["sha256"], expected_sha)


if __name__ == "__main__":
    unittest.main()
