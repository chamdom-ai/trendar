// 필드 테스트본과 같은 아이콘 경로. id는 앱의 다른 SVG와 겹치지 않게 reel- 접두사를 붙인다.
const PATHS: Record<string, string> = {
  sig: '<path fill="currentColor" stroke="none" d="M1 17.5 12 3h5.5l-11 14.5zm10 0L22 3h5.5l-11 14.5z"/>',
  pause: '<path d="M8 5v14m8-14v14" stroke-width="3.5"/>',
  play: '<path d="m7 4 13 8-13 8z" fill="currentColor" stroke="none"/>',
  horizontal: '<path d="M3 12h18m-4-4 4 4-4 4M7 8l-4 4 4 4"/>',
  down: '<path d="M12 4v15m-6-6 6 6 6-6"/>',
  up: '<path d="M12 20V5m-6 6 6-6 6 6"/>',
  back: '<path d="m10 5-7 7 7 7M4 12h17"/>',
  ext: '<path d="M5 19 19 5M8 5h11v11"/>',
  right: '<path d="m9 5 7 7-7 7"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  code: '<path d="m7 7-5 5 5 5m10-10 5 5-5 5m-4-13-3 18"/>',
  file: '<path d="M5 3h9l5 5v13H5zM14 3v6h5M8 14h8m-8 3h5"/>',
  'sound-on': '<path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" stroke="none"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>',
  'sound-off': '<path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" stroke="none"/><path d="m16 9.5 5 5m0-5-5 5"/>',
};

const SPRITE = Object.entries(PATHS)
  .map(([id, path]) => `<symbol id="reel-${id}" viewBox="0 0 ${id === 'sig' ? 28 : 24} 24">${path}</symbol>`)
  .join('');

export function IconDefs() {
  return <svg aria-hidden="true" className="defs" dangerouslySetInnerHTML={{ __html: `<defs>${SPRITE}</defs>` }} />;
}

export function Icon({ id, className }: { id: keyof typeof PATHS; className?: string }) {
  return (
    <svg className={className} aria-hidden="true">
      <use href={`#reel-${id}`} />
    </svg>
  );
}
