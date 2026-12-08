"""Trendar 릴스 영상 렌더러.

장면 기술 파일(storyboard.json)과 고정 커밋의 저장소 폴더로부터
1080x2160 무음 H.264 MP4, poster.webp, report.json을 생성한다.
"""

from __future__ import annotations

import argparse
from bisect import bisect_right
from dataclasses import dataclass, field
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any

from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageFilter, ImageFont, UnidentifiedImageError

WIDTH = 1080
HEIGHT = 2160
CONTENT_X0 = 90
CONTENT_X1 = 990
CONTENT_WIDTH = CONTENT_X1 - CONTENT_X0
CONTENT_Y0 = 389
CONTENT_Y1 = 1253
CONTENT_HEIGHT = CONTENT_Y1 - CONTENT_Y0

CARD_RADIUS = 24
CARD_PADDING = 32
LAYER_GAP = 28
DEFAULT_FONT_SIZE = 36
MIN_FONT_SIZE = 32
MIN_CLIP_HEIGHT = 180

FPS = 30
TAB_SIZE = 4
TRANSITION_SECONDS = 0.3
HIGHLIGHT_TRANSITION_SECONDS = 0.25

ELLIPSIS_DOT_DIAMETER = 7
ELLIPSIS_DOT_STEP = 16
CODE_LINE_HEIGHT_RATIO = 1.32
DOC_LINE_HEIGHT_RATIO = 1.30
HIGHLIGHT_PAD_X = 6
HIGHLIGHT_PAD_Y = 4
CODE_HIGHLIGHT_PAD_X = 12
HIGHLIGHT_RADIUS = 10

COMMIT_RE = re.compile(r"[0-9a-f]{40}")
HEX_COLOR_RE = re.compile(r"#[0-9a-fA-F]{6}")
ALLOWED_STILL_FORMATS = frozenset({"PNG", "JPEG", "WEBP"})

FORBIDDEN_TEXT_KEYS = frozenset(
    {
        "text",
        "caption",
        "label",
        "title",
        "subtitle",
        "body",
        "content",
        "note",
        "summary",
        "heading",
        "message",
    }
)

TOP_LEVEL_KEYS = frozenset({"reel", "commit", "posterAt", "theme", "scenes"})
THEME_KEYS = frozenset(
    {"bgTop", "bgBottom", "card", "cardInk", "codeBg", "codeInk", "highlight", "muted"}
)
SCENE_KEYS = frozenset({"seconds", "layers"})
CLIP_KEYS = frozenset({"type", "file", "from", "to", "crop", "zoom"})
CODE_KEYS = frozenset({"type", "file", "lines", "highlight"})
DOC_KEYS = frozenset({"type", "file", "lines", "strip", "highlight"})
CODE_HIGHLIGHT_KEYS = frozenset({"at", "line"})
DOC_HIGHLIGHT_KEYS = frozenset({"at", "match"})
ZOOM_KEYS = frozenset({"from", "to"})
VALID_STRIP_MODES = frozenset({"markdown", "markdown-table"})

Rect = tuple[float, float, float, float]
RGB = tuple[int, int, int]


class StoryboardError(Exception):
    """장면 기술 형식·원문·미디어·레이아웃 오류."""


@dataclass(frozen=True)
class SourceLine:
    number: int
    text: str
    gap_before: bool = False


@dataclass(frozen=True)
class Theme:
    bg_top: RGB
    bg_bottom: RGB
    card: RGB
    card_ink: RGB
    code_bg: RGB
    code_ink: RGB
    highlight: RGB
    muted: RGB


@dataclass(frozen=True)
class ZoomSpec:
    from_rect: Rect
    to_rect: Rect


@dataclass(frozen=True)
class MediaInfo:
    kind: str  # "image" | "gif"
    width: int
    height: int
    duration: float | None
    frame_starts: tuple[float, ...] = ()


@dataclass(frozen=True)
class ClipLayer:
    file: str
    path: Path
    sha256: str
    media: MediaInfo
    from_sec: float | None
    to_sec: float | None
    crop: Rect | None = None
    zoom: ZoomSpec | None = None
    type: str = "clip"


@dataclass(frozen=True)
class CodeHighlight:
    at: float
    line: int


@dataclass(frozen=True)
class CodeLayer:
    file: str
    path: Path
    sha256: str
    line_ranges: tuple[tuple[int, int], ...]
    source_lines: tuple[SourceLine, ...]
    highlights: tuple[CodeHighlight, ...]
    type: str = "code"


@dataclass(frozen=True)
class DocHighlight:
    at: float
    match: str


@dataclass(frozen=True)
class DocLayer:
    file: str
    path: Path
    sha256: str
    line_ranges: tuple[tuple[int, int], ...]
    source_lines: tuple[SourceLine, ...]
    strip: str | None
    highlights: tuple[DocHighlight, ...]
    type: str = "doc"


Layer = ClipLayer | CodeLayer | DocLayer


@dataclass(frozen=True)
class Scene:
    index: int
    seconds: float
    layers: tuple[Layer, ...]


@dataclass(frozen=True)
class Storyboard:
    reel: str
    commit: str
    poster_at: float
    theme: Theme
    scenes: tuple[Scene, ...]
    source_dir: Path

    @property
    def total_seconds(self) -> float:
        return sum(scene.seconds for scene in self.scenes)

    @property
    def total_frames(self) -> int:
        return max(1, round(self.total_seconds * FPS))


@dataclass(frozen=True)
class TextChunk:
    text: str
    x: float
    y: float
    w: float
    h: float
    src_start: int
    src_end: int
    is_continuation: bool = False


@dataclass(frozen=True)
class LaidOutLine:
    source_line_number: int
    source_text: str
    chunks: tuple[TextChunk, ...]
    gap_before: bool = False
    ellipsis_y: float | None = None


@dataclass(frozen=True)
class LaidOutHighlight:
    at: float
    rects: tuple[Rect, ...]
    line_number: int | None = None
    match: str | None = None


@dataclass(frozen=True)
class Box:
    layer_index: int
    kind: str  # "clip" | "code" | "doc"
    x: int
    y: int
    w: int
    h: int
    font_size: int | None = None
    lines: tuple[LaidOutLine, ...] = ()
    highlights: tuple[LaidOutHighlight, ...] = ()
    fonts: FontPack | None = field(default=None, repr=False, compare=False)


def _load_cmap(path: Path, kind: str) -> frozenset[int]:
    try:
        tt = TTFont(str(path), lazy=True)
        try:
            cmap = tt.getBestCmap()
        finally:
            tt.close()
    except Exception as exc:
        raise StoryboardError(f"글꼴 cmap을 읽을 수 없습니다 ({kind}): {path} ({exc})") from exc
    if not cmap:
        raise StoryboardError(f"글꼴 cmap이 비어 있습니다 ({kind}): {path}")
    return frozenset(cmap.keys())


class FontPack:
    """렌더링에 쓰는 글꼴 경로와 크기별 캐시."""

    def __init__(self, mono: Path | str, mono_bold: Path | str, sans: Path | str) -> None:
        self.mono_path = Path(mono)
        self.mono_bold_path = Path(mono_bold)
        self.sans_path = Path(sans)
        for label, path in (
            ("--font-mono", self.mono_path),
            ("--font-mono-bold", self.mono_bold_path),
            ("--font-sans", self.sans_path),
        ):
            if not path.is_file():
                raise StoryboardError(f"글꼴 파일을 찾을 수 없습니다 ({label}): {path}")
        self._cache: dict[tuple[str, int, int | None], ImageFont.FreeTypeFont] = {}
        self._cmaps: dict[str, frozenset[int]] = {
            "mono": _load_cmap(self.mono_path, "mono"),
            "mono_bold": _load_cmap(self.mono_bold_path, "mono_bold"),
            "sans": _load_cmap(self.sans_path, "sans"),
        }
        # 시작 시 글꼴 로드 가능 여부를 미리 검증한다.
        self.get("mono", DEFAULT_FONT_SIZE)
        self.get("mono_bold", DEFAULT_FONT_SIZE)
        self.get("sans", DEFAULT_FONT_SIZE, weight=500)

    def cmap(self, kind: str) -> frozenset[int]:
        return self._cmaps[kind]

    def get(self, kind: str, size: int, weight: int | None = None) -> ImageFont.FreeTypeFont:
        key = (kind, size, weight)
        cached = self._cache.get(key)
        if cached is not None:
            return cached
        path = {
            "mono": self.mono_path,
            "mono_bold": self.mono_bold_path,
            "sans": self.sans_path,
        }[kind]
        try:
            font = ImageFont.truetype(str(path), size=size)
        except OSError as exc:
            raise StoryboardError(f"글꼴을 열 수 없습니다 ({kind}): {path} ({exc})") from exc
        if kind == "sans" and weight is not None:
            _apply_variable_weight(font, weight=weight, optical_size=size)
        self._cache[key] = font
        return font


def _apply_variable_weight(font: ImageFont.FreeTypeFont, weight: int, optical_size: int) -> None:
    if not (hasattr(font, "get_variation_axes") and hasattr(font, "set_variation_by_axes")):
        return
    try:
        axes = font.get_variation_axes()
        if not axes:
            return
        values: list[float] = []
        changed = False
        for axis in axes:
            raw_name = axis.get("name", b"")
            name = (
                raw_name.decode("ascii", errors="ignore")
                if isinstance(raw_name, bytes)
                else str(raw_name)
            ).lower()
            minimum = float(axis["minimum"])
            maximum = float(axis["maximum"])
            default = float(axis["default"])
            if name in ("weight", "wght"):
                values.append(max(minimum, min(maximum, float(weight))))
                changed = True
            elif name in ("optical size", "opsz"):
                values.append(max(minimum, min(maximum, float(optical_size))))
            else:
                values.append(default)
        if changed:
            font.set_variation_by_axes(values)
    except (OSError, ValueError, KeyError):
        return


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _check_keys(obj: dict[str, Any], allowed: frozenset[str], loc: str) -> None:
    for key in obj:
        if key in FORBIDDEN_TEXT_KEYS and key not in allowed:
            raise StoryboardError(f"{loc}: 금지된 자유 문구 필드 '{key}' (R2)")
        if key not in allowed:
            raise StoryboardError(f"{loc}: 알 수 없는 키 '{key}'")


def _parse_hex_color(value: Any, loc: str) -> RGB:
    if not isinstance(value, str) or not HEX_COLOR_RE.fullmatch(value):
        raise StoryboardError(f"{loc}: #rrggbb 형식의 색 값이 아닙니다 ({value!r})")
    return (int(value[1:3], 16), int(value[3:5], 16), int(value[5:7], 16))


def _resolve_source_file(source_dir: Path, rel: Any, loc: str) -> tuple[str, Path]:
    if not isinstance(rel, str) or not rel.strip():
        raise StoryboardError(f"{loc}: 'file'은 비어 있지 않은 상대 경로여야 합니다")
    rel_path = Path(rel)
    if rel_path.is_absolute():
        raise StoryboardError(f"{loc}: 절대 경로는 허용되지 않습니다 ({rel})")
    root = source_dir.resolve()
    target = (root / rel_path).resolve()
    if not target.is_relative_to(root):
        raise StoryboardError(f"{loc}: 저장소 밖 경로는 허용되지 않습니다 ({rel})")
    if not target.is_file():
        raise StoryboardError(f"{loc}: 파일을 찾을 수 없습니다 ({rel})")
    return rel, target


def _file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _parse_line_ranges(raw: Any, loc: str) -> list[tuple[int, int]]:
    if not isinstance(raw, list) or not raw:
        raise StoryboardError(f"{loc}: 'lines'는 비어 있지 않은 [시작, 끝] 목록이어야 합니다")
    ranges: list[tuple[int, int]] = []
    prev_end: int | None = None
    for idx, item in enumerate(raw):
        if not isinstance(item, list) or len(item) != 2 or not (_is_int(item[0]) and _is_int(item[1])):
            raise StoryboardError(f"{loc}.lines[{idx}]: [정수, 정수] 형식이어야 합니다 ({item!r})")
        start, end = int(item[0]), int(item[1])
        if start < 1 or end < start:
            raise StoryboardError(f"{loc}.lines[{idx}]: 잘못된 줄 범위 [{start}, {end}]")
        if prev_end is not None and start <= prev_end:
            raise StoryboardError(
                f"{loc}.lines[{idx}]: 줄 범위가 오름차순·비겹침이 아닙니다 (이전 끝 {prev_end}, 시작 {start})"
            )
        ranges.append((start, end))
        prev_end = end
    return ranges


def read_lines(file: Path | str, ranges: list[tuple[int, int]] | list[list[int]]) -> list[SourceLine]:
    """파일에서 지정된 1-based 포함 줄 범위를 읽어 CRLF만 정리해 반환한다."""
    path = Path(file)
    if not path.is_file():
        raise StoryboardError(f"원문 파일을 찾을 수 없습니다: {path}")
    try:
        raw = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise StoryboardError(f"UTF-8 텍스트로 읽을 수 없습니다 ({path}): {exc}") from exc

    normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
    if normalized.endswith("\n"):
        normalized = normalized[:-1]
    all_lines = [] if (normalized == "" and raw == "") else normalized.split("\n")
    total = len(all_lines)

    parsed: list[tuple[int, int]] = []
    prev_end: int | None = None
    for item in ranges:
        if len(item) != 2 or not (_is_int(item[0]) and _is_int(item[1])):
            raise StoryboardError(f"잘못된 줄 범위: {item!r}")
        start, end = int(item[0]), int(item[1])
        if start < 1 or end < start:
            raise StoryboardError(f"잘못된 줄 범위 [{start}, {end}] ({path})")
        if prev_end is not None and start <= prev_end:
            raise StoryboardError(f"줄 범위가 겹치거나 오름차순이 아닙니다: [{start}, {end}] ({path})")
        if end > total:
            raise StoryboardError(
                f"줄 범위 [{start}, {end}]가 파일 줄 수({total}줄)를 넘습니다 ({path})"
            )
        parsed.append((start, end))
        prev_end = end

    if not parsed:
        raise StoryboardError(f"줄 범위가 비어 있습니다 ({path})")

    result: list[SourceLine] = []
    prev_end = None
    for start, end in parsed:
        for line_no in range(start, end + 1):
            gap_before = prev_end is not None and line_no == start and start > prev_end + 1
            result.append(SourceLine(number=line_no, text=all_lines[line_no - 1], gap_before=gap_before))
        prev_end = end
    return result


def _leading_indent(text: str) -> str:
    idx = 0
    while idx < len(text) and text[idx] in (" ", "\t"):
        idx += 1
    return text[:idx]


def dedent_lines(lines: list[SourceLine]) -> list[SourceLine]:
    """선택된 code 줄들의 공통 선행 들여쓰기 접두부만 제거한다."""
    indents = [_leading_indent(ln.text) for ln in lines if ln.text.strip()]
    if not indents:
        return list(lines)
    prefix = indents[0]
    for ind in indents[1:]:
        limit = min(len(prefix), len(ind))
        i = 0
        while i < limit and prefix[i] == ind[i]:
            i += 1
        prefix = prefix[:i]
        if not prefix:
            return list(lines)
    return [
        SourceLine(number=ln.number, text=ln.text.removeprefix(prefix), gap_before=ln.gap_before)
        for ln in lines
    ]


# 주소 안의 괄호는 한 겹까지 허용한다(예: wiki/Pawn_(chess)).
_MD_LINK_RE = re.compile(r"\[([^\]\n]+)\]\((?:[^()\s]|\([^()\s]*\))+\)")


def strip_doc_line(text: str, mode: str | None) -> str:
    """design.md 정의에 따라 마크다운 표기(**, |, 링크 괄호·주소)만 제거하고 보이는 글자는 순서 그대로 둔다."""
    if mode is None:
        return text
    if mode not in ("markdown", "markdown-table"):
        raise StoryboardError(f"지원하지 않는 strip 값: {mode!r}")
    shown = _MD_LINK_RE.sub(r"\1", text).replace("**", "")
    return shown.replace("|", "") if mode == "markdown-table" else shown


def _inspect_media(path: Path, loc: str) -> MediaInfo:
    try:
        with Image.open(path) as im:
            fmt = (im.format or "").upper()
            width, height = im.size
            n_frames = int(getattr(im, "n_frames", 1))
            if fmt in ALLOWED_STILL_FORMATS:
                if n_frames > 1:
                    raise StoryboardError(
                        f"{loc}: 애니메이션 {fmt}는 지원하지 않습니다 ({path.name}). 정지 이미지(PNG·JPEG·WebP)와 GIF만 허용됩니다"
                    )
                return MediaInfo(kind="image", width=width, height=height, duration=None)
            if fmt != "GIF":
                raise StoryboardError(
                    f"{loc}: 지원하지 않는 클립 형식입니다 ({path.name}, format={im.format!r}). 정지 이미지(PNG·JPEG·WebP)와 GIF만 허용됩니다"
                )
            if n_frames <= 1:
                return MediaInfo(kind="image", width=width, height=height, duration=None)
            starts: list[float] = []
            elapsed = 0.0
            for idx in range(n_frames):
                try:
                    im.seek(idx)
                except EOFError:
                    break
                dur_ms = im.info.get("duration", 100)
                if not isinstance(dur_ms, (int, float)) or dur_ms <= 0:
                    dur_ms = 100
                starts.append(elapsed)
                elapsed += float(dur_ms) / 1000.0
            if len(starts) <= 1:
                return MediaInfo(kind="image", width=width, height=height, duration=None)
            return MediaInfo(
                kind="gif",
                width=width,
                height=height,
                duration=elapsed,
                frame_starts=tuple(starts),
            )
    except StoryboardError:
        raise
    except (UnidentifiedImageError, OSError) as exc:
        raise StoryboardError(
            f"{loc}: 지원하지 않는 클립 형식입니다 ({path.name}): 정지 이미지(PNG·JPEG·WebP)와 GIF만 허용됩니다 ({exc})"
        ) from exc


def _parse_rect(raw: Any, img_w: int, img_h: int, loc: str, *, integral: bool = False) -> Rect:
    if not isinstance(raw, list) or len(raw) != 4 or not all(_is_number(v) for v in raw):
        raise StoryboardError(f"{loc}: [x, y, w, h] 숫자 4개여야 합니다 ({raw!r})")
    x, y, w, h = (float(v) for v in raw)
    # crop은 픽셀 단위로 잘라 쓰므로 소수 좌표를 받지 않는다(반올림으로 빈 영역이 될 수 있다).
    if integral and not all(v == int(v) for v in (x, y, w, h)):
        raise StoryboardError(f"{loc}: 정수 픽셀이어야 합니다 ({raw!r})")
    if w <= 0 or h <= 0 or x < 0 or y < 0 or x + w > img_w + 1e-6 or y + h > img_h + 1e-6:
        raise StoryboardError(
            f"{loc}: 영역 [{x}, {y}, {w}, {h}]가 원본 크기({img_w}x{img_h})를 벗어납니다"
        )
    return (x, y, w, h)


def load_storyboard(path: Path | str, source_dir: Path | str) -> Storyboard:
    """storyboard.json을 검증하고 원문·미디어 메타데이터를 불러온다."""
    sb_path = Path(path)
    src_root = Path(source_dir)
    if not sb_path.is_file():
        raise StoryboardError(f"장면 기술 파일을 찾을 수 없습니다: {sb_path}")
    if not src_root.is_dir():
        raise StoryboardError(f"저장소 폴더를 찾을 수 없습니다: {src_root}")
    try:
        data = json.loads(sb_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise StoryboardError(f"장면 기술 JSON을 읽을 수 없습니다 ({sb_path}): {exc}") from exc

    if not isinstance(data, dict):
        raise StoryboardError("장면 기술 최상위는 JSON 객체여야 합니다")
    _check_keys(data, TOP_LEVEL_KEYS, "root")

    reel = data.get("reel")
    if not isinstance(reel, str) or not reel.strip():
        raise StoryboardError("root.reel: 비어 있지 않은 문자열이어야 합니다")

    commit = data.get("commit")
    if not isinstance(commit, str) or not COMMIT_RE.fullmatch(commit):
        raise StoryboardError("root.commit: 40자 소문자 16진수 커밋 해시여야 합니다")

    raw_theme = data.get("theme")
    if not isinstance(raw_theme, dict):
        raise StoryboardError("root.theme: 객체여야 합니다")
    _check_keys(raw_theme, THEME_KEYS, "root.theme")
    missing_theme = THEME_KEYS - set(raw_theme.keys())
    if missing_theme:
        raise StoryboardError(f"root.theme: 빠진 키 {sorted(missing_theme)}")
    theme = Theme(
        bg_top=_parse_hex_color(raw_theme["bgTop"], "root.theme.bgTop"),
        bg_bottom=_parse_hex_color(raw_theme["bgBottom"], "root.theme.bgBottom"),
        card=_parse_hex_color(raw_theme["card"], "root.theme.card"),
        card_ink=_parse_hex_color(raw_theme["cardInk"], "root.theme.cardInk"),
        code_bg=_parse_hex_color(raw_theme["codeBg"], "root.theme.codeBg"),
        code_ink=_parse_hex_color(raw_theme["codeInk"], "root.theme.codeInk"),
        highlight=_parse_hex_color(raw_theme["highlight"], "root.theme.highlight"),
        muted=_parse_hex_color(raw_theme["muted"], "root.theme.muted"),
    )

    raw_scenes = data.get("scenes")
    if not isinstance(raw_scenes, list) or not raw_scenes:
        raise StoryboardError("root.scenes: 비어 있지 않은 배열이어야 합니다")

    sha_cache: dict[Path, str] = {}

    def cached_sha(target: Path) -> str:
        digest = sha_cache.get(target)
        if digest is None:
            digest = _file_sha256(target)
            sha_cache[target] = digest
        return digest

    scenes: list[Scene] = []
    for s_idx, raw_scene in enumerate(raw_scenes):
        s_loc = f"scenes[{s_idx}]"
        if not isinstance(raw_scene, dict):
            raise StoryboardError(f"{s_loc}: 객체여야 합니다")
        _check_keys(raw_scene, SCENE_KEYS, s_loc)
        raw_sec = raw_scene.get("seconds")
        if not _is_number(raw_sec) or float(raw_sec) <= 0:
            raise StoryboardError(f"{s_loc}.seconds: 0보다 큰 숫자여야 합니다 ({raw_sec!r})")
        seconds = float(raw_sec)

        raw_layers = raw_scene.get("layers")
        if not isinstance(raw_layers, list) or not raw_layers:
            raise StoryboardError(f"{s_loc}.layers: 비어 있지 않은 배열이어야 합니다")

        layers: list[Layer] = []
        for l_idx, raw_layer in enumerate(raw_layers):
            l_loc = f"{s_loc}.layers[{l_idx}]"
            if not isinstance(raw_layer, dict):
                raise StoryboardError(f"{l_loc}: 객체여야 합니다")
            l_type = raw_layer.get("type")
            if l_type == "clip":
                _check_keys(raw_layer, CLIP_KEYS, l_loc)
                rel, target = _resolve_source_file(src_root, raw_layer.get("file"), l_loc)
                media = _inspect_media(target, l_loc)
                has_from = "from" in raw_layer
                has_to = "to" in raw_layer
                if has_from != has_to:
                    raise StoryboardError(f"{l_loc}: 'from'과 'to'는 함께 지정해야 합니다")
                from_sec: float | None = None
                to_sec: float | None = None
                if media.kind == "image":
                    if has_from or has_to:
                        raise StoryboardError(f"{l_loc}: 정지 이미지에는 from/to 구간을 지정할 수 없습니다 ({rel})")
                else:
                    assert media.duration is not None
                    if has_from:
                        raw_from, raw_to = raw_layer["from"], raw_layer["to"]
                        if not (_is_number(raw_from) and _is_number(raw_to)):
                            raise StoryboardError(f"{l_loc}: from/to는 숫자여야 합니다")
                        from_sec, to_sec = float(raw_from), float(raw_to)
                        if from_sec < 0 or to_sec <= from_sec or to_sec > media.duration + 1e-6:
                            raise StoryboardError(
                                f"{l_loc}: 미디어 구간 [{from_sec}, {to_sec}]가 길이({media.duration:.3f}s)를 벗어납니다 ({rel})"
                            )
                        to_sec = min(to_sec, media.duration)
                    else:
                        from_sec = 0.0
                        to_sec = media.duration

                if "crop" in raw_layer and "zoom" in raw_layer:
                    raise StoryboardError(f"{l_loc}: crop과 zoom은 함께 지정할 수 없습니다")
                crop_rect: Rect | None = None
                if "crop" in raw_layer:
                    crop_rect = _parse_rect(raw_layer["crop"], media.width, media.height, f"{l_loc}.crop", integral=True)
                zoom_spec: ZoomSpec | None = None
                if "zoom" in raw_layer:
                    raw_zoom = raw_layer["zoom"]
                    if not isinstance(raw_zoom, dict):
                        raise StoryboardError(f"{l_loc}.zoom: 객체여야 합니다")
                    _check_keys(raw_zoom, ZOOM_KEYS, f"{l_loc}.zoom")
                    if "from" not in raw_zoom or "to" not in raw_zoom:
                        raise StoryboardError(f"{l_loc}.zoom: 'from'과 'to'가 모두 필요합니다")
                    zoom_spec = ZoomSpec(
                        from_rect=_parse_rect(raw_zoom["from"], media.width, media.height, f"{l_loc}.zoom.from"),
                        to_rect=_parse_rect(raw_zoom["to"], media.width, media.height, f"{l_loc}.zoom.to"),
                    )
                layers.append(
                    ClipLayer(
                        file=rel,
                        path=target,
                        sha256=cached_sha(target),
                        media=media,
                        from_sec=from_sec,
                        to_sec=to_sec,
                        crop=crop_rect,
                        zoom=zoom_spec,
                    )
                )

            elif l_type == "code":
                _check_keys(raw_layer, CODE_KEYS, l_loc)
                rel, target = _resolve_source_file(src_root, raw_layer.get("file"), l_loc)
                line_ranges = _parse_line_ranges(raw_layer.get("lines"), l_loc)
                try:
                    raw_lines = read_lines(target, line_ranges)
                except StoryboardError as exc:
                    raise StoryboardError(f"{l_loc}: {exc}") from exc
                dedented = dedent_lines(raw_lines)
                valid_line_numbers = {ln.number for ln in dedented}

                raw_hl = raw_layer.get("highlight", [])
                if not isinstance(raw_hl, list):
                    raise StoryboardError(f"{l_loc}.highlight: 배열이어야 합니다")
                highlights: list[CodeHighlight] = []
                for h_idx, item in enumerate(raw_hl):
                    h_loc = f"{l_loc}.highlight[{h_idx}]"
                    if not isinstance(item, dict):
                        raise StoryboardError(f"{h_loc}: 객체여야 합니다")
                    _check_keys(item, CODE_HIGHLIGHT_KEYS, h_loc)
                    if "at" not in item or "line" not in item:
                        raise StoryboardError(f"{h_loc}: 'at'과 'line'이 필요합니다")
                    if not _is_number(item["at"]):
                        raise StoryboardError(f"{h_loc}.at: 숫자여야 합니다")
                    at = float(item["at"])
                    if at < 0 or at > seconds:
                        raise StoryboardError(f"{h_loc}.at: 장면 길이(0~{seconds}s)를 벗어납니다 ({at})")
                    if not _is_int(item["line"]):
                        raise StoryboardError(f"{h_loc}.line: 정수여야 합니다")
                    line_no = int(item["line"])
                    if line_no not in valid_line_numbers:
                        raise StoryboardError(
                            f"{h_loc}.line: 줄 {line_no}이 선택된 범위에 없습니다 ({rel})"
                        )
                    highlights.append(CodeHighlight(at=at, line=line_no))
                highlights.sort(key=lambda h: h.at)

                layers.append(
                    CodeLayer(
                        file=rel,
                        path=target,
                        sha256=cached_sha(target),
                        line_ranges=tuple(line_ranges),
                        source_lines=tuple(dedented),
                        highlights=tuple(highlights),
                    )
                )

            elif l_type == "doc":
                _check_keys(raw_layer, DOC_KEYS, l_loc)
                rel, target = _resolve_source_file(src_root, raw_layer.get("file"), l_loc)
                line_ranges = _parse_line_ranges(raw_layer.get("lines"), l_loc)
                strip_mode = raw_layer.get("strip")
                if strip_mode is not None and (
                    not isinstance(strip_mode, str) or strip_mode not in VALID_STRIP_MODES
                ):
                    raise StoryboardError(
                        f"{l_loc}.strip: 'markdown', 'markdown-table', 또는 생략만 허용됩니다 ({strip_mode!r})"
                    )
                try:
                    raw_lines = read_lines(target, line_ranges)
                except StoryboardError as exc:
                    raise StoryboardError(f"{l_loc}: {exc}") from exc
                stripped = [
                    SourceLine(
                        number=ln.number,
                        text=strip_doc_line(ln.text, strip_mode),
                        gap_before=ln.gap_before,
                    )
                    for ln in raw_lines
                ]

                raw_hl = raw_layer.get("highlight", [])
                if not isinstance(raw_hl, list):
                    raise StoryboardError(f"{l_loc}.highlight: 배열이어야 합니다")
                doc_highlights: list[DocHighlight] = []
                for h_idx, item in enumerate(raw_hl):
                    h_loc = f"{l_loc}.highlight[{h_idx}]"
                    if not isinstance(item, dict):
                        raise StoryboardError(f"{h_loc}: 객체여야 합니다")
                    _check_keys(item, DOC_HIGHLIGHT_KEYS, h_loc)
                    if "at" not in item or "match" not in item:
                        raise StoryboardError(f"{h_loc}: 'at'과 'match'가 필요합니다")
                    if not _is_number(item["at"]):
                        raise StoryboardError(f"{h_loc}.at: 숫자여야 합니다")
                    at = float(item["at"])
                    if at < 0 or at > seconds:
                        raise StoryboardError(f"{h_loc}.at: 장면 길이(0~{seconds}s)를 벗어납니다 ({at})")
                    match_str = item["match"]
                    if not isinstance(match_str, str) or not match_str.strip():
                        raise StoryboardError(f"{h_loc}.match: 공백만으로 이루어진 문자열은 허용되지 않습니다")
                    if not any(match_str in ln.text for ln in stripped):
                        raise StoryboardError(
                            f"{h_loc}.match: 강조 문자열 {match_str!r}을 원문 줄에서 찾을 수 없습니다 ({rel})"
                        )
                    doc_highlights.append(DocHighlight(at=at, match=match_str))
                doc_highlights.sort(key=lambda h: h.at)

                layers.append(
                    DocLayer(
                        file=rel,
                        path=target,
                        sha256=cached_sha(target),
                        line_ranges=tuple(line_ranges),
                        source_lines=tuple(stripped),
                        strip=strip_mode,
                        highlights=tuple(doc_highlights),
                    )
                )
            else:
                raise StoryboardError(f"{l_loc}.type: 알 수 없는 레이어 종류 ({l_type!r})")

        scenes.append(Scene(index=s_idx, seconds=seconds, layers=tuple(layers)))

    total_seconds = sum(s.seconds for s in scenes)
    raw_poster_at = data.get("posterAt")
    if not _is_number(raw_poster_at):
        raise StoryboardError(f"root.posterAt: 숫자여야 합니다 ({raw_poster_at!r})")
    poster_at = float(raw_poster_at)
    if poster_at < 0 or poster_at > total_seconds + 1e-6:
        raise StoryboardError(
            f"root.posterAt: 전체 길이(0~{total_seconds:.3f}s)를 벗어납니다 ({poster_at})"
        )
    poster_at = min(poster_at, total_seconds)

    return Storyboard(
        reel=reel,
        commit=commit,
        poster_at=poster_at,
        theme=theme,
        scenes=tuple(scenes),
        source_dir=src_root.resolve(),
    )


def _measure_text(
    text: str,
    primary: ImageFont.FreeTypeFont,
    secondary: ImageFont.FreeTypeFont | None = None,
) -> float:
    if not text:
        return 0.0
    if "\t" not in text:
        w = float(primary.getlength(text))
        if secondary is not None:
            w = max(w, float(secondary.getlength(text)))
        return w

    def _measure_one(font: ImageFont.FreeTypeFont) -> float:
        tab_w = float(font.getlength(" ")) * TAB_SIZE
        x = 0.0
        parts = text.split("\t")
        for idx, seg in enumerate(parts):
            if seg:
                x += float(font.getlength(seg))
            if idx < len(parts) - 1:
                x = (math.floor((x + 1e-4) / tab_w) + 1) * tab_w
        return x

    w = _measure_one(primary)
    if secondary is not None:
        w = max(w, _measure_one(secondary))
    return w


def _wrap_code_line(
    text: str,
    max_w: float,
    font: ImageFont.FreeTypeFont,
    bold_font: ImageFont.FreeTypeFont | None,
) -> list[tuple[str, int, int, float, bool]]:
    """code 한 줄을 폭 안에 맞게 분할하고 (텍스트, 시작, 끝, 추가 들여쓰기px, 이어짐여부)를 반환한다."""
    if text == "":
        return [("", 0, 0, 0.0, False)]
    # 줄 끝 공백은 폭 계산과 줄바꿈에서 뺀다(공백만 있는 이어짐 줄을 만들지 않는다).
    visible_len = len(text.rstrip(" \t"))
    if _measure_text(text[:visible_len], font, bold_font) <= max_w:
        return [(text, 0, len(text), 0.0, False)]

    leading_px = _measure_text(_leading_indent(text), font, bold_font)
    min_indent_px = _measure_text(" " * TAB_SIZE, font, bold_font)
    cont_indent_px = min(leading_px + min_indent_px, max_w * 0.35)

    out: list[tuple[str, int, int, float, bool]] = []
    pos = 0
    n = visible_len
    break_chars = frozenset(" \t,([{=+-:.")
    while pos < n:
        is_cont = pos > 0
        indent_px = cont_indent_px if is_cont else 0.0
        avail = max_w - indent_px
        # 이진 탐색으로 avail 안에 들어가는 최대 길이를 찾는다.
        lo, hi = pos + 1, n
        best = pos + 1
        while lo <= hi:
            mid = (lo + hi) // 2
            if _measure_text(text[pos:mid], font, bold_font) <= avail:
                best = mid
                lo = mid + 1
            else:
                hi = mid - 1
        end = best
        if end < n:
            min_break = pos + max(1, int((end - pos) * 0.4))
            for cand in range(end, min_break, -1):
                if text[cand - 1] in break_chars:
                    end = cand
                    break
        out.append((text[pos:end], pos, end, indent_px, is_cont))
        pos = end
    return out


def _split_long_word(
    source: str,
    start: int,
    end: int,
    max_w: float,
    font: ImageFont.FreeTypeFont,
) -> list[tuple[str, int, int]]:
    chunks: list[tuple[str, int, int]] = []
    pos = start
    while pos < end:
        lo, hi = pos + 1, end
        best = pos + 1
        while lo <= hi:
            mid = (lo + hi) // 2
            if _measure_text(source[pos:mid], font) <= max_w:
                best = mid
                lo = mid + 1
            else:
                hi = mid - 1
        chunks.append((source[pos:best], pos, best))
        pos = best
    return chunks


def _wrap_doc_line(text: str, max_w: float, font: ImageFont.FreeTypeFont) -> list[tuple[str, int, int]]:
    """doc 한 줄을 단어 단위로 줄바꿈하며 원문 문자 오프셋을 유지한다."""
    words = [(m.start(), m.end()) for m in re.finditer(r"\S+", text)]
    if not words:
        return [("", 0, 0)]

    chunks: list[tuple[str, int, int]] = []
    line_start: int | None = None
    line_end: int | None = None

    for w_start, w_end in words:
        if line_start is None:
            word_w = _measure_text(text[w_start:w_end], font)
            if word_w <= max_w:
                line_start, line_end = w_start, w_end
            else:
                split = _split_long_word(text, w_start, w_end, max_w, font)
                chunks.extend(split[:-1])
                _, line_start, line_end = split[-1]
        else:
            assert line_end is not None
            candidate = text[line_start:w_end]
            if _measure_text(candidate, font) <= max_w:
                line_end = w_end
            else:
                chunks.append((text[line_start:line_end], line_start, line_end))
                word_w = _measure_text(text[w_start:w_end], font)
                if word_w <= max_w:
                    line_start, line_end = w_start, w_end
                else:
                    split = _split_long_word(text, w_start, w_end, max_w, font)
                    chunks.extend(split[:-1])
                    _, line_start, line_end = split[-1]

    if line_start is not None and line_end is not None:
        chunks.append((text[line_start:line_end], line_start, line_end))
    return chunks


def _layout_code_layer(layer: CodeLayer, layer_idx: int, font_size: int, fonts: FontPack) -> Box:
    font = fonts.get("mono", font_size)
    bold_font = fonts.get("mono_bold", font_size)
    highlighted_lines = {h.line for h in layer.highlights}
    ascent, descent = font.getmetrics()
    line_h = ascent + descent
    line_step = round(line_h * CODE_LINE_HEIGHT_RATIO)
    max_w = float(CONTENT_WIDTH - 2 * CARD_PADDING)

    rel_y = float(CARD_PADDING)
    laid_lines: list[LaidOutLine] = []
    line_by_num: dict[int, LaidOutLine] = {}

    for ln in layer.source_lines:
        ellipsis_y: float | None = None
        if ln.gap_before:
            ellipsis_y = rel_y + line_h / 2.0
            rel_y += line_step
        sec_font = bold_font if ln.number in highlighted_lines else None
        wrapped = _wrap_code_line(ln.text, max_w, font, sec_font)
        chunks: list[TextChunk] = []
        for idx, (chunk_text, s_idx, e_idx, indent_px, is_cont) in enumerate(wrapped):
            cx = float(CONTENT_X0 + CARD_PADDING) + indent_px
            cw = _measure_text(chunk_text, font, sec_font)
            chunks.append(
                TextChunk(
                    text=chunk_text,
                    x=cx,
                    y=rel_y,
                    w=cw,
                    h=float(line_h),
                    src_start=s_idx,
                    src_end=e_idx,
                    is_continuation=is_cont,
                )
            )
            rel_y += line_step if (idx < len(wrapped) - 1) else line_h
        rel_y += line_step - line_h
        laid = LaidOutLine(
            source_line_number=ln.number,
            source_text=ln.text,
            chunks=tuple(chunks),
            gap_before=ln.gap_before,
            ellipsis_y=ellipsis_y,
        )
        laid_lines.append(laid)
        line_by_num[ln.number] = laid

    # 마지막 줄 뒤의 여분 line_step - line_h를 제거한다.
    content_bottom = rel_y - (line_step - line_h)
    card_h = int(math.ceil(content_bottom + CARD_PADDING))

    highlights: list[LaidOutHighlight] = []
    hl_x0 = float(CONTENT_X0 + CARD_PADDING - CODE_HIGHLIGHT_PAD_X)
    hl_x1 = float(CONTENT_X1 - CARD_PADDING + CODE_HIGHLIGHT_PAD_X)
    for hl in layer.highlights:
        target = line_by_num[hl.line]
        y0 = max(8.0, target.chunks[0].y - HIGHLIGHT_PAD_Y)
        y1 = min(float(card_h - 8), target.chunks[-1].y + target.chunks[-1].h + HIGHLIGHT_PAD_Y)
        highlights.append(
            LaidOutHighlight(
                at=hl.at,
                rects=((hl_x0, y0, hl_x1, y1),),
                line_number=hl.line,
            )
        )

    return Box(
        layer_index=layer_idx,
        kind="code",
        x=CONTENT_X0,
        y=0,
        w=CONTENT_WIDTH,
        h=card_h,
        font_size=font_size,
        lines=tuple(laid_lines),
        highlights=tuple(highlights),
        fonts=fonts,
    )


def _layout_doc_layer(layer: DocLayer, layer_idx: int, font_size: int, fonts: FontPack) -> Box:
    font = fonts.get("sans", font_size, weight=500)
    ascent, descent = font.getmetrics()
    line_h = ascent + descent
    line_step = round(line_h * DOC_LINE_HEIGHT_RATIO)
    max_w = float(CONTENT_WIDTH - 2 * CARD_PADDING)

    rel_y = float(CARD_PADDING)
    laid_lines: list[LaidOutLine] = []

    for ln in layer.source_lines:
        ellipsis_y: float | None = None
        if ln.gap_before:
            ellipsis_y = rel_y + line_h / 2.0
            rel_y += line_step
        wrapped = _wrap_doc_line(ln.text, max_w, font)
        chunks: list[TextChunk] = []
        for idx, (chunk_text, s_idx, e_idx) in enumerate(wrapped):
            cx = float(CONTENT_X0 + CARD_PADDING)
            cw = _measure_text(chunk_text, font)
            chunks.append(
                TextChunk(
                    text=chunk_text,
                    x=cx,
                    y=rel_y,
                    w=cw,
                    h=float(line_h),
                    src_start=s_idx,
                    src_end=e_idx,
                    is_continuation=idx > 0,
                )
            )
            rel_y += line_step if (idx < len(wrapped) - 1) else line_h
        rel_y += line_step - line_h
        laid_lines.append(
            LaidOutLine(
                source_line_number=ln.number,
                source_text=ln.text,
                chunks=tuple(chunks),
                gap_before=ln.gap_before,
                ellipsis_y=ellipsis_y,
            )
        )

    content_bottom = rel_y - (line_step - line_h)
    card_h = int(math.ceil(content_bottom + CARD_PADDING))

    highlights: list[LaidOutHighlight] = []
    for hl in layer.highlights:
        rects: list[Rect] = []
        for laid in laid_lines:
            pos = laid.source_text.find(hl.match)
            if pos == -1:
                continue
            m_start, m_end = pos, pos + len(hl.match)
            for chunk in laid.chunks:
                ov_s = max(m_start, chunk.src_start)
                ov_e = min(m_end, chunk.src_end)
                if ov_s < ov_e:
                    prefix = chunk.text[: ov_s - chunk.src_start]
                    seg = chunk.text[: ov_e - chunk.src_start]
                    rx0 = max(
                        float(CONTENT_X0 + 8),
                        chunk.x + _measure_text(prefix, font) - HIGHLIGHT_PAD_X,
                    )
                    rx1 = min(
                        float(CONTENT_X1 - 8),
                        chunk.x + _measure_text(seg, font) + HIGHLIGHT_PAD_X,
                    )
                    ry0 = max(8.0, chunk.y - HIGHLIGHT_PAD_Y)
                    ry1 = min(float(card_h - 8), chunk.y + chunk.h + HIGHLIGHT_PAD_Y)
                    rects.append((rx0, ry0, rx1, ry1))
            break
        if not rects:
            raise StoryboardError(f"강조 문자열 {hl.match!r}의 위치를 계산할 수 없습니다 ({layer.file})")
        highlights.append(
            LaidOutHighlight(
                at=hl.at,
                rects=tuple(rects),
                match=hl.match,
            )
        )

    return Box(
        layer_index=layer_idx,
        kind="doc",
        x=CONTENT_X0,
        y=0,
        w=CONTENT_WIDTH,
        h=card_h,
        font_size=font_size,
        lines=tuple(laid_lines),
        highlights=tuple(highlights),
        fonts=fonts,
    )


def _clip_aspect_size(layer: ClipLayer) -> tuple[float, float]:
    if layer.crop is not None:
        return (layer.crop[2], layer.crop[3])
    if layer.zoom is not None:
        return (layer.zoom.from_rect[2], layer.zoom.from_rect[3])
    return (float(layer.media.width), float(layer.media.height))


def _shift_box_y(box: Box, y: int) -> Box:
    if box.kind == "clip":
        return Box(
            layer_index=box.layer_index,
            kind=box.kind,
            x=box.x,
            y=y,
            w=box.w,
            h=box.h,
            fonts=box.fonts,
        )
    shifted_lines = tuple(
        LaidOutLine(
            source_line_number=ln.source_line_number,
            source_text=ln.source_text,
            chunks=tuple(
                TextChunk(
                    text=c.text,
                    x=c.x,
                    y=c.y + y,
                    w=c.w,
                    h=c.h,
                    src_start=c.src_start,
                    src_end=c.src_end,
                    is_continuation=c.is_continuation,
                )
                for c in ln.chunks
            ),
            gap_before=ln.gap_before,
            ellipsis_y=(ln.ellipsis_y + y) if ln.ellipsis_y is not None else None,
        )
        for ln in box.lines
    )
    shifted_hl = tuple(
        LaidOutHighlight(
            at=hl.at,
            rects=tuple((r[0], r[1] + y, r[2], r[3] + y) for r in hl.rects),
            line_number=hl.line_number,
            match=hl.match,
        )
        for hl in box.highlights
    )
    return Box(
        layer_index=box.layer_index,
        kind=box.kind,
        x=box.x,
        y=y,
        w=box.w,
        h=box.h,
        font_size=box.font_size,
        lines=shifted_lines,
        highlights=shifted_hl,
        fonts=box.fonts,
    )


def _try_layout_scene(
    scene: Scene,
    fonts: FontPack,
    font_size: int,
    allow_clip_scale: bool,
    min_clip_width_ratio: float = 0.0,
) -> list[Box] | None:
    gaps = LAYER_GAP * max(0, len(scene.layers) - 1)
    text_boxes: dict[int, Box] = {}
    clip_specs: list[tuple[int, float, float, int]] = []

    for idx, layer in enumerate(scene.layers):
        if isinstance(layer, CodeLayer):
            text_boxes[idx] = _layout_code_layer(layer, idx, font_size, fonts)
        elif isinstance(layer, DocLayer):
            text_boxes[idx] = _layout_doc_layer(layer, idx, font_size, fonts)
        else:
            aw, ah = _clip_aspect_size(layer)
            natural_h = max(1, round(CONTENT_WIDTH * ah / aw))
            clip_specs.append((idx, aw, ah, natural_h))

    text_total_h = sum(box.h for box in text_boxes.values())
    avail_clip_h = CONTENT_HEIGHT - gaps - text_total_h
    if not clip_specs:
        if text_total_h + gaps > CONTENT_HEIGHT:
            return None
        ordered = [text_boxes[i] for i in range(len(scene.layers))]
    else:
        natural_clip_total = sum(spec[3] for spec in clip_specs)
        if natural_clip_total <= avail_clip_h:
            clip_boxes: dict[int, Box] = {}
            for idx, _aw, _ah, nat_h in clip_specs:
                clip_boxes[idx] = Box(
                    layer_index=idx,
                    kind="clip",
                    x=CONTENT_X0,
                    y=0,
                    w=CONTENT_WIDTH,
                    h=nat_h,
                    fonts=fonts,
                )
        else:
            if not allow_clip_scale:
                return None
            if avail_clip_h < MIN_CLIP_HEIGHT * len(clip_specs):
                return None
            scale = avail_clip_h / float(natural_clip_total)
            clip_boxes = {}
            for idx, aw, ah, nat_h in clip_specs:
                h = max(1, int(math.floor(nat_h * scale)))
                w = min(CONTENT_WIDTH, max(1, round(h * aw / ah)))
                if h < MIN_CLIP_HEIGHT:
                    return None
                if min_clip_width_ratio > 0 and (w / float(CONTENT_WIDTH)) < min_clip_width_ratio:
                    return None
                x = CONTENT_X0 + (CONTENT_WIDTH - w) // 2
                clip_boxes[idx] = Box(
                    layer_index=idx,
                    kind="clip",
                    x=x,
                    y=0,
                    w=w,
                    h=h,
                    fonts=fonts,
                )
        ordered = [
            clip_boxes[i] if i in clip_boxes else text_boxes[i] for i in range(len(scene.layers))
        ]

    total_h = sum(b.h for b in ordered) + gaps
    if total_h > CONTENT_HEIGHT:
        return None

    start_y = CONTENT_Y0 + (CONTENT_HEIGHT - total_h) // 2
    cursor_y = start_y
    placed: list[Box] = []
    for box in ordered:
        placed.append(_shift_box_y(box, cursor_y))
        cursor_y += box.h + LAYER_GAP
    return placed


def _validate_scene_glyphs(scene: Scene, fonts: FontPack) -> None:
    for l_idx, layer in enumerate(scene.layers):
        if isinstance(layer, ClipLayer):
            continue
        if isinstance(layer, CodeLayer):
            highlighted_lines = {h.line for h in layer.highlights}
            mono_cmap = fonts.cmap("mono")
            mono_bold_cmap = fonts.cmap("mono_bold")
            for ln in layer.source_lines:
                check_cmaps: tuple[tuple[str, frozenset[int]], ...] = (
                    (("mono", mono_cmap), ("mono_bold", mono_bold_cmap))
                    if ln.number in highlighted_lines
                    else (("mono", mono_cmap),)
                )
                for ch in ln.text:
                    if ch in (" ", "\t"):
                        continue
                    cp = ord(ch)
                    for font_kind, cmap in check_cmaps:
                        if cp not in cmap:
                            raise StoryboardError(
                                f"scenes[{scene.index}].layers[{l_idx}]: 글꼴({font_kind})에 없는 글자 {ch!r} (U+{cp:04X}) — {layer.file}:{ln.number}"
                            )
        else:
            sans_cmap = fonts.cmap("sans")
            for ln in layer.source_lines:
                for ch in ln.text:
                    if ch in (" ", "\t"):
                        continue
                    cp = ord(ch)
                    if cp not in sans_cmap:
                        raise StoryboardError(
                            f"scenes[{scene.index}].layers[{l_idx}]: 글꼴(sans)에 없는 글자 {ch!r} (U+{cp:04X}) — {layer.file}:{ln.number}"
                        )


def layout_scene(scene: Scene, fonts: FontPack) -> list[Box]:
    """장면의 모든 레이어를 내용 구역(x 90~990, y 389~1253) 안에 배치한다."""
    _validate_scene_glyphs(scene, fonts)

    # 1순위: 클립을 900px 원본 폭으로 유지하면서 글자 크기를 36 -> 32px로 맞춤
    for size in range(DEFAULT_FONT_SIZE, MIN_FONT_SIZE - 1, -1):
        placed = _try_layout_scene(scene, fonts, size, allow_clip_scale=False)
        if placed is not None:
            return placed

    # 2순위: 클립을 비율 유지 축소(폭 75% 이상 유지 우선)하면서 36 -> 32px 시도
    for size in range(DEFAULT_FONT_SIZE, MIN_FONT_SIZE - 1, -1):
        placed = _try_layout_scene(
            scene, fonts, size, allow_clip_scale=True, min_clip_width_ratio=0.75
        )
        if placed is not None:
            return placed

    # 3순위: 글자 32px 이상·클립 최소 높이 이상으로 비율 유지 축소
    for size in range(DEFAULT_FONT_SIZE, MIN_FONT_SIZE - 1, -1):
        placed = _try_layout_scene(scene, fonts, size, allow_clip_scale=True)
        if placed is not None:
            return placed

    raise StoryboardError(
        f"scenes[{scene.index}]: 내용이 안전 구역 높이({CONTENT_HEIGHT}px)를 넘습니다 (최소 글자 {MIN_FONT_SIZE}px)"
    )


def _rounded_mask(w: int, h: int, radius: int) -> Image.Image:
    """2배 슈퍼샘플링으로 부드러운 둥근 사각형 마스크('L')를 만든다."""
    r = max(0, min(radius, w // 2, h // 2))
    scale = 2
    mask = Image.new("L", (w * scale, h * scale), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle([0, 0, w * scale - 1, h * scale - 1], radius=r * scale, fill=255)
    return mask.resize((w, h), Image.Resampling.LANCZOS)


def _make_gradient_bg(top: RGB, bottom: RGB) -> Image.Image:
    col = Image.new("RGB", (1, HEIGHT))
    denom = HEIGHT - 1
    pixels = [
        (
            round(top[0] + (bottom[0] - top[0]) * y / denom),
            round(top[1] + (bottom[1] - top[1]) * y / denom),
            round(top[2] + (bottom[2] - top[2]) * y / denom),
        )
        for y in range(HEIGHT)
    ]
    col.putdata(pixels)
    return col.resize((WIDTH, HEIGHT), Image.Resampling.NEAREST)


def _blend_rgb(bg: RGB, fg: RGB, alpha: float) -> RGB:
    a = max(0.0, min(1.0, alpha))
    return (
        round(bg[0] + (fg[0] - bg[0]) * a),
        round(bg[1] + (fg[1] - bg[1]) * a),
        round(bg[2] + (fg[2] - bg[2]) * a),
    )


def _paste_card_shadow(canvas: Image.Image, box: Box) -> None:
    blur = 18
    offset_y = 10
    pad = blur * 2
    sw = box.w + pad * 2
    sh = box.h + pad * 2
    shadow = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    draw = ImageDraw.Draw(shadow)
    r = max(0, min(CARD_RADIUS, box.w // 2, box.h // 2))
    draw.rounded_rectangle(
        [pad, pad, pad + box.w - 1, pad + box.h - 1],
        radius=r,
        fill=(20, 24, 28, 34),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=blur))

    dest_x = box.x - pad
    dest_y = box.y - pad + offset_y
    crop_x0 = max(0, dest_x)
    crop_y0 = max(0, dest_y)
    crop_x1 = min(WIDTH, dest_x + sw)
    crop_y1 = min(HEIGHT, dest_y + sh)
    if crop_x1 <= crop_x0 or crop_y1 <= crop_y0:
        return
    region = canvas.crop((crop_x0, crop_y0, crop_x1, crop_y1)).convert("RGBA")
    shadow_slice = shadow.crop(
        (crop_x0 - dest_x, crop_y0 - dest_y, crop_x1 - dest_x, crop_y1 - dest_y)
    )
    composited = Image.alpha_composite(region, shadow_slice).convert("RGB")
    canvas.paste(composited, (crop_x0, crop_y0))


def _draw_card_base(canvas: Image.Image, box: Box, fill: RGB) -> None:
    _paste_card_shadow(canvas, box)
    mask = _rounded_mask(box.w, box.h, CARD_RADIUS)
    card_img = Image.new("RGB", (box.w, box.h), fill)
    canvas.paste(card_img, (box.x, box.y), mask)


def _draw_ellipsis_dots(draw: ImageDraw.ImageDraw, box: Box, color: RGB) -> None:
    half = ELLIPSIS_DOT_DIAMETER // 2
    for ln in box.lines:
        if ln.ellipsis_y is None:
            continue
        base_x = box.x + CARD_PADDING + 8
        y0 = round(ln.ellipsis_y) - half
        y1 = y0 + ELLIPSIS_DOT_DIAMETER - 1
        for i in range(3):
            x0 = base_x + i * ELLIPSIS_DOT_STEP - half
            x1 = x0 + ELLIPSIS_DOT_DIAMETER - 1
            draw.ellipse([x0, y0, x1, y1], fill=color)


def _draw_text(
    draw: ImageDraw.ImageDraw,
    x: float,
    y: float,
    text: str,
    font: ImageFont.FreeTypeFont,
    fill: tuple[int, int, int, int],
) -> None:
    if not text:
        return
    if "\t" not in text:
        draw.text((x, y), text, font=font, fill=fill)
        return
    tab_w = float(font.getlength(" ")) * TAB_SIZE
    rel_x = 0.0
    parts = text.split("\t")
    for idx, seg in enumerate(parts):
        if seg:
            draw.text((x + rel_x, y), seg, font=font, fill=fill)
            rel_x += float(font.getlength(seg))
        if idx < len(parts) - 1:
            rel_x = (math.floor((rel_x + 1e-4) / tab_w) + 1) * tab_w


def _render_text_overlay(
    box: Box,
    fonts: FontPack,
    ink: RGB,
    bold_line_number: int | None = None,
) -> Image.Image:
    assert box.font_size is not None
    overlay = Image.new("RGBA", (box.w, box.h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    if box.kind == "code":
        regular = fonts.get("mono", box.font_size)
        bold = fonts.get("mono_bold", box.font_size)
    else:
        regular = fonts.get("sans", box.font_size, weight=500)
        bold = regular
    fill = (ink[0], ink[1], ink[2], 255)
    for ln in box.lines:
        use_font = bold if (bold_line_number is not None and ln.source_line_number == bold_line_number) else regular
        for chunk in ln.chunks:
            if chunk.text:
                _draw_text(draw, chunk.x - box.x, chunk.y - box.y, chunk.text, use_font, fill)
    return overlay


class _ClipBuffer:
    """필요한 구간의 클립 프레임만 디코드해 메모리에 보관한다."""

    def __init__(self, layer: ClipLayer, card_bg: RGB) -> None:
        self.layer = layer
        self.card_bg = card_bg
        self._static_image: Image.Image | None = None
        self._gif_frames: dict[int, Image.Image] = {}
        self._gif_first: int = 0
        self._gif_last: int = 0
        self._resized_cache: dict[int, Image.Image] = {}
        self._loaded = False

    def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        media = self.layer.media
        if media.kind == "image":
            with Image.open(self.layer.path) as im:
                rgba = im.convert("RGBA")
                bg = Image.new("RGBA", rgba.size, (*self.card_bg, 255))
                self._static_image = Image.alpha_composite(bg, rgba).convert("RGB")
            return

        assert self.layer.from_sec is not None and self.layer.to_sec is not None
        starts = media.frame_starts
        first_idx = max(0, bisect_right(starts, self.layer.from_sec) - 1)
        last_idx = max(first_idx, bisect_right(starts, self.layer.to_sec) - 1)
        last_idx = min(last_idx, len(starts) - 1)
        self._gif_first = first_idx
        self._gif_last = last_idx
        # GIF delta/dispose 누적을 지키기 위해 0번부터 순차 탐색하되 필요한 구간만 보관한다.
        with Image.open(self.layer.path) as im:
            bg = Image.new("RGBA", im.size, (*self.card_bg, 255))
            for idx in range(last_idx + 1):
                try:
                    im.seek(idx)
                except EOFError:
                    self._gif_last = max(first_idx, idx - 1)
                    break
                rgba = im.convert("RGBA")
                if idx >= first_idx:
                    self._gif_frames[idx] = Image.alpha_composite(bg, rgba).convert("RGB")
        if not self._gif_frames:
            raise StoryboardError(f"GIF 프레임을 디코드할 수 없습니다 ({self.layer.file})")

    def frame_at(self, progress: float, box: Box) -> Image.Image:
        self._ensure_loaded()
        p = max(0.0, min(1.0, progress))
        media = self.layer.media

        if media.kind == "image":
            assert self._static_image is not None
            frame_key = 0
            src_img = self._static_image
        else:
            assert self.layer.from_sec is not None and self.layer.to_sec is not None
            clip_t = self.layer.from_sec + p * (self.layer.to_sec - self.layer.from_sec)
            idx = bisect_right(media.frame_starts, clip_t) - 1
            idx = max(self._gif_first, min(self._gif_last, idx))
            frame_key = idx
            src_img = self._gif_frames[idx]

        if self.layer.zoom is not None:
            fr = self.layer.zoom.from_rect
            tr = self.layer.zoom.to_rect
            rx = fr[0] + (tr[0] - fr[0]) * p
            ry = fr[1] + (tr[1] - fr[1]) * p
            rw = fr[2] + (tr[2] - fr[2]) * p
            rh = fr[3] + (tr[3] - fr[3]) * p
            return src_img.transform(
                (box.w, box.h),
                Image.Transform.EXTENT,
                (rx, ry, rx + rw, ry + rh),
                resample=Image.Resampling.BICUBIC,
            )

        cached = self._resized_cache.get(frame_key)
        if cached is not None:
            return cached
        if self.layer.crop is not None:
            cx, cy, cw, ch = self.layer.crop
            cropped = src_img.crop((round(cx), round(cy), round(cx + cw), round(cy + ch)))
            resized = cropped.resize((box.w, box.h), Image.Resampling.LANCZOS)
        else:
            resized = src_img.resize((box.w, box.h), Image.Resampling.LANCZOS)
        self._resized_cache[frame_key] = resized
        return resized


@dataclass
class _SceneCache:
    static_base: Image.Image
    clip_masks: dict[int, Image.Image]
    clip_buffers: dict[int, _ClipBuffer]
    text_overlays: dict[int, dict[int | None, Image.Image]]


class SceneRenderer:
    """장면별 정적 레이어·글자·클립 프레임을 캐시해 빠르게 프레임을 합성한다."""

    def __init__(self, storyboard: Storyboard, layouts: list[list[Box]]) -> None:
        self.storyboard = storyboard
        self.layouts = layouts
        self._bg = _make_gradient_bg(storyboard.theme.bg_top, storyboard.theme.bg_bottom)
        self._scene_caches: dict[int, _SceneCache] = {}

    def _get_scene_cache(self, scene_idx: int) -> _SceneCache:
        cached = self._scene_caches.get(scene_idx)
        if cached is not None:
            return cached

        scene = self.storyboard.scenes[scene_idx]
        boxes = self.layouts[scene_idx]
        theme = self.storyboard.theme

        static_base = self._bg.copy()
        draw = ImageDraw.Draw(static_base)
        clip_masks: dict[int, Image.Image] = {}
        clip_buffers: dict[int, _ClipBuffer] = {}
        text_overlays: dict[int, dict[int | None, Image.Image]] = {}

        for layer, box in zip(scene.layers, boxes):
            if box.kind == "clip":
                assert isinstance(layer, ClipLayer)
                _paste_card_shadow(static_base, box)
                clip_masks[box.layer_index] = _rounded_mask(box.w, box.h, CARD_RADIUS)
                clip_buffers[box.layer_index] = _ClipBuffer(layer, theme.card)
                continue

            card_bg = theme.code_bg if box.kind == "code" else theme.card
            ink = theme.code_ink if box.kind == "code" else theme.card_ink
            _draw_card_base(static_base, box, card_bg)
            _draw_ellipsis_dots(draw, box, theme.muted)

            assert box.fonts is not None
            if not box.highlights:
                overlay = _render_text_overlay(box, box.fonts, ink, bold_line_number=None)
                region = static_base.crop((box.x, box.y, box.x + box.w, box.y + box.h)).convert("RGBA")
                static_base.paste(Image.alpha_composite(region, overlay).convert("RGB"), (box.x, box.y))
            else:
                variants: dict[int | None, Image.Image] = {
                    None: _render_text_overlay(box, box.fonts, ink, bold_line_number=None)
                }
                if box.kind == "code":
                    for hl in box.highlights:
                        if hl.line_number is not None and hl.line_number not in variants:
                            variants[hl.line_number] = _render_text_overlay(
                                box, box.fonts, ink, bold_line_number=hl.line_number
                            )
                text_overlays[box.layer_index] = variants

        cache = _SceneCache(
            static_base=static_base,
            clip_masks=clip_masks,
            clip_buffers=clip_buffers,
            text_overlays=text_overlays,
        )
        self._scene_caches[scene_idx] = cache
        return cache

    def render_scene(self, scene_idx: int, local_t: float) -> Image.Image:
        scene = self.storyboard.scenes[scene_idx]
        boxes = self.layouts[scene_idx]
        theme = self.storyboard.theme
        cache = self._get_scene_cache(scene_idx)

        clamped_t = max(0.0, min(scene.seconds, local_t))
        progress = clamped_t / scene.seconds
        canvas = cache.static_base.copy()
        draw = ImageDraw.Draw(canvas)

        for box in boxes:
            if box.kind == "clip":
                buf = cache.clip_buffers[box.layer_index]
                frame_img = buf.frame_at(progress, box)
                canvas.paste(frame_img, (box.x, box.y), cache.clip_masks[box.layer_index])
            elif box.highlights:
                card_bg = theme.code_bg if box.kind == "code" else theme.card
                active_line = _draw_animated_highlights(
                    draw, box, clamped_t, theme.highlight, card_bg
                )
                variants = cache.text_overlays[box.layer_index]
                overlay = variants.get(active_line, variants[None])
                region = canvas.crop((box.x, box.y, box.x + box.w, box.y + box.h)).convert("RGBA")
                canvas.paste(Image.alpha_composite(region, overlay).convert("RGB"), (box.x, box.y))

        return canvas


def _ease_out_cubic(p: float) -> float:
    clamped = max(0.0, min(1.0, p))
    return 1.0 - (1.0 - clamped) ** 3


def _draw_pill(draw: ImageDraw.ImageDraw, rect: Rect, fill: RGB) -> None:
    x0, y0, x1, y1 = rect
    if x1 <= x0 or y1 <= y0:
        return
    r = max(0, min(HIGHLIGHT_RADIUS, int((x1 - x0) / 2), int((y1 - y0) / 2)))
    draw.rounded_rectangle([x0, y0, x1, y1], radius=r, fill=fill)


def _draw_animated_highlights(
    draw: ImageDraw.ImageDraw,
    box: Box,
    local_t: float,
    highlight_color: RGB,
    card_bg: RGB,
) -> int | None:
    """현재 시각의 강조 배경을 그리고, 굵게 표시할 code 줄 번호(없으면 None)를 반환한다."""
    hls = box.highlights
    if not hls or local_t < hls[0].at:
        return None

    idx = 0
    for i, hl in enumerate(hls):
        if hl.at <= local_t:
            idx = i
        else:
            break

    curr = hls[idx]
    raw_p = min(1.0, max(0.0, (local_t - curr.at) / HIGHLIGHT_TRANSITION_SECONDS))
    p = _ease_out_cubic(raw_p)

    if idx == 0:
        if p <= 0.0:
            return None
        blended = _blend_rgb(card_bg, highlight_color, p)
        for rect in curr.rects:
            _draw_pill(draw, rect, blended)
        return curr.line_number if p >= 0.5 else None

    prev = hls[idx - 1]
    r0 = prev.rects[0]
    r1 = curr.rects[0]
    interp: Rect = (
        r0[0] + (r1[0] - r0[0]) * p,
        r0[1] + (r1[1] - r0[1]) * p,
        r0[2] + (r1[2] - r0[2]) * p,
        r0[3] + (r1[3] - r0[3]) * p,
    )
    _draw_pill(draw, interp, highlight_color)

    if len(prev.rects) > 1 and p < 1.0:
        fade_out = _blend_rgb(card_bg, highlight_color, 1.0 - p)
        for extra in prev.rects[1:]:
            _draw_pill(draw, extra, fade_out)
    if len(curr.rects) > 1 and p > 0.0:
        fade_in = _blend_rgb(card_bg, highlight_color, p)
        for extra in curr.rects[1:]:
            _draw_pill(draw, extra, fade_in)

    return curr.line_number if p >= 0.5 else prev.line_number


def draw_frame(
    storyboard: Storyboard,
    layouts: list[list[Box]],
    t: float,
    *,
    renderer: SceneRenderer | None = None,
) -> Image.Image:
    """전체 타임라인 시각 t(초)의 1080x2160 RGB 프레임을 그린다."""
    engine = renderer if renderer is not None else SceneRenderer(storyboard, layouts)
    scenes = storyboard.scenes
    starts: list[float] = []
    acc = 0.0
    for scene in scenes:
        starts.append(acc)
        acc += scene.seconds
    total = acc
    clamped_t = max(0.0, min(total, t))

    # 장면 경계 0.3초 교차 페이드(앞 끝 0.15 + 뒤 시작 0.15) 확인
    for i in range(len(scenes) - 1):
        boundary = starts[i + 1]
        half = min(TRANSITION_SECONDS / 2.0, scenes[i].seconds / 2.0, scenes[i + 1].seconds / 2.0)
        if (boundary - half) < clamped_t < (boundary + half):
            alpha = (clamped_t - (boundary - half)) / (2.0 * half)
            img_a = engine.render_scene(i, clamped_t - starts[i])
            img_b = engine.render_scene(i + 1, clamped_t - starts[i + 1])
            return Image.blend(img_a, img_b, alpha)

    active = len(scenes) - 1
    for i, start in enumerate(starts):
        if clamped_t < start + scenes[i].seconds:
            active = i
            break
    return engine.render_scene(active, clamped_t - starts[active])


def build_report(storyboard: Storyboard) -> dict[str, Any]:
    """R5 검증을 위한 report.json 구조를 생성한다."""
    sources: list[dict[str, Any]] = []
    file_index: dict[str, dict[str, Any]] = {}

    for scene in storyboard.scenes:
        for l_idx, layer in enumerate(scene.layers):
            entry = file_index.get(layer.file)
            if entry is None:
                entry = {"file": layer.file, "sha256": layer.sha256}
                file_index[layer.file] = entry

            if isinstance(layer, ClipLayer):
                media_range = (
                    [layer.from_sec, layer.to_sec]
                    if (layer.from_sec is not None and layer.to_sec is not None)
                    else None
                )
                sources.append(
                    {
                        "scene": scene.index,
                        "layer": l_idx,
                        "type": "clip",
                        "file": layer.file,
                        "sha256": layer.sha256,
                        "mediaRange": media_range,
                    }
                )
                if media_range is not None:
                    entry.setdefault("mediaRanges", []).append(media_range)
            else:
                ranges = [[s, e] for s, e in layer.line_ranges]
                sources.append(
                    {
                        "scene": scene.index,
                        "layer": l_idx,
                        "type": layer.type,
                        "file": layer.file,
                        "sha256": layer.sha256,
                        "lines": ranges,
                    }
                )
                entry.setdefault("lineRanges", []).extend(ranges)

    return {
        "reel": storyboard.reel,
        "commit": storyboard.commit,
        "fps": FPS,
        "duration": storyboard.total_seconds,
        "frames": storyboard.total_frames,
        "width": WIDTH,
        "height": HEIGHT,
        "posterAt": storyboard.poster_at,
        "sources": sources,
        "files": [file_index[k] for k in sorted(file_index)],
    }


def render(
    storyboard: Storyboard,
    out_dir: Path | str,
    fonts: FontPack | None = None,
    *,
    layouts: list[list[Box]] | None = None,
) -> dict[str, Any]:
    """모든 장면을 검증·배치한 뒤 video.mp4, poster.webp, report.json을 원자적으로 출력한다."""
    if layouts is not None:
        computed_layouts = layouts
    elif fonts is not None:
        computed_layouts = [layout_scene(scene, fonts) for scene in storyboard.scenes]
    else:
        raise StoryboardError("render 호출 시 fonts 또는 layouts 중 하나가 필요합니다")
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise StoryboardError("ffmpeg 실행 파일을 찾을 수 없습니다")

    out_path = Path(out_dir).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    for name in ("video.mp4", "poster.webp", "report.json"):
        if (out_path / name).exists() and not (out_path / name).is_file():
            raise StoryboardError(f"출력 자리에 파일이 아닌 항목이 있습니다: {out_path / name}")
    tmp_dir = Path(tempfile.mkdtemp(prefix=f".{out_path.name}.tmp-", dir=out_path.parent))
    keep_tmp = False

    try:
        video_tmp = tmp_dir / "video.mp4"
        poster_tmp = tmp_dir / "poster.webp"
        report_tmp = tmp_dir / "report.json"

        engine = SceneRenderer(storyboard, computed_layouts)
        total_frames = storyboard.total_frames

        cmd = [
            ffmpeg,
            "-y",
            "-nostats",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{WIDTH}x{HEIGHT}",
            "-r",
            str(FPS),
            "-i",
            "-",
            "-an",
            "-c:v",
            "libx264",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(video_tmp),
        ]

        # Windows 파이프 데드락을 피하기 위해 stderr를 임시 파일로 받는다.
        with tempfile.TemporaryFile() as stderr_file:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=stderr_file,
            )
            assert proc.stdin is not None
            try:
                for frame_idx in range(total_frames):
                    t = frame_idx / float(FPS)
                    frame = draw_frame(storyboard, computed_layouts, t, renderer=engine)
                    proc.stdin.write(frame.tobytes())
                proc.stdin.close()
                returncode = proc.wait()
            except Exception:
                try:
                    proc.stdin.close()
                except OSError:
                    pass
                proc.kill()
                proc.wait()
                raise

            if returncode != 0:
                stderr_file.seek(0)
                err_msg = stderr_file.read().decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"ffmpeg 인코딩 실패 (code={returncode}): {err_msg}")

        poster_frame = draw_frame(storyboard, computed_layouts, storyboard.poster_at, renderer=engine)
        poster_frame.save(poster_tmp, format="WEBP", quality=90)

        report = build_report(storyboard)
        report_tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        out_path.mkdir(parents=True, exist_ok=True)
        names = ("video.mp4", "poster.webp", "report.json")
        backup_dir = tmp_dir / "previous"
        backup_dir.mkdir()
        moved: list[str] = []
        placed: list[str] = []
        try:
            for name in names:
                if (out_path / name).exists():
                    os.replace(out_path / name, backup_dir / name)
                    moved.append(name)
            for name in names:
                os.replace(tmp_dir / name, out_path / name)
                placed.append(name)
        except BaseException as exc:
            # 세 파일은 한 묶음이다. 하나라도 못 바꾸거나 도중에 중단되면(Ctrl+C 포함) 이전 묶음으로 되돌린다.
            try:
                for name in placed:
                    (out_path / name).unlink()
                for name in moved:
                    os.replace(backup_dir / name, out_path / name)
            except OSError:
                # 되돌리기도 실패하면 이전 파일이 남아 있는 임시 폴더를 지우지 않는다.
                keep_tmp = True
                raise RuntimeError(f"출력 교체와 복원에 실패했습니다. 이전 파일: {backup_dir}") from exc
            raise
        return report
    finally:
        if not keep_tmp:
            shutil.rmtree(tmp_dir, ignore_errors=True)


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Trendar 릴스 영상 렌더러")
    parser.add_argument("storyboard", type=Path, help="장면 기술 JSON 경로")
    parser.add_argument("--source", required=True, type=Path, help="고정 커밋 저장소 폴더")
    parser.add_argument("--out", required=True, type=Path, help="출력 폴더")
    parser.add_argument("--font-mono", required=True, type=Path, help="고정폭 일반 글꼴 (.ttf)")
    parser.add_argument("--font-mono-bold", required=True, type=Path, help="고정폭 굵은 글꼴 (.ttf)")
    parser.add_argument("--font-sans", required=True, type=Path, help="가변폭 본문 글꼴 (.ttf)")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_arg_parser()
    args = parser.parse_args(argv)
    try:
        storyboard = load_storyboard(args.storyboard, args.source)
        fonts = FontPack(args.font_mono, args.font_mono_bold, args.font_sans)
        layouts = [layout_scene(scene, fonts) for scene in storyboard.scenes]
        render(storyboard, args.out, fonts, layouts=layouts)
    except StoryboardError as exc:
        print(f"오류: {exc}", file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"렌더 실패: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
