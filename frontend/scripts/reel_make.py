"""릴스 한 편 초안을 한 번에 만든다: 저장소 고정 → 운영 판정 → AI 초안 → 근거 점검 → 더빙 → 렌더 → reel.json.

  python frontend/scripts/reel_make.py draft <owner>/<name> [--commit SHA] [--id ID] [--from 단계]
  python frontend/scripts/reel_make.py install <id> [--replace] [--font-source Pretendard.woff2]

draft는 작업 폴더(.reel-work/<id>/)에만 쓴다. 피드에 넣는 것은 사람이 결과를 보고 install로 한다.
필요: gh(로그인), git, node, ffmpeg, agy, Pillow·fontTools·requests·msgpack, Fish Audio 키(FISH_API_KEY 또는 backend/.env),
목소리 참조(.reel-voice/voice.json), 이 OS용 운영 판정 엔진(backend/native — cd backend && npm run build:engine).
"""
from __future__ import annotations

import argparse
import datetime as dt
import difflib
import hashlib
import json
import math
import os
import re
import shutil
import stat
import subprocess
import sys
import unicodedata
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))

import reel_render  # noqa: E402

CONTENT = ROOT / 'frontend/src/reels/content'
FONTS = HERE / 'fonts'
STAGES = ['fetch', 'security', 'draft', 'dub', 'render', 'assemble']
LEAD, TAIL = 0.25, 0.5  # 음성 앞 여백, 끝 여백 기준(초)

# gate.ts의 허용 목록과 같다. 최종 판정은 게이트가 한다.
LICENSES = {
    'MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'MPL-2.0', 'Unlicense',
    'GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0-only', 'GPL-3.0-or-later', 'GPL-2.0', 'GPL-3.0',
    'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0-only', 'LGPL-3.0-or-later', 'LGPL-2.1', 'LGPL-3.0',
    'AGPL-3.0-only', 'AGPL-3.0-or-later', 'AGPL-3.0',
}
IMAGE_EXT = {'.gif', '.png', '.jpg', '.jpeg', '.webp'}
CODE_EXT = {'.py', '.ts', '.tsx', '.js', '.mjs', '.rs', '.go', '.rb', '.java', '.kt', '.swift', '.c', '.cc', '.cpp', '.h', '.sh'}
BANNED = ['최고', '완벽', '혁신', '압도적', '게임 체인저', '무조건', '!', 'http://', 'https://', '설치해 봤', '실행해 봤', '돌려 봤']

# 초안은 이름만 고른다. reel: 앱 화면 색(gate.ts theme), render: 영상 색(reel_render.py theme).
PALETTES: dict[str, dict[str, dict[str, str]]] = {
    'forest': {'reel': {'signal': '#7ee0a8', 'signalInk': '#1d6b45', 'playerBg': '#0b1015', 'artifactBg': '#121a21'},
               'render': {'bgTop': '#0b1015', 'bgBottom': '#101a1f', 'card': '#141d24', 'cardInk': '#e8eef2', 'highlight': '#1f5c41', 'muted': '#8a98a3'}},
    'indigo': {'reel': {'signal': '#b2afff', 'signalInk': '#5545ac', 'playerBg': '#211e42', 'artifactBg': '#262638'},
               'render': {'bgTop': '#211e42', 'bgBottom': '#191733', 'card': '#262638', 'cardInk': '#eceaf5', 'highlight': '#4b3fa0', 'muted': '#9a98ad'}},
    'amber': {'reel': {'signal': '#f2c66d', 'signalInk': '#7a5410', 'playerBg': '#2b2416', 'artifactBg': '#302a1d'},
              'render': {'bgTop': '#2b2416', 'bgBottom': '#211b10', 'card': '#302a1d', 'cardInk': '#eceaf5', 'highlight': '#7a5a14', 'muted': '#9a98ad'}},
    'teal': {'reel': {'signal': '#8ae0c5', 'signalInk': '#146855', 'playerBg': '#102b29', 'artifactBg': '#1b302e'},
             'render': {'bgTop': '#102b29', 'bgBottom': '#0c2120', 'card': '#1b302e', 'cardInk': '#eceaf5', 'highlight': '#1d6f5c', 'muted': '#9a98ad'}},
    'blue': {'reel': {'signal': '#8fb3ff', 'signalInk': '#2453b8', 'playerBg': '#1a1f2b', 'artifactBg': '#1e2533'},
             'render': {'bgTop': '#1a1f2b', 'bgBottom': '#141824', 'card': '#1e2533', 'cardInk': '#e9edf5', 'highlight': '#2c4f9e', 'muted': '#8d97ab'}},
    'cream': {'reel': {'signal': '#3ddc84', 'signalInk': '#17703f', 'playerBg': '#2a2a22', 'artifactBg': '#23302a'},
              'render': {'bgTop': '#efe6cf', 'bgBottom': '#d8ccae', 'card': '#fffdf5', 'cardInk': '#1c2329', 'highlight': '#f5cf73', 'muted': '#6b6658'}},
}


class Stop(Exception):
    """사유를 알리고 멈춘다(자격 미달, 점검 실패, 도구 없음)."""


def say(message: str) -> None:
    print(message, flush=True)


def child_env() -> dict[str, str]:
    """자식 프로세스(gh·git·agy·node·ffmpeg)에는 더빙 키를 넘기지 않는다."""
    return {k: v for k, v in os.environ.items() if k != 'FISH_API_KEY'}


def run(*cmd: str | Path, cwd: Path | None = None, stdin: str | None = None, timeout: int = 600, check: bool = True) -> subprocess.CompletedProcess[str]:
    result = subprocess.run([str(c) for c in cmd], cwd=cwd, input=stdin, capture_output=True, text=True, encoding='utf8', errors='replace',
                            timeout=timeout, env=child_env())
    if check and result.returncode != 0:
        raise Stop(f'명령 실패({result.returncode}): {" ".join(str(c) for c in cmd[:4])} …\n{(result.stderr or result.stdout)[-600:]}')
    return result


def load(path: Path) -> Any:
    return json.loads(path.read_text('utf8'))


def save(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf8')


# ── 순수 함수: 자격·파일 선별 ─────────────────────────────────────────────

def license_allowed(expr: str | None) -> bool:
    """gate.ts의 licenseAllowed와 같은 문법: OR와 괄호로만 이은 SPDX 식."""
    if not expr or not expr.strip():
        return False
    tokens = re.findall(r'\(|\)|[^\s()]+', expr)
    at = 0

    def term() -> bool:
        nonlocal at
        token = tokens[at] if at < len(tokens) else None
        at += 1
        if token == '(':
            if not either():
                return False
            closed = at < len(tokens) and tokens[at] == ')'
            at += 1
            return closed
        return token in LICENSES

    def either() -> bool:
        nonlocal at
        if not term():
            return False
        while at < len(tokens) and tokens[at] == 'OR':
            at += 1
            if not term():
                return False
        return True

    return either() and at == len(tokens)


def eligibility(meta: dict[str, Any], license_expr: str | None) -> list[str]:
    why = []
    if not license_allowed(license_expr):
        why.append(f'허용하지 않는 라이선스: {license_expr or "없음"} (직접 확인했다면 --license, --license-basis로 지정)')
    if meta.get('archived'):
        why.append('보관된 저장소')
    if meta.get('fork'):
        why.append('포크 저장소')
    return why


def pick_files(tree: list[tuple[str, int]]) -> list[str]:
    """전체 파일 목록에서 초안에 줄 파일을 고른다: README·LICENSE·매니페스트·문서·예제·그림."""
    picked: list[str] = []

    def take(candidates: list[tuple[str, int]], limit: int) -> None:
        for path, _ in candidates[:limit]:
            if path not in picked:
                picked.append(path)

    def depth(path: str) -> int:
        return path.count('/')

    lower = [(p, s, p.lower()) for p, s in tree]
    readmes = [(p, s) for p, s, l in lower if re.fullmatch(r'readme[^/]*', l) and s <= 300_000]
    take(sorted(readmes, key=lambda x: (x[0].lower() != 'readme.md', len(x[0]))), 4)
    take([(p, s) for p, s, l in lower if re.fullmatch(r'(licen[sc]e|copying)[^/]*', l) and s <= 100_000], 3)
    take([(p, s) for p, s, l in lower if l in ('package.json', 'cargo.toml', 'pyproject.toml', 'go.mod') and s <= 50_000], 2)
    take([(p, s) for p, s, l in lower if re.fullmatch(r'docs/readme[^/]*\.md', l) and s <= 300_000], 3)
    docs = [(p, s) for p, s, l in lower if re.match(r'(apps/)?docs?/', l) and l.endswith(('.md', '.mdx')) and s <= 60_000 and depth(p) <= 5]
    take(sorted(docs, key=lambda x: (depth(x[0]), len(x[0]))), 8)
    examples = [(p, s) for p, s, l in lower if re.match(r'(examples?|demos?|samples?)/', l) and Path(l).suffix in CODE_EXT and s <= 20_000]
    take(sorted(examples, key=lambda x: (depth(x[0]), x[1])), 6)
    media = [(p, s) for p, s, l in lower if Path(l).suffix in IMAGE_EXT and s <= 8_000_000
             and re.search(r'(^|/)(assets?|images?|img|media|screenshots?|\.github)(/|$)', l) and not re.search(r'(favicon|icon-|apple-touch|badge)', l)]
    take(sorted(media, key=lambda x: (not x[0].lower().endswith('.gif'), -x[1])), 8)
    return picked


def readme_images(text: str, tree_paths: set[str]) -> list[str]:
    """README가 가리키는 저장소 안 그림(상대 경로, 또는 같은 저장소를 가리키는 절대 주소)."""
    found: list[str] = []
    refs = re.findall(r'!\[[^\]]*\]\(([^)\s]+)', text) + re.findall(r'<img[^>]+src=["\']([^"\']+)', text)
    images = [p for p in tree_paths if Path(p.lower()).suffix in IMAGE_EXT]
    for ref in refs:
        ref = ref.split('?')[0].split('#')[0]
        rel = ref[2:] if ref.startswith('./') else ref.lstrip('/')
        hit = rel if rel in tree_paths else next((p for p in sorted(images, key=len, reverse=True) if ref.endswith('/' + p)), None)
        if hit and Path(hit.lower()).suffix in IMAGE_EXT and hit not in found:
            found.append(hit)
    return found[:8]


def sparse_pattern(path: str) -> str:
    return '/' + re.sub(r'([\\*?\[\]])', r'\\\1', path)


# ── 순수 함수: 초안 점검 ─────────────────────────────────────────────────

def _norm(text: str) -> str:
    return re.sub(r'\s+', ' ', text).strip()


def caption_width(line: str) -> float:
    """한글·한자는 1, 영문·숫자·공백·기호는 0.5."""
    return sum(1.0 if ord(ch) >= 0x2E80 else 0.5 for ch in line)


def _numbers(text: str) -> list[str]:
    return [n.replace(',', '') for n in re.findall(r'\d+(?:[.,]\d+)*', text)]


def _has_number(number: str, text: str) -> bool:
    """숫자가 다른 숫자의 일부가 아니라 그 값 그대로 있는지(1은 0.1이나 21에 들어 있어도 없는 것)."""
    return re.search(r'(?<![\d.])' + re.escape(number) + r'(?!\d|\.\d)', text) is not None


class Source:
    """고정 커밋 폴더의 글 파일을 줄 단위로 읽는다(한 번 읽은 파일은 기억).
    allowed를 주면 그 목록(받아 온 저장소 파일)에 적힌 경로 그대로만 읽는다 — 보조 파일·경로 별칭을 근거로 쓰지 못하게."""

    def __init__(self, root: Path, allowed: list[str] | None = None) -> None:
        self.root = root.resolve()
        self.allowed = None if allowed is None else set(allowed)
        self._cache: dict[str, list[str] | None] = {}

    def path(self, rel: Any) -> Path | None:
        if not isinstance(rel, str) or not rel or rel.startswith(('/', '_')) or '\\' in rel or any(part in ('', '.', '..') for part in rel.split('/')):
            return None
        if self.allowed is not None and rel not in self.allowed:
            return None
        target = self.root / rel
        if target.is_symlink() or not target.is_file():
            return None
        return target if self.root in target.resolve().parents else None

    def lines(self, rel: Any) -> list[str] | None:
        if not isinstance(rel, str):
            return None
        if rel not in self._cache:
            target = self.path(rel)
            try:
                self._cache[rel] = target.read_text('utf8').splitlines() if target else None
            except UnicodeDecodeError:
                self._cache[rel] = None
        return self._cache[rel]

    def find(self, rel: str, needle: str, span: int = 12) -> tuple[int, int] | None:
        """needle(공백 정규화)이 들어 있는 가장 짧은 줄 범위."""
        lines = self.lines(rel) or []
        for width in range(1, span + 1):
            for start in range(0, len(lines) - width + 1):
                if needle in _norm(' '.join(lines[start:start + width])):
                    return start + 1, start + width
        return None

    def read_text(self) -> str:
        """지금까지 읽은 파일 전체."""
        return ' '.join(' '.join(lines) for lines in self._cache.values() if lines)


def check_draft(draft: dict[str, Any], source_dir: Path, media: dict[str, dict[str, Any]], allowed: list[str] | None = None) -> tuple[list[str], list[str]]:
    """초안을 고정 커밋 파일과 대조한다. 줄 번호만 어긋난 인용·발췌는 고치고 경고로 남긴다. (오류, 경고)를 돌려준다."""
    errors: list[str] = []
    warnings: list[str] = []
    src = Source(source_dir, allowed)
    sentences = draft.get('sentences') or []
    scenes = draft.get('scenes') or []
    card = draft.get('card') or {}
    long_read = draft.get('longRead') or {}
    cited: list[str] = []
    own: dict[int, list[str]] = {}  # 문장 번호 → 그 문장의 근거 글(인용·근거 줄·그 장면에 보이는 줄)

    if not 5 <= len(sentences) <= 7:
        errors.append(f'문장은 5~7개여야 해요(지금 {len(sentences)}개)')

    for i, s in enumerate(sentences, 1):
        where = f'문장 {i}'
        caption = s.get('caption') or ''
        rows = caption.split('\n')
        if not caption.strip() or len(rows) > 2:
            errors.append(f'{where}: 자막은 한두 줄이어야 해요')
        for row in rows:
            if caption_width(row) > 16:
                errors.append(f'{where}: 자막 한 줄이 너무 길어요({caption_width(row):g}자 폭, 16 이내) — "{row}"')
        speak = s.get('speak') or ''
        if not speak.strip() or '\n' in speak:
            errors.append(f'{where}: speak는 줄바꿈 없는 한 문장이어야 해요')
        if re.search(r'[0-9A-Za-z]', speak):
            errors.append(f'{where}: speak에 숫자·영문이 있어요(한글 발음으로) — "{speak}"')
        if len(re.findall(r'[가-힣]', speak)) > 30:
            warnings.append(f'{where}: speak가 길어요(30음절 초과)')
        lines = src.lines(s.get('file'))
        quote = _norm(s.get('quote') or '')
        span = s.get('lines')
        if lines is None:
            errors.append(f'{where}: 근거 파일이 없어요 — {s.get("file")}')
            continue
        if len(quote) < 12:
            errors.append(f'{where}: 인용이 너무 짧아요')
            continue
        ok = isinstance(span, list) and len(span) == 2 and all(isinstance(n, int) for n in span) and 1 <= span[0] <= span[1] <= len(lines)
        if not ok or quote not in _norm(' '.join(lines[span[0] - 1:span[1]])):
            found = src.find(s['file'], quote)
            if not found:
                errors.append(f'{where}: 인용이 {s["file"]}에 그대로 없어요 — "{quote[:60]}"')
                continue
            warnings.append(f'{where}: 인용 줄 번호를 {span} → {list(found)}로 고쳤어요')
            s['lines'] = span = list(found)
        own[i] = [' '.join(lines[span[0] - 1:span[1]]), quote]
        cited.extend(own[i])

    total = sum(len(re.findall(r'[가-힣]', s.get('speak') or '')) for s in sentences)
    if sentences and not 85 <= total <= 135:
        warnings.append(f'읽을 글이 한글 {total}자예요(100~125자 권장, 약 4.8자가 1초)')

    order = [n for scene in scenes for n in (scene.get('sentences') or [])]
    if order != list(range(1, len(sentences) + 1)):
        errors.append(f'장면의 문장 번호가 1..{len(sentences)}을 순서대로 한 번씩 담아야 해요(지금 {order})')

    text_scenes = 0
    for si, scene in enumerate(scenes, 1):
        layers = scene.get('layers') or []
        has_text = False
        for li, layer in enumerate(layers):
            where = f'장면 {si} 레이어 {li}'
            kind, rel = layer.get('type'), layer.get('file')
            if src.path(rel) is None:
                errors.append(f'{where}: 파일이 없어요 — {rel}')
                continue
            if kind == 'clip':
                info = media.get(rel)
                if Path(rel.lower()).suffix not in IMAGE_EXT or info is None:
                    errors.append(f'{where}: clip은 _MEDIA.tsv의 그림·GIF만 돼요 — {rel}')
                elif info['frames'] > 1:
                    start, end = layer.get('from'), layer.get('to')
                    if not (isinstance(start, (int, float)) and isinstance(end, (int, float)) and 0 <= start < end <= info['seconds'] + 0.05):
                        errors.append(f'{where}: GIF 구간 from/to가 0~{info["seconds"]:g}초 안이어야 해요')
                else:
                    layer.pop('from', None)
                    layer.pop('to', None)
                continue
            has_text = True
            lines = src.lines(rel)
            ranges = layer.get('lines') or []
            valid = lines is not None and ranges and all(len(r) == 2 and 1 <= r[0] <= r[1] <= len(lines) for r in ranges) \
                and all(ranges[k][1] < ranges[k + 1][0] for k in range(len(ranges) - 1))
            if not valid:
                errors.append(f'{where}: lines가 파일 줄 범위(오름차순, 겹침 없음)가 아니에요 — {ranges}')
                continue
            shown = [lines[n - 1] for a, b in ranges for n in range(a, b + 1)]
            cited.extend(shown)
            for n in scene.get('sentences') or []:
                if isinstance(n, int):
                    own.setdefault(n, []).extend(shown)
            if kind == 'code':
                if any(ln.strip().startswith('```') for ln in shown):
                    errors.append(f'{where}: 코드 울타리 줄(```)은 빼세요')
                if any(len(ln.strip()) > 44 for ln in shown):
                    warnings.append(f'{where}: 44자를 넘는 코드 줄이 있어 꺾여 보여요')
                if len(shown) > 8:
                    warnings.append(f'{where}: 코드가 {len(shown)}줄이에요(2~7줄 권장)')
            else:
                layer.setdefault('strip', 'markdown')
                if any(re.search(r'<(img|p|a|div|picture|source)\b', ln) for ln in shown):
                    errors.append(f'{where}: HTML 태그가 있는 줄은 쓰지 마세요')
                if sum(len(ln) for ln in shown) > 480:
                    warnings.append(f'{where}: 글이 {sum(len(ln) for ln in shown)}자예요(400자 이하 권장)')
        text_scenes = text_scenes + 1 if not any(layer.get('type') == 'clip' for layer in layers) else 0
        if text_scenes == 3:
            warnings.append(f'장면 {si}: 글만 있는 장면이 세 번 이어져요')

        seen: set[int] = set()
        for hi, h in enumerate(scene.get('highlights') or []):
            where = f'장면 {si} 강조 {hi}'
            li, n = h.get('layer'), h.get('sentence')
            if n not in (scene.get('sentences') or []):
                errors.append(f'{where}: 이 장면의 문장이 아니에요 — {n}')
                continue
            if not isinstance(li, int) or not 0 <= li < len(layers) or layers[li].get('type') == 'clip':
                errors.append(f'{where}: 강조는 code·doc 레이어에만 돼요 — layer {li}')
                continue
            layer = layers[li]
            lines = src.lines(layer.get('file')) or []
            ranges = [r for r in (layer.get('lines') or []) if len(r) == 2]
            numbers = [n2 for a, b in ranges for n2 in range(a, b + 1) if 1 <= n2 <= len(lines)]
            if layer.get('type') == 'code':
                if h.get('line') not in numbers:
                    errors.append(f'{where}: code 강조 line은 그 레이어의 줄 번호여야 해요 — {h.get("line")}')
                    continue
            else:
                match = h.get('match')
                stripped = [reel_render.strip_doc_line(lines[n2 - 1], layer.get('strip', 'markdown')) for n2 in numbers]
                if not isinstance(match, str) or len(match.strip()) < 3 or not any(match in ln for ln in stripped):
                    errors.append(f'{where}: match가 그 레이어의 한 줄 안에 그대로 없어요 — "{match}"')
                    continue
            seen.add(n)
        if has_text:
            for n in scene.get('sentences') or []:
                if n not in seen:
                    warnings.append(f'장면 {si}: 문장 {n}에 강조가 없어요')

    origin_lines = src.lines(card.get('origin'))
    proof = card.get('proofLines')
    if origin_lines is None:
        errors.append(f'카드: origin 파일이 없어요 — {card.get("origin")}')
    else:
        spans = []
        for row in card.get('artifact') or []:
            row['code'] = code = (row.get('code') or '').strip()
            line = next((k for k, ln in enumerate(origin_lines, 1) if code and code in ln), None)
            if line is None:
                near = src.find(card['origin'], _norm(code), span=1) if code else None
                if not near:
                    errors.append(f'카드: 증거 발췌가 {card["origin"]}에 그대로 없어요 — "{code[:60]}"')
                    continue
                # 공백만 다른 발췌는 원문 줄로 바꿔 쓴다.
                line = near[0]
                row['code'] = code = origin_lines[line - 1].strip()
                warnings.append(f'카드: 증거 발췌를 원문 줄 그대로 바꿨어요 — {line}번 줄')
            spans.append(line)
            cited.append(origin_lines[line - 1])
            if len(code) > 60:
                warnings.append(f'카드: 증거 발췌 줄이 길어요({len(code)}자)')
        if spans:
            ok = isinstance(proof, list) and len(proof) == 2 and all(isinstance(n, int) for n in proof) and 1 <= proof[0] <= min(spans) and max(spans) <= proof[1] <= len(origin_lines)
            if not ok:
                warnings.append(f'카드: proofLines를 {proof} → {[min(spans), max(spans)]}로 고쳤어요')
                card['proofLines'] = proof = [min(spans), max(spans)]
            if proof[1] - proof[0] >= 30:
                errors.append('카드: proofLines는 30줄 이하여야 해요')
    for key in ('name', 'category', 'use', 'proofTitle', 'caption', 'proofLabel', 'summary'):
        if not (card.get(key) or '').strip():
            errors.append(f'카드: {key}가 비었어요')
    for key in ('title', 'intro', 'shown', 'unverified'):
        if not (long_read.get(key) or '').strip():
            errors.append(f'더 읽기: {key}가 비었어요')
    if draft.get('palette') not in PALETTES:
        errors.append(f'palette가 목록에 없어요 — {draft.get("palette")}')

    captions = {f'문장 {i} 자막': s.get('caption') or '' for i, s in enumerate(sentences, 1)}
    texts = dict(captions)
    texts.update({f'문장 {i} 읽을 글': s.get('speak') or '' for i, s in enumerate(sentences, 1)})
    texts.update({f'카드 {k}': card.get(k) or '' for k in ('use', 'caption', 'proofTitle', 'proofLabel', 'summary', 'category')})
    texts.update({f'카드 증거 {k} 설명': row.get('label') or '' for k, row in enumerate(card.get('artifact') or [], 1)})
    texts.update({f'더 읽기 {k}': long_read.get(k) or '' for k in ('title', 'intro', 'shown', 'unverified')})
    for where, value in texts.items():
        for word in BANNED:
            if word in value:
                errors.append(f'{where}: 쓰지 않는 표현 "{word}"')
    # 자막의 숫자는 그 문장의 근거에, 카드·더 읽기의 숫자는 읽은 저장소 파일 어딘가에 그대로 있어야 한다.
    everything = (' '.join(cited) + ' ' + src.read_text()).replace(',', '')
    for i, (where, value) in enumerate(captions.items(), 1):
        mine = ' '.join(own.get(i, [])).replace(',', '')
        for number in _numbers(value):
            if not _has_number(number, mine):
                errors.append(f'{where}: 숫자 {number}이(가) 이 문장의 근거 줄에 없어요')
    for where, value in texts.items():
        if where in captions or '읽을 글' in where:
            continue
        for number in _numbers(value):
            if not _has_number(number, everything):
                errors.append(f'{where}: 숫자 {number}이(가) 읽은 저장소 파일에 없어요')
    return errors, warnings


# ── 순수 함수: 시간 맞춤·조립 ─────────────────────────────────────────────

def sentence_cuts(speech: float, gaps: list[tuple[float, float]], weights: list[int]) -> list[float]:
    """한 번에 읽은 음성의 쉼(gaps) 중 문장 경계를 고른다. 문장 끝 쉼은 문장 안 쉼보다 길다:
    글자 수로 어림한 지점 ±1.5초 안에서 가장 긴 쉼, 없으면 가장 가까운 쉼. 뒤 문장 몫의 쉼은 남겨 둔다."""
    mids = sorted(((a + b) / 2, b - a) for a, b in gaps)

    def room(after: float) -> int:
        """after 뒤에 0.4초 넘게 띄워 둘 수 있는 경계 수."""
        count = 0
        for mid, _ in mids:
            if mid > after + 0.4:
                count, after = count + 1, mid
        return count

    cuts: list[float] = []
    last = 0.0
    for k in range(1, len(weights)):
        expect = last + (speech - last) * weights[k - 1] / sum(weights[k - 1:])
        later = len(weights) - 1 - k
        pool = [(mid, length) for mid, length in mids if mid > last + 0.4 and room(mid) >= later]
        if not pool:
            raise Stop('음성에서 문장 경계(쉼)를 찾지 못했어요. --from dub으로 다시 더빙해 보세요.')
        near = [g for g in pool if abs(g[0] - expect) <= 1.5]
        last = max(near, key=lambda g: g[1])[0] if near else min(pool, key=lambda g: abs(g[0] - expect))[0]
        cuts.append(last)
    return cuts


def total_seconds(speech: float) -> float:
    """끝 여백이 0.3초 이상 남으면 내림, 아니면 올림(길이 표시가 정수 초)."""
    need = LEAD + speech
    floor = math.floor(need + TAIL)
    return float(floor if floor - need >= 0.3 else math.ceil(need + TAIL))


def sentence_times(edges: list[float], total: float) -> list[tuple[float, float]]:
    """문장별 화면 구간. 첫 문장은 0부터, 마지막 문장은 끝까지."""
    n = len(edges) - 1
    return [(0.0 if i == 0 else LEAD + edges[i], total if i == n - 1 else LEAD + edges[i + 1]) for i in range(n)]


def build_storyboard(draft: dict[str, Any], reel_id: str, commit: str, times: list[tuple[float, float]]) -> dict[str, Any]:
    total = times[-1][1]
    board: dict[str, Any] = {'reel': reel_id, 'commit': commit, 'posterAt': round(total * 0.06, 2), 'scenes': []}
    look = PALETTES[draft['palette']]['render']
    board['theme'] = {**look, 'codeBg': look['card'], 'codeInk': look['cardInk']}
    for scene in draft['scenes']:
        start, end = times[scene['sentences'][0] - 1][0], times[scene['sentences'][-1] - 1][1]
        layers = []
        for layer in scene['layers']:
            if layer['type'] == 'clip':
                layers.append({k: layer[k] for k in ('type', 'file', 'from', 'to') if k in layer})
            else:
                keys = ('type', 'file', 'lines') if layer['type'] == 'code' else ('type', 'file', 'lines', 'strip')
                layers.append({**{k: layer[k] for k in keys if k in layer}, 'highlight': []})
        used: dict[int, int] = {}
        for h in scene.get('highlights') or []:
            t0, t1 = times[h['sentence'] - 1]
            k = used.get(h['sentence'], 0)
            used[h['sentence']] = k + 1
            at = round(max(0.0, t0 + (t1 - t0) * min(0.1 + 0.45 * k, 0.85) - start), 2)
            target = {'line': h['line']} if layers[h['layer']]['type'] == 'code' else {'match': h['match']}
            layers[h['layer']]['highlight'].append({'at': at, **target})
        for layer in layers:
            if 'highlight' in layer:
                layer['highlight'].sort(key=lambda item: item['at'])
        board['scenes'].append({'seconds': round(end - start, 3), 'layers': layers})
    board['scenes'][-1]['seconds'] = round(total - sum(s['seconds'] for s in board['scenes'][:-1]), 3)
    return board


def build_record(draft: dict[str, Any], source: dict[str, Any], security: dict[str, Any], dub: dict[str, Any], voice: dict[str, Any],
                 reel_id: str, position: int, model: str, today: str) -> dict[str, Any]:
    owner, name = source['fullName'].split('/')
    commit = source['commit']
    card = draft['card']
    blob = f'https://github.com/{owner}/{name}/blob/{commit}'
    proof = f'{blob}/{card["origin"]}#L{card["proofLines"][0]}-L{card["proofLines"][1]}'
    long_read = draft['longRead']
    blocks = [
        {'kind': 'p', 'text': long_read['intro']},
        {'kind': 'h3', 'text': '영상에 나온 것'},
        {'kind': 'p', 'text': long_read['shown']},
        {'kind': 'h3', 'text': '확인하지 않은 것'},
        {'kind': 'p', 'text': long_read['unverified']},
        {'kind': 'link', 'text': f'{card["proofLabel"]} ↗', 'href': proof},
    ]
    if source.get('licenseFile'):
        blocks.append({'kind': 'link', 'text': f'{source["license"]} 라이선스 ↗', 'href': f'{blob}/{source["licenseFile"]}'})
    total = int(dub['total'])
    return {
        'id': reel_id,
        'position': position,
        'status': 'held',
        'repo': {'id': source['id'], 'owner': owner, 'name': name},
        'review': {
            'reviewedAt': today,
            'commit': commit,
            'license': source['license'],
            'licenseBasis': source['licenseBasis'],
            'security': {'ruleVersion': security['ruleVersion'], 'verdict': security['verdict'], 'releaseLure': security['releaseLure'], 'checkedAt': security['checkedAt']},
            'candidate': {'report': 'frontend/scripts/reel_make.py', 'decision': 'draft'},
            'draftBy': {'text': f'agy {model}', 'video': '자동 렌더러(frontend/scripts/reel_render.py) — 저장소 원문·이미지만 사용'},
            'reasons': ['자동 초안 — 사람 검수 전'],
        },
        'card': {
            'name': name,
            'category': card['category'],
            'use': card['use'],
            'proofTitle': card['proofTitle'],
            'origin': card['origin'],
            'artifact': [{k: row[k] for k in ('code', 'label') if row.get(k)} for row in card['artifact']],
            'caption': card['caption'],
            'proofUrl': proof,
            'proofLabel': card['proofLabel'],
            'summary': card['summary'],
            'note': '저장소 자료와 원문 · 한국어 자막',
            'duration': total,
        },
        'theme': PALETTES[draft['palette']]['reel'],
        'cues': dub['cues'],
        'longRead': {'title': long_read['title'], 'blocks': blocks},
        'voice': {
            'provider': voice.get('provider', 'Fish Audio'),
            'model': voice.get('model', 'drama-3'),
            'voice': voice['label'],
            'credit': voice.get('credit', '해설 음성은 AI(Fish Audio)로 만들었어요.'),
            'generatedAt': today,
            'take': f'한 번에 읽기(single take), 속도 조절 없음 — 장면 길이를 문장 길이에 맞춰 렌더({total}초, 문장 {len(dub["cues"])}개)',
        },
    }


# ── 단계: 저장소 고정 ────────────────────────────────────────────────────

def gh(*args: str) -> Any:
    if not shutil.which('gh'):
        raise Stop('gh(GitHub CLI)가 필요해요.')
    return json.loads(run('gh', 'api', *args).stdout)


def _rmtree(path: Path) -> None:
    def unlock(func: Any, target: str, _exc: Any) -> None:
        os.chmod(target, stat.S_IWRITE)
        func(target)
    shutil.rmtree(path, onerror=unlock)


def media_table(source_dir: Path, files: list[str]) -> dict[str, dict[str, Any]]:
    from PIL import Image, ImageDraw

    table: dict[str, dict[str, Any]] = {}
    for rel in files:
        if Path(rel.lower()).suffix not in IMAGE_EXT or not (source_dir / rel).is_file():
            continue
        try:
            with Image.open(source_dir / rel) as im:
                # 지나치게 크거나 길쭉하거나 프레임이 많은 그림은 쓰지 않는다(디코딩 비용).
                if im.width * im.height > 20_000_000 or not 0.2 <= im.width / im.height <= 5:
                    continue
                frames = getattr(im, 'n_frames', 1)
                if frames > 900:
                    continue
                times = [0.0]
                if frames > 1:
                    for i in range(frames):
                        im.seek(i)
                        times.append(times[-1] + im.info.get('duration', 100) / 1000)
                table[rel] = {'width': im.width, 'height': im.height, 'frames': frames, 'seconds': round(times[-1], 2)}
                if frames > 1:
                    picks = sorted({round(k * (frames - 1) / 11) for k in range(12)})
                    tile_w = 400
                    tile_h = round(im.height * tile_w / im.width)
                    sheet = Image.new('RGB', (tile_w * 4, tile_h * math.ceil(len(picks) / 4)), '#000')
                    for k, i in enumerate(picks):
                        im.seek(i)
                        tile = im.convert('RGB').resize((tile_w, tile_h))
                        draw = ImageDraw.Draw(tile)
                        draw.rectangle((0, 0, 78, 16), fill='#000')
                        draw.text((4, 2), f't={times[i]:.1f}s', fill='#fff')
                        sheet.paste(tile, ((k % 4) * tile_w, (k // 4) * tile_h))
                    out = source_dir / '_frames' / f'{Path(rel).stem}-sheet.png'
                    out.parent.mkdir(exist_ok=True)
                    sheet.save(out)
        except (OSError, ValueError, Image.DecompressionBombError):
            continue
    return table


def stage_fetch(work: Path, args: argparse.Namespace) -> None:
    full = args.repo
    meta = gh(f'repos/{full}')
    if args.license and not args.license_basis:
        raise Stop('--license를 직접 지정할 때는 --license-basis로 근거(확인한 파일·줄)를 함께 적어야 해요.')
    license_expr = args.license or (meta.get('license') or {}).get('spdx_id')
    why = eligibility(meta, license_expr)
    if why:
        raise Stop('이 저장소로는 만들 수 없어요: ' + '; '.join(why))
    commit = args.commit or gh(f'repos/{full}/commits/{meta["default_branch"]}')['sha']
    if not re.fullmatch(r'[0-9a-f]{40}', commit):
        raise Stop('--commit은 40자리 커밋이어야 해요.')
    listing = gh(f'repos/{full}/git/trees/{commit}?recursive=1')
    # 일반 파일만(심볼릭 링크·서브모듈 제외), 제어 문자가 든 이름 제외 — 받은 폴더가 저장소 밖을 가리키지 않게.
    tree = [(e['path'], e.get('size', 0)) for e in listing['tree']
            if e['type'] == 'blob' and e.get('mode') in ('100644', '100755') and not any(unicodedata.category(ch)[0] == 'C' for ch in e['path'])]
    files = pick_files(tree)
    if not any(re.fullmatch(r'readme[^/]*', f.lower()) for f in files):
        raise Stop('루트에 README가 없어요.')

    source_dir = work / 'source'
    if source_dir.exists():
        _rmtree(source_dir)
    source_dir.mkdir(parents=True)
    say(f'  {full}@{commit[:8]} 파일 {len(files)}개 받는 중…')
    git = lambda *a, **kw: run('git', *a, cwd=source_dir, **kw)  # noqa: E731
    git('init', '-q')
    git('remote', 'add', 'origin', f'https://github.com/{meta["full_name"]}.git')
    git('sparse-checkout', 'set', '--no-cone', '--stdin', stdin='\n'.join(sparse_pattern(f) for f in files) + '\n')
    git('fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', commit)
    git('checkout', '-q', 'FETCH_HEAD')
    if git('rev-parse', 'HEAD').stdout.strip() != commit:
        raise Stop('받은 커밋이 요청한 커밋과 달라요.')
    readme = next(f for f in files if re.fullmatch(r'readme[^/]*', f.lower()))
    extra = [p for p in readme_images((source_dir / readme).read_text('utf8', errors='replace'), {p for p, _ in tree}) if p not in files
             and dict(tree)[p] <= 8_000_000]
    if extra:
        files += extra
        git('sparse-checkout', 'set', '--no-cone', '--stdin', stdin='\n'.join(sparse_pattern(f) for f in files) + '\n')
    _rmtree(source_dir / '.git')
    wanted = set(files)
    for path in sorted(source_dir.rglob('*'), reverse=True):
        rel = path.relative_to(source_dir).as_posix()
        if path.is_symlink() or (path.is_file() and rel not in wanted):
            path.unlink()
        elif path.is_dir() and not any(path.iterdir()):
            path.rmdir()
    files = [f for f in files if (source_dir / f).is_file()]

    media = media_table(source_dir, files)
    (source_dir / '_TREE.tsv').write_text('\n'.join(f'{size}\t{path}' for path, size in tree[:4000]) + '\n', encoding='utf8')
    (source_dir / '_MEDIA.tsv').write_text('path\tsize\tframes\tseconds\n' + ''.join(
        f'{rel}\t{m["width"]}x{m["height"]}\t{m["frames"]}\t{m["seconds"]}\n' for rel, m in media.items()), encoding='utf8')
    releases = gh(f'repos/{full}/releases?per_page=10')
    save(work / 'source.json', {
        'fullName': meta['full_name'], 'id': meta['id'], 'commit': commit, 'license': license_expr,
        'licenseBasis': args.license_basis or 'GitHub 라이선스 API(기본 브랜치 기준)',
        'licenseFile': next((f for f in files if re.fullmatch(r'(licen[sc]e|copying)[^/]*', f.lower())), None),
        'readme': readme, 'files': files, 'media': media,
        'meta': {k: meta.get(k) for k in ('language', 'forks_count', 'size', 'homepage', 'description', 'stargazers_count', 'created_at')},
        'releaseAssets': [a['name'] for r in releases for a in r.get('assets', [])],
    })


# ── 단계: 운영 판정 ──────────────────────────────────────────────────────

def stage_security(work: Path, args: argparse.Namespace) -> None:
    source = load(work / 'source.json')
    checked_at = dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    save(work / 'sec-input.json', {'fullName': source['fullName'], 'meta': source['meta'], 'releaseAssets': source['releaseAssets'],
                                    'readme': (work / 'source' / source['readme']).read_text('utf8', errors='replace')})
    if not shutil.which('node'):
        raise Stop('운영 판정에는 node가 필요해요.')
    result = run('node', 'frontend/scripts/reel_security.mjs', work / 'sec-input.json', cwd=ROOT, check=False)
    if result.returncode != 0:
        raise Stop('운영 판정 엔진을 실행하지 못했어요. 이 OS용 엔진을 빌드하세요: cd backend && npm run build:engine\n'
                   + (result.stderr or '')[-400:])
    verdict = {**json.loads(result.stdout.strip().splitlines()[-1]), 'checkedAt': checked_at}
    if verdict['verdict'] != 'clean' or verdict['releaseLure'] or verdict.get('baitLink'):
        # 걸린 판정은 통과 기록(security.json)으로 남기지 않는다 — 다시 실행해도 이 단계에서 멈추게.
        save(work / 'security-rejected.json', verdict)
        raise Stop(f'운영 판정에서 걸렸어요: verdict={verdict["verdict"]}, 릴리스 미끼={verdict["releaseLure"]}, '
                   f'파일호스팅 링크={verdict.get("baitLink")}, 신호={verdict["signals"]}')
    save(work / 'security.json', verdict)
    say(f'  운영 판정 clean (규칙 {verdict["ruleVersion"]}판)')


# ── 단계: AI 초안 + 점검 ─────────────────────────────────────────────────

def fallback_fonts() -> dict[str, Path] | None:
    """기본 글꼴에 없는 글자(한글 등)가 원문에 있을 때 세 글꼴을 모두 대신할 시스템 글꼴."""
    regular = os.environ.get('REEL_FONT_FALLBACK')
    pairs = [(regular, os.environ.get('REEL_FONT_FALLBACK_BOLD') or regular)] if regular else [
        ('C:/Windows/Fonts/NanumGothic.ttf', 'C:/Windows/Fonts/NanumGothicBold.ttf'),
        ('/usr/share/fonts/truetype/nanum/NanumGothic.ttf', '/usr/share/fonts/truetype/nanum/NanumGothicBold.ttf'),
        ('/Library/Fonts/NanumGothic.ttf', '/Library/Fonts/NanumGothicBold.ttf'),
        ('C:/Windows/Fonts/malgun.ttf', 'C:/Windows/Fonts/malgunbd.ttf'),
    ]
    for regular, bold in pairs:
        if regular and Path(regular).is_file():
            return {'mono': Path(regular), 'monoBold': Path(bold) if Path(bold).is_file() else Path(regular), 'sans': Path(regular)}
    return None


DEFAULT_FONTS = {'mono': FONTS / 'JetBrainsMono-Regular.ttf', 'monoBold': FONTS / 'JetBrainsMono-Bold.ttf', 'sans': FONTS / 'Inter.ttf'}


def dry_layout(board: dict[str, Any], source_dir: Path, scratch: Path) -> tuple[dict[str, Path] | None, str | None]:
    """렌더러로 미리 배치해 본다. (쓸 글꼴, 오류)를 돌려준다."""
    save(scratch, board)
    first_error = None
    for fonts in filter(None, [DEFAULT_FONTS, fallback_fonts()]):
        try:
            parsed = reel_render.load_storyboard(scratch, source_dir)
            pack = reel_render.FontPack(fonts['mono'], fonts['monoBold'], fonts['sans'])
            for scene in parsed.scenes:
                reel_render.layout_scene(scene, pack)
            return fonts, None
        except reel_render.StoryboardError as error:
            first_error = first_error or str(error)
    return None, first_error


def ask_agy(brief: str, source_dir: Path, model: str) -> tuple[dict[str, Any], dict[str, Any]]:
    agy = shutil.which('agy')
    if not agy:
        raise Stop('agy(Antigravity CLI)가 필요해요.')
    result = run(agy, '--mode', 'plan', '--model', model, '--json-schema', HERE / 'reel_draft.schema.json', '--output-format', 'json',
                 '--print', brief, cwd=source_dir, timeout=900, check=False)
    try:
        raw = json.loads(result.stdout)
        return raw, json.loads(raw['response'])
    except (ValueError, KeyError, TypeError) as error:
        raise Stop(f'agy 응답을 읽지 못했어요({error}):\n{(result.stdout or result.stderr)[-500:]}') from None


def verify_draft(draft: dict[str, Any], work: Path, source: dict[str, Any], reel_id: str) -> tuple[list[str], list[str], dict[str, Path] | None]:
    """근거 점검 + 미리 배치. (오류, 경고, 쓸 글꼴)을 돌려준다."""
    source_dir = work / 'source'
    errors, warnings = check_draft(draft, source_dir, source['media'], source['files'])
    fonts = None
    if not errors:
        n = len(draft['sentences'])
        fonts, layout_error = dry_layout(build_storyboard(draft, reel_id, source['commit'], [(3.5 * i, 3.5 * (i + 1)) for i in range(n)]),
                                         source_dir, work / 'dry-storyboard.json')
        if layout_error:
            errors.append(f'영상 배치: {layout_error}')
    return errors, warnings, fonts


def draft_brief(source: dict[str, Any]) -> str:
    brief = (HERE / 'reel_brief.md').read_text('utf8').replace('{REPO}', source['fullName']).replace('{COMMIT}', source['commit'])
    if os.environ.get('REEL_COMMUNITY_DRAFT') == '1':
        brief += '\n' + (HERE / 'reel_community_brief.md').read_text('utf8')
    return brief


def stage_draft(work: Path, args: argparse.Namespace) -> None:
    source = load(work / 'source.json')
    brief = draft_brief(source)
    feedback = ''
    attempts = 1 if getattr(args, 'single_attempt', False) else 2
    for attempt in range(1, attempts + 1):
        say(f'  초안 쓰는 중(agy {args.model}, {attempt}차)…')
        raw, draft = ask_agy(brief + feedback, work / 'source', args.model)
        save(work / f'agy-{attempt}.json', raw)
        errors, warnings, fonts = verify_draft(draft, work, source, args.id)
        save(work / f'check-{attempt}.json', {'errors': errors, 'warnings': warnings})
        if not errors:
            save(work / 'draft.json', {'draft': draft, 'warnings': warnings, 'attempt': attempt, 'model': args.model,
                                       **({'community': True} if os.environ.get('REEL_COMMUNITY_DRAFT') == '1' else {}),
                                       'fonts': {k: str(v) for k, v in (fonts or DEFAULT_FONTS).items()}})
            say(f'  초안 통과(경고 {len(warnings)}건)')
            return
        say(f'  점검 오류 {len(errors)}건' + (' → 다시 쓰게 해요' if attempt < attempts else ''))
        feedback = '\n\n# 앞선 초안의 오류 — 모두 고쳐서 전체 JSON을 다시 낸다\n' + '\n'.join(f'- {e}' for e in errors) \
            + '\n\n앞선 초안:\n' + json.dumps(draft, ensure_ascii=False)
    raise Stop('초안이 점검을 통과하지 못했어요(더빙 전에 멈춤):\n' + '\n'.join(f'  - {e}' for e in errors))


# ── 단계: 더빙 ───────────────────────────────────────────────────────────

def fish_key() -> str:
    key = os.environ.get('FISH_API_KEY')
    env = ROOT / 'backend/.env'
    if not key and env.is_file():
        key = next((line.split('=', 1)[1].strip() for line in env.read_text('utf8').splitlines() if line.startswith('FISH_API_KEY=')), None)
    if not key:
        raise Stop('FISH_API_KEY가 없어요(환경변수 또는 backend/.env).')
    return key


def voice_reference() -> tuple[dict[str, Any], Path]:
    folder = Path(os.environ.get('REEL_VOICE_DIR') or ROOT / '.reel-voice')
    if not (folder / 'voice.json').is_file():
        raise Stop(f'목소리 참조가 없어요: {folder}/voice.json ({{"file","text","label"}})와 음성 파일을 두세요.')
    voice = load(folder / 'voice.json')
    return voice, folder / voice['file']


HEARD_OK = 0.8


def heard_score(heard: str, speak: str, caption: str) -> float:
    """받아쓴 글과 대본의 일치도(0~1). 받아쓰기는 숫자·영문을 그대로 적는 일이 많아(읽을 글은 한글 발음)
    글자 그대로 비교한 값과 한글만 남겨 비교한 값 중 높은 쪽을 쓴다."""
    def ratio(a: str, b: str) -> float:
        return difflib.SequenceMatcher(None, a, b).ratio() if a and b else 0.0
    plain = lambda value: re.sub(r'[\s.,?!·/]', '', value.lower())  # noqa: E731
    hangul = lambda value: ''.join(re.findall(r'[가-힣]', value))  # noqa: E731
    return max(ratio(plain(heard), plain(speak)), ratio(plain(heard), plain(caption)), ratio(hangul(heard), hangul(speak)))


def seconds_of(path: Path) -> float:
    return float(run('ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path).stdout)


def stage_dub(work: Path, args: argparse.Namespace) -> None:
    import msgpack
    import requests

    draft = load(work / 'draft.json')['draft']
    sentences = draft['sentences']
    voice, clip = voice_reference()
    key = fish_key()
    auth = {'Authorization': f'Bearer {key}'}
    text = ' '.join(s['speak'] for s in sentences)
    say(f'  더빙 중(한글 {len(re.findall("[가-힣]", text))}자)…')
    body = {'text': text, 'references': [{'audio': clip.read_bytes(), 'text': voice['text']}], 'format': 'wav', 'sample_rate': 44100,
            'normalize': True, 'latency': 'normal', 'prosody': {'speed': 1.0, 'normalize_loudness': True}}
    response = requests.post('https://api.fish.audio/v1/tts', data=msgpack.packb(body), timeout=180,
                             headers={**auth, 'Content-Type': 'application/msgpack', 'model': voice.get('model', 'drama-3')})
    if response.status_code != 200:
        raise Stop(f'더빙 실패({response.status_code}): {response.text.replace(key, "***")[:300]}')
    audio = work / 'audio'
    audio.mkdir(exist_ok=True)
    (audio / 'raw.wav').write_bytes(response.content)
    run('ffmpeg', '-v', 'error', '-y', '-i', audio / 'raw.wav', '-af',
        'silenceremove=start_periods=1:start_threshold=-50dB,areverse,silenceremove=start_periods=1:start_threshold=-50dB,areverse', audio / 'trim.wav')
    speech = seconds_of(audio / 'trim.wav')
    log = subprocess.run(['ffmpeg', '-hide_banner', '-i', str(audio / 'trim.wav'), '-af', 'silencedetect=noise=-38dB:d=0.08', '-f', 'null', '-'],
                         capture_output=True, text=True, encoding='utf8', errors='replace', env=child_env()).stderr
    gaps = list(zip(map(float, re.findall(r'silence_start: ([\d.]+)', log)), map(float, re.findall(r'silence_end: ([\d.]+)', log))))
    edges = [0.0, *sentence_cuts(speech, gaps, [len(re.sub(r'\s', '', s['speak'])) for s in sentences]), speech]

    heard_all = []
    for i, s in enumerate(sentences):
        piece = audio / f'piece{i + 1}.wav'
        run('ffmpeg', '-v', 'error', '-y', '-i', audio / 'trim.wav', '-af', f'atrim={edges[i]}:{edges[i + 1]}', piece)
        answer = requests.post('https://api.fish.audio/v1/asr', headers={**auth, 'model': 'transcribe-2-pro'},
                               files={'audio': (piece.name, piece.read_bytes(), 'audio/wav')}, data={'language': 'ko'}, timeout=120)
        heard = re.sub(r'<\|[^|]*\|>', '', (answer.json().get('text') if answer.status_code == 200 else '') or '').strip()
        heard_all.append({'sentence': i + 1, 'heard': heard, 'score': heard_score(heard, s['speak'], s['caption'])})
    total = total_seconds(speech)
    times = sentence_times(edges, total)
    save(work / 'dub.json', {'spoken': [s['speak'] for s in sentences], 'speech': round(speech, 2), 'total': total, 'edges': [round(e, 3) for e in edges], 'heard': heard_all,
                             'times': times})
    low = [h for h in heard_all if h['score'] < HEARD_OK]
    say(f'  음성 {speech:.1f}초 → 영상 {total:g}초' + (f', 받아쓰기 낮음 {[h["sentence"] for h in low]}' if low else ''))


# ── 단계: 렌더·합성 ──────────────────────────────────────────────────────

def stage_render(work: Path, args: argparse.Namespace) -> None:
    source = load(work / 'source.json')
    packed = load(work / 'draft.json')
    dub = load(work / 'dub.json')
    # 사람이 고친 draft.json일 수 있다: 그리기 전에 다시 점검한다.
    errors, _, _ = verify_draft(packed['draft'], work, source, args.id)
    if errors:
        raise Stop('초안이 점검을 통과하지 못해요:\n' + '\n'.join(f'  - {e}' for e in errors))
    board = build_storyboard(packed['draft'], args.id, source['commit'], [tuple(t) for t in dub['times']])
    save(work / 'storyboard.json', board)
    fonts = packed['fonts']
    say('  영상 그리는 중…')
    run(sys.executable, HERE / 'reel_render.py', work / 'storyboard.json', '--source', work / 'source', '--out', work / 'render',
        '--font-mono', fonts['mono'], '--font-mono-bold', fonts['monoBold'], '--font-sans', fonts['sans'], timeout=1800)
    total = dub['total']
    audio = work / 'audio'
    run('ffmpeg', '-v', 'error', '-y', '-i', audio / 'trim.wav', '-af',
        f'adelay={int(LEAD * 1000)}:all=1,apad,atrim=0:{total},loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '44100', '-ac', '1', audio / 'voice.wav')
    out = work / 'out'
    out.mkdir(exist_ok=True)
    shutil.copy(work / 'render/poster.webp', out / 'poster.webp')
    # 완료 표식인 video.mp4는 맨 마지막에 한 번에 놓는다.
    run('ffmpeg', '-v', 'error', '-y', '-i', work / 'render/video.mp4', '-i', audio / 'voice.wav', '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-t', str(total), '-movflags', '+faststart', out / 'video.part.mp4')
    (out / 'video.part.mp4').replace(out / 'video.mp4')


# ── 단계: 기록 조립 ──────────────────────────────────────────────────────

def gate_reasons(record: dict[str, Any]) -> list[str]:
    """approved라고 가정했을 때 피드 게이트(gate.ts)가 드는 제외 사유."""
    if not shutil.which('node'):
        raise Stop('피드 게이트를 확인하려면 node가 필요해요.')
    code = ("import { screen } from './frontend/src/reels/gate.ts';"
            "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const r=JSON.parse(s);"
            "const o=screen([{folder:r.id,record:{...r,status:'approved'},video:'v',poster:'p'}]);"
            "console.log(JSON.stringify(o.excluded.flatMap(e=>e.reasons)))});")
    result = run('node', '--input-type=module', '-e', code, cwd=ROOT, stdin=json.dumps(record), check=False)
    if result.returncode != 0 or not result.stdout.strip():
        raise Stop('피드 게이트를 실행하지 못했어요:\n' + (result.stderr or '')[-400:])
    try:
        return json.loads(result.stdout.strip().splitlines()[-1])
    except ValueError:
        raise Stop('피드 게이트의 출력을 읽지 못했어요:\n' + result.stdout[-400:]) from None


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def next_position() -> int:
    positions = []
    for path in CONTENT.glob('*/reel.json'):
        try:
            positions.append(int(load(path).get('position', 0)))
        except (ValueError, TypeError):
            continue
    return (max(positions) if positions else 0) + 10


def preview_html(record: dict[str, Any], report: dict[str, Any]) -> str:
    esc = lambda value: str(value).replace('&', '&amp;').replace('<', '&lt;')  # noqa: E731
    rows = ''.join(f'<tr><td>{s["n"]}</td><td>{esc(s["caption"]).replace(chr(10), "<br>")}</td><td>{esc(s["file"])}:{s["lines"][0]}-{s["lines"][1]}</td>'
                   f'<td>{esc(s["quote"])}</td><td>{s["score"]}</td></tr>' for s in report['sentences'])
    notes = ''.join(f'<li>{esc(w)}</li>' for w in report['warnings'] + report['doubts']) or '<li>없음</li>'
    return f'''<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>릴스 초안 — {esc(record["card"]["name"])}</title>
<style>body{{margin:0;padding:20px;background:#0d0f12;color:#e6e9ef;font:14px/1.5 system-ui,sans-serif}}main{{display:flex;gap:28px;flex-wrap:wrap}}
.player{{position:relative;width:min(340px,100%)}}video{{width:100%;border-radius:14px;display:block}}#cap{{position:absolute;left:0;right:0;bottom:24%;text-align:center;
font-weight:700;font-size:17px;white-space:pre-line;text-shadow:0 1px 6px #000}}table{{border-collapse:collapse}}td,th{{border-bottom:1px solid #232830;padding:6px 8px;
text-align:left;vertical-align:top}}section{{flex:1;min-width:320px}}h1{{font-size:18px}}h2{{font-size:14px;color:#8b93a1}}</style>
<h1>{esc(record["repo"]["owner"])}/{esc(record["repo"]["name"])} · {record["card"]["duration"]}초 · 자동 초안(검수 전)</h1>
<main><div class="player"><video src="video.mp4" poster="poster.webp" controls playsinline></video><div id="cap"></div></div>
<section><h2>문장과 근거</h2><table><tr><th>#</th><th>자막</th><th>근거</th><th>원문</th><th>받아쓰기</th></tr>{rows}</table>
<h2>정보 카드</h2><p>{esc(record["card"]["use"])}</p><h2>확인할 점</h2><ul>{notes}</ul>
<p>게이트: {esc(report["gate"])}</p></section></main>
<script>const cues={json.dumps(record["cues"], ensure_ascii=False).replace("<", "\\u003c")};const v=document.querySelector('video'),c=document.getElementById('cap');
v.ontimeupdate=()=>{{const q=cues.find(x=>v.currentTime>=x[0]&&v.currentTime<x[1]);c.textContent=q?q[2]:''}};</script></html>
'''


def community_evidence(packed: dict[str, Any], source: dict[str, Any], record: dict[str, Any]) -> dict[str, Any]:
    if os.environ.get('REEL_COMMUNITY_DRAFT') != '1' or packed.get('community') is not True:
        return {}
    language = source['meta'].get('language')
    if language:
        record['repo']['language'] = language
    return {'scenes': [{'sentences': scene['sentences'],
                        'visual': any(layer['type'] == 'clip' for layer in scene['layers'])}
                       for scene in packed['draft']['scenes']]}


def speech_evidence(measurement: dict[str, Any], community: bool) -> dict[str, Any]:
    if community:
        return {'score': measurement['score'], 'heard': measurement['heard']}
    return {'score': round(measurement['score'], 2)}


def stage_assemble(work: Path, args: argparse.Namespace) -> None:
    source = load(work / 'source.json')
    packed = load(work / 'draft.json')
    dub = load(work / 'dub.json')
    draft = packed['draft']
    # draft.json은 사람이 고칠 수 있다: 다시 점검하고, 이미 만든 음성·영상과 어긋나면 해당 단계부터 다시 하게 한다.
    errors, checked, _ = verify_draft(draft, work, source, args.id)
    if errors:
        raise Stop('초안이 점검을 통과하지 못해요:\n' + '\n'.join(f'  - {e}' for e in errors))
    if [s['speak'] for s in draft['sentences']] != dub['spoken']:
        raise Stop('읽을 글이 더빙한 뒤에 바뀌었어요. --from dub으로 다시 만드세요.')
    times = [tuple(t) for t in dub['times']]
    if json.loads(json.dumps(build_storyboard(draft, args.id, source['commit'], times))) != load(work / 'storyboard.json'):
        raise Stop('장면이 영상을 그린 뒤에 바뀌었어요. --from render로 다시 만드세요.')
    dub = {**dub, 'cues': [[round(a, 2), round(b, 2), s['caption']] for (a, b), s in zip(times, draft['sentences'])]}
    voice, _ = voice_reference()
    record = build_record(draft, source, load(work / 'security.json'), dub, voice, args.id, next_position(), packed['model'],
                          dt.date.today().isoformat())
    out = work / 'out'
    probe = run('ffprobe', '-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', out / 'video.mp4').stdout
    streams = json.loads(probe)['streams']
    seconds = seconds_of(out / 'video.mp4')
    if ([s.get('codec_name') for s in streams] != ['h264', 'aac'] or (streams[0].get('width'), streams[0].get('height')) != (1080, 2160)
            or abs(seconds - dub['total']) > 0.05):
        raise Stop(f'영상이 규격(1080×2160 h264 + aac, {dub["total"]:g}초)과 달라요: {streams}, {seconds}초. --from render로 다시 만드세요.')
    evidence = community_evidence(packed, source, record)
    reasons = gate_reasons(record)
    warnings = checked + [f'문장 {h["sentence"]} 받아쓰기 일치도 {h["score"]:.2f} — "{h["heard"]}"' for h in dub['heard'] if h['score'] < HEARD_OK]
    save(out / 'reel.json', record)
    report = {
        'id': args.id, 'repo': source['fullName'], 'commit': source['commit'], 'model': packed['model'], 'attempt': packed['attempt'],
        'video': {'seconds': seconds_of(out / 'video.mp4'), 'streams': streams},
        'gate': '통과(approved 가정)' if not reasons else '제외 사유: ' + '; '.join(reasons),
        'warnings': warnings, 'doubts': draft.get('doubts') or [],
        **evidence,
        'sentences': [{'n': i + 1, 'caption': s['caption'], 'speak': s['speak'], 'file': s['file'], 'lines': s['lines'], 'quote': s['quote'],
                       **speech_evidence(dub['heard'][i], bool(evidence))} for i, s in enumerate(draft['sentences'])],
        # install은 여기 적힌 것과 같은 파일만 피드에 넣는다.
        'files': {name: sha256(out / name) for name in INSTALLED},
    }
    (out / 'preview.html').write_text(preview_html(record, report), encoding='utf8')
    if reasons:
        save(out / 'rejected.json', report)
        raise Stop('조립한 기록이 피드 게이트를 통과하지 못해요: ' + '; '.join(reasons))
    save(out / 'report.json', report)
    say(f'  완료: {out}\n  게이트 {report["gate"]}, 확인할 점 {len(warnings) + len(report["doubts"])}건 — preview.html을 열어 보세요.')


RUNNERS = {'fetch': stage_fetch, 'security': stage_security, 'draft': stage_draft, 'dub': stage_dub, 'render': stage_render, 'assemble': stage_assemble}
DONE = {'fetch': 'source.json', 'security': 'security.json', 'draft': 'draft.json', 'dub': 'dub.json', 'render': 'out/video.mp4', 'assemble': 'out/report.json'}
INSTALLED = ('reel.json', 'video.mp4', 'poster.webp')


def work_folder(args: argparse.Namespace) -> Path:
    """편 id는 폴더 이름 하나로만 쓴다(작업 폴더·콘텐츠 폴더 밖을 가리키지 못하게)."""
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}', args.id or ''):
        raise Stop(f'편 id는 영문 소문자·숫자·하이픈이어야 해요 — "{args.id}" (--id로 지정)')
    return Path(args.work or ROOT / '.reel-work') / args.id


def command_draft(args: argparse.Namespace) -> None:
    if not re.fullmatch(r'[\w.-]+/[\w.-]+', args.repo):
        raise Stop('저장소는 owner/name 형식이어야 해요.')
    args.id = args.id or re.sub(r'[^a-z0-9-]+', '-', args.repo.split('/')[1].lower()).strip('-')
    work = work_folder(args)
    work.mkdir(parents=True, exist_ok=True)
    first = STAGES.index(args.from_stage) if args.from_stage else next((i for i, s in enumerate(STAGES) if not (work / DONE[s]).exists()), None)
    if first != 0 and (work / 'source.json').is_file():
        source = load(work / 'source.json')
        if source['fullName'].lower() != args.repo.lower() or (args.commit and args.commit != source['commit']):
            raise Stop(f'이 작업 폴더는 {source["fullName"]}@{source["commit"][:8]}의 것이에요. 다른 --id를 쓰거나 --from fetch로 새로 받으세요.')
    if first != 0 and (args.license or args.license_basis):
        raise Stop('--license·--license-basis·--commit은 저장소를 받을 때만 쓰여요. --from fetch와 함께 주세요.')
    if first is None:
        say(f'이미 다 만든 초안이에요: {work / "out"} (다시 만들려면 --from <단계>)')
        return
    for stage in STAGES[:first]:
        if not (work / DONE[stage]).exists():
            raise Stop(f'--from {args.from_stage}: 앞 단계 {stage}의 결과가 없어요.')
    # 한 단계를 다시 돌리면 그 뒤 단계의 결과는 낡은 것이다: 먼저 지워서 중간에 실패해도 낡은 결과가 완성본처럼 남지 않게 한다.
    for stage in STAGES[first:]:
        (work / DONE[stage]).unlink(missing_ok=True)
    (work / 'out/reel.json').unlink(missing_ok=True)
    for i in range(first, len(STAGES)):
        say(f'[{i + 1}/{len(STAGES)}] {STAGES[i]}')
        RUNNERS[STAGES[i]](work, args)


def command_install(args: argparse.Namespace) -> None:
    out = work_folder(args) / 'out'
    content = Path(args.content or CONTENT)
    if not (out / 'report.json').is_file():
        raise Stop(f'초안이 없어요: {out}')
    report = load(out / 'report.json')
    if not report['gate'].startswith('통과'):
        raise Stop(f'게이트를 통과하지 못한 초안이에요: {report["gate"]}')
    target = content / args.id
    if target.exists() and not args.replace:
        raise Stop(f'이미 있는 편이에요: {target} (바꾸려면 --replace)')
    # 옆 폴더에 복사해 그 복사본을 점검하고 한 번에 바꾼다 — 점검한 것과 다른 파일이나 반쪽이 피드에 들어가지 않게.
    staging, old = content.parent / f'.{args.id}.installing', content.parent / f'.{args.id}.old'
    for folder in (staging, old):
        if folder.exists():
            _rmtree(folder)
    content.mkdir(parents=True, exist_ok=True)
    staging.mkdir()
    try:
        changed = []
        for name in INSTALLED:
            if (out / name).is_file():
                shutil.copy(out / name, staging / name)
            if not (staging / name).is_file() or sha256(staging / name) != (report.get('files') or {}).get(name):
                changed.append(name)
        if changed:
            raise Stop(f'초안을 만든 뒤 파일이 바뀌었어요: {", ".join(changed)}. 문구는 draft.json에서 고치고 draft … --from assemble로 다시 조립하세요.')
        record = load(staging / 'reel.json')
        if target.exists():
            record['position'] = load(target / 'reel.json').get('position', record['position'])
        record['status'] = 'approved'
        record['review']['reasons'] = []
        record['review']['candidate']['decision'] = 'approved-by-install'
        save(staging / 'reel.json', record)
        if target.exists():
            target.rename(old)
        try:
            staging.rename(target)
        except OSError as error:
            if old.exists():
                old.rename(target)
            raise Stop(f'피드 폴더를 바꾸지 못했어요(원래 편은 그대로): {error}') from None
    finally:
        for folder in (staging, old):
            if folder.exists():
                _rmtree(folder)
    say(f'피드에 넣었어요: {target}')
    font = args.font_source or os.environ.get('REEL_FONT_SOURCE')
    if font and content == CONTENT:
        run(sys.executable, HERE / 'subset-reels-font.py', font)
        say('화면 글꼴을 다시 만들었어요.')
    else:
        say('다음: python frontend/scripts/subset-reels-font.py <Pretendard 글꼴>  →  cd frontend && node --test src/reels/gate.test.ts')


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='릴스 한 편 초안 만들기')
    sub = parser.add_subparsers(dest='command', required=True)
    draft = sub.add_parser('draft', help='저장소 이름으로 초안 영상과 reel.json을 만든다')
    draft.add_argument('repo', help='owner/name')
    draft.add_argument('--commit', help='고정할 40자리 커밋(기본: 기본 브랜치의 최신)')
    draft.add_argument('--id', help='편 id(기본: 저장소 이름 소문자)')
    draft.add_argument('--from', dest='from_stage', choices=STAGES, help='이 단계부터 다시 실행')
    draft.add_argument('--model', default=os.environ.get('REEL_DRAFT_MODEL', 'gemini-4-neon-high'), help='초안 모델(agy)')
    draft.add_argument('--single-attempt', action='store_true', help='대본 점검 실패 시 모델을 다시 호출하지 않음(예약 제작용)')
    draft.add_argument('--license', help='직접 확인한 SPDX 식(GitHub가 판별 못 할 때)')
    draft.add_argument('--license-basis', help='--license의 근거')
    draft.add_argument('--work', help='작업 폴더(기본 .reel-work)')
    install = sub.add_parser('install', help='검수한 초안을 피드 콘텐츠 폴더에 넣는다')
    install.add_argument('id')
    install.add_argument('--replace', action='store_true', help='이미 있는 편을 바꾼다(순서는 유지)')
    install.add_argument('--font-source', help='화면 글꼴 원본(Pretendard). 주면 서브셋을 다시 만든다')
    install.add_argument('--work', help='작업 폴더(기본 .reel-work)')
    install.add_argument('--content', help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    try:
        (command_draft if args.command == 'draft' else command_install)(args)
    except Stop as stop:
        say(f'멈춤: {stop}')
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
