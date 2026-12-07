"""릴스 화면 글꼴(Pretendard Variable, OFL)을 화면 문구와 검수 통과 편의 글자만 남겨 다시 만든다.

새 편(content/<id>/reel.json)을 더한 뒤 한 번 실행한다. gate.test.ts가 sans-chars.txt로 빠진 글자를 잡는다.
  python frontend/scripts/subset-reels-font.py <PretendardVariable.woff2 또는 .ttf>
필요: fontTools, brotli (pip install fonttools brotli)
"""
import json
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

REELS = Path(__file__).resolve().parents[1] / 'src/reels'
FAMILY = 'Trendar Reel Sans'  # Pretendard는 예약 글꼴 이름이라 수정본에 쓸 수 없다(OFL 1.1).


def strings(node):
    if isinstance(node, str):
        yield node
    elif isinstance(node, dict):
        for value in node.values():
            yield from strings(value)
    elif isinstance(node, list):
        for value in node:
            yield from strings(value)


def wanted_chars() -> set[str]:
    chars = {chr(c) for c in range(0x20, 0x7F)}
    for source in ('ReelsPage.tsx', 'controller.ts'):
        chars |= {c for c in (REELS / source).read_text('utf8') if ord(c) > 0x7E}
    for path in sorted((REELS / 'content').glob('*/reel.json')):
        try:
            record = json.loads(path.read_text('utf8'))
        except ValueError as error:  # JSONDecodeError·UnicodeDecodeError
            # 게이트도 문법 오류 편은 피드에서 뺀다. 고친 뒤 다시 실행한다.
            print(f'건너뜀 {path.parent.name}: {error}', file=sys.stderr)
            continue
        if isinstance(record, dict) and record.get('status') == 'approved':
            chars |= set(''.join(strings([record.get(k) for k in ('card', 'cues', 'longRead', 'voice')])))
    return {c for c in chars if not c.isspace() or c == ' '}


def main(source: str) -> None:
    font = TTFont(source)
    cmap = font.getBestCmap()
    chars = wanted_chars()
    missing = sorted(c for c in chars if ord(c) not in cmap)
    if missing:
        sys.exit(f'원본 글꼴에 없는 글자: {"".join(missing)}')
    options = subset.Options()
    options.flavor = 'woff2'
    options.layout_features = ['*']
    options.name_IDs = ['*']
    sub = subset.Subsetter(options)
    sub.populate(unicodes=[ord(c) for c in chars])
    sub.subset(font)
    # 예약 글꼴 이름을 지우고, 배포 사본에 라이선스 전문을 넣는다(OFL 1.1 조건 2·3).
    for record in font['name'].names:
        if record.nameID in (0, 13, 14):
            continue
        name = record.toUnicode()
        for old, new in (('PretendardVariable', FAMILY.replace(' ', '')), ('Pretendard Variable', FAMILY), ('Pretendard', FAMILY)):
            name = name.replace(old, new)
        record.string = name
    font['name'].setName((REELS / 'assets/font-OFL.txt').read_text('utf8').strip(), 13, 3, 1, 0x409)
    font['name'].setName('https://openfontlicense.org', 14, 3, 1, 0x409)
    font.flavor = 'woff2'
    font.save(REELS / 'assets/sans.woff2')
    covered = ''.join(sorted(chr(c) for c in font.getBestCmap()))
    (REELS / 'assets/sans-chars.txt').write_text(covered + '\n', encoding='utf8')
    print(f'{len(covered)}자 · {(REELS / "assets/sans.woff2").stat().st_size:,} bytes')


if __name__ == '__main__':
    main(sys.argv[1])
