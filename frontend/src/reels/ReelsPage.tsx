import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { feed } from './content';
import { refreshRankedFeed, useRankedFeed } from './ranked-feed';
import { attachReelController } from './controller';
import type { ArtifactRow, LongBlock, Reel } from './gate';
import { Icon, IconDefs } from './icons';
import './reels.css';

// `코드`와 **굵게**, 줄바꿈만 해석한다. HTML 문자열을 그대로 넣지 않는다.
function rich(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*|\n)/).filter(Boolean).map((part, i) => {
    if (part === '\n') return <br key={i} />;
    if (part.startsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>;
    if (part.startsWith('**')) return <b key={i}>{part.slice(2, -2)}</b>;
    return part;
  });
}

const pad = (n: number) => String(n).padStart(2, '0');

function Steps() {
  return (
    <div className="step-group">
      <button className="step previous" data-action="previous" aria-label="이전 릴스"><Icon id="up" /></button>
      <button className="step" data-action="next">다음 릴스<Icon id="down" /></button>
    </div>
  );
}

// 릴스에서 앱으로 돌아가는 길. 로그인 상태면 대시보드, 아니면 첫 화면이 열린다.
function Brand() {
  return <a className="brand" href="/" aria-label="Trendar 홈으로"><img src="/brand/trendar-logo.svg" alt="" width={112} height={26} /></a>;
}

function Row({ row }: { row: ArtifactRow }) {
  return (
    <div className={`code-row${row.mark ? ` ${row.mark}` : ''}`}>
      {row.mark && <i>{row.mark === 'minus' ? '−' : '+'}</i>}
      {row.label && <span className="phase-label">{row.label}</span>}
      {row.swatch && <i aria-hidden="true" className="swatch" style={{ background: row.swatch }} />}
      <code>{row.code}</code>
      {row.text && ` ${row.text}`}
    </div>
  );
}

function Scene({ reel, index, total, start, exitLabel }: { reel: Reel; index: number; total: number; start: number; exitLabel: string }) {
  const { card, repo } = reel;
  const theme = {
    '--signal': reel.theme.signal,
    '--signal-ink': reel.theme.signalInk,
    '--player-bg': reel.theme.playerBg,
    ...(reel.theme.artifactBg ? { '--artifact-bg': reel.theme.artifactBg } : {}),
    // 이름 폭(한글 등 넓은 글자는 2칸): 긴 이름의 영상 제목 글자 크기를 줄이는 데 쓴다.
    '--name-chars': [...card.name].reduce((n, ch) => n + (ch > '\u2e7f' ? 2 : 1), 0),
  } as CSSProperties;
  const first = index === start;
  return (
    <>
      <section className="plane watch" style={theme} data-reel={reel.id} data-face="watch" data-index={index} aria-label={`${card.name} 릴스`} tabIndex={-1} hidden={!first}>
        <video
          src={first ? reel.video : undefined}
          data-src={first ? undefined : reel.video}
          poster={reel.poster}
          preload={first ? 'auto' : 'none'}
          muted
          playsInline
          loop
          disablePictureInPicture
          aria-label={`${card.name} · ${card.note}`}
        />
        <div className="shade" aria-hidden="true" />
        <header className="watch-head">
          <div className="head-start">
            <button type="button" className="icon exit" data-action="exit" aria-label={exitLabel}><Icon id="back" /></button>
            <Brand />
          </div>
          <div className="player-actions">
            <span className="edition" aria-label={`전체 ${total}편 중 ${index + 1}번째`}>{pad(index + 1)}<i> / </i>{pad(total)}</span>
            {reel.voice && <button className="icon sound" data-action="sound" aria-pressed="false" aria-label="AI 해설 음성"><Icon id="sound-off" /></button>}
            <button className="icon playback" data-action="play" aria-label="영상 일시정지"><Icon id="pause" /></button>
          </div>
        </header>
        <div className="watch-main">
          <div className="pause-badge" aria-hidden="true"><Icon id="play" /></div>
          <div className="caption">{reel.cues[0][2]}</div>
          <div className="watch-id">
            <span className="watch-category"><b className="pip" />{card.category}</span>
            <h1>{card.name}</h1>
            <p className="repo">{repo.owner}<span>/</span>{repo.name}{reel.voice && <button type="button" className="voice-tag" data-action="sound" aria-pressed="false"><Icon id="sound-off" />AI 음성</button>}</p>
          </div>
        </div>
        <footer className="watch-foot">
          <div className="transport" aria-hidden="true">
            <div className="time-line"><i /></div>
            <span className="time">0:00 / 0:{pad(card.duration)}</span>
          </div>
          <div className="nav-row">
            <button data-action="info" className="info-trigger"><Icon id="horizontal" />레포 정보</button>
            <Steps />
          </div>
        </footer>
      </section>
      <section className="plane info" style={theme} data-reel={reel.id} data-face="info" data-index={index} aria-label={`${card.name} 레포 정보`} tabIndex={-1} hidden>
        <header className="info-head">
          <button className="back" data-action="watch" aria-label={`${card.name} 영상으로 돌아가기`}><Icon id="back" />영상으로</button>
          <span>레포 정보</span>
        </header>
        <div className="info-scroll">
          <article className="brief">
            <p className="eyebrow"><i />{card.category}</p>
            <h2>{card.name}</h2>
            <p className="owner">{repo.owner} / {repo.name}</p>
            <p className="summary">{card.use}</p>
            <div className="divider" />
            <p className="subheading">{card.proofTitle}</p>
            <div className="artifact">
              <div className="artifact-name"><Icon id="file" />{card.origin}</div>
              <div className="excerpt">{card.artifact.map((row, i) => <Row key={i} row={row} />)}</div>
            </div>
            <p className="annotation">{rich(card.caption)}</p>
            <a className="proof-link" href={card.proofUrl} target="_blank" rel="noopener noreferrer">{card.proofLabel}<span className="sr-only"> (새 탭에서 열림)</span><Icon id="ext" /></a>
            <button className="more" data-action="more"><span>더 읽기<small>{card.summary}</small></span><Icon id="right" /></button>
          </article>
        </div>
        <footer className="info-foot">
          <a href={`https://github.com/${repo.owner}/${repo.name}`} className="github" target="_blank" rel="noopener noreferrer"><Icon id="code" />GitHub 원본<span className="sr-only"> (새 탭에서 열림)</span><Icon id="ext" /></a>
          <Steps />
        </footer>
      </section>
    </>
  );
}

function Block({ block }: { block: LongBlock }) {
  switch (block.kind) {
    case 'h3': return <h3>{rich(block.text)}</h3>;
    case 'quote': return <blockquote>{rich(block.text)}</blockquote>;
    case 'link': return <a className="text-link" href={block.href} target="_blank" rel="noopener noreferrer">{rich(block.text)}<span className="sr-only"> (새 탭에서 열림)</span></a>;
    default: return <p>{rich(block.text)}</p>;
  }
}

// /reels/<id>에서 그 편의 번호. 없는 id·깨진 주소·/reels는 첫 편.
function startIndex(reels: Reel[], pathname: string) {
  const match = /^\/reels\/([^/]+)\/?$/.exec(pathname);
  if (!match) return 0;
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return 0;
  }
  const i = reels.findIndex((r) => r.id === id);
  return i < 0 ? 0 : i;
}

export default function ReelsPage() {
  const ranked = useRankedFeed();
  const reels = useMemo(() => {
    if (!ranked.reels.length) return feed.shown;
    const ids = new Set(feed.shown.map(r => r.repo.id));
    const names = new Set(feed.shown.map(r => `${r.repo.owner}/${r.repo.name}`.toLowerCase()));
    return [...feed.shown, ...ranked.reels.filter(r => !ids.has(r.repo.id) && !names.has(`${r.repo.owner}/${r.repo.name}`.toLowerCase()))];
  }, [ranked.reels]);
  const location = useLocation();
  const target = /^\/reels\/(ranked-\d+)\/?$/.exec(location.pathname)?.[1];
  const [resolved, setResolved] = useState('');
  useEffect(() => {
    if (!target) return;
    let active = true;
    void refreshRankedFeed().then(() => { if (active) setResolved(target); });
    return () => { active = false; };
  }, [target]);
  if (target && (!ranked.ready || (target !== resolved && !reels.some(r => r.id === target)))) {
    return <div className="reels-root" lang="ko"><p className="empty" role="status">릴스를 불러오는 중…</p></div>;
  }
  return <ReelDeck reels={reels} />;
}

function ReelDeck({ reels }: { reels: Reel[] }) {
  const root = useRef<HTMLDivElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const start = useMemo(() => startIndex(reels, window.location.pathname), [reels]);
  // 앱 안의 링크로 들어왔으면 그 화면으로(브라우저 뒤로와 같음), 주소로 바로 열었거나 홈 화면 앱이면 대시보드로.
  const [cameFromApp] = useState(() => typeof (location.state as { from?: unknown } | null)?.from === 'string');
  const exitLabel = cameFromApp ? '이전 화면으로 돌아가기' : 'Trendar 대시보드로 가기';
  const exit = useRef(() => {});
  exit.current = () => (cameFromApp ? navigate(-1) : navigate('/'));

  useEffect(() => {
    const prevTitle = document.title;
    document.title = 'Trendar · 오픈소스 릴스';
    // 주소를 지금 편으로 맞춘다. 기록을 쌓지 않고, 라우터가 history.state에 둔 값(들어온 화면)은 그대로 둔다.
    const onShow = (i: number) => {
      const url = `/reels/${encodeURIComponent(reels[i].id)}`;
      if (window.location.pathname !== url) window.history.replaceState(window.history.state, '', url + window.location.search);
    };
    const detach = reels.length && root.current
      ? attachReelController(root.current, reels.map((r) => r.cues), { start, onShow, onExit: () => exit.current() })
      : undefined;
    return () => {
      detach?.();
      document.title = prevTitle;
    };
  }, [reels, start]);

  if (reels.length === 0) {
    return (
      <div className="reels-root" lang="ko">
        <div className="empty" role="status">
          <h1>아직 볼 릴스가 없어요</h1>
          <p>검수를 마친 편이 생기면 여기에 나와요.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="reels-root" lang="ko" ref={root}>
      <IconDefs />
      <div className="studio">
        <aside className="companion" aria-label="데스크톱 릴스 탐색">
          <a className="desktop-brand" href="/" aria-label="Trendar 홈으로"><img src="/brand/trendar-logo.svg" alt="" width={120} height={28} /></a>
          <div className="rail-content">
            <p className="rail-kicker">이번 편집판</p>
            <h2>오픈소스 릴스</h2>
            <div className="rail-list">
              {reels.map((reel, i) => (
                <button key={reel.id} data-action="jump" data-to={i} aria-current={i === start ? 'true' : undefined}>
                  <span>{pad(i + 1)}</span>{reel.card.name}
                </button>
              ))}
            </div>
          </div>
          <div className="rail-keys">
            <p><kbd>←</kbd> <kbd>→</kbd> 영상과 정보</p>
            <p><kbd>↑</kbd> <kbd>↓</kbd> 이전·다음 릴스</p>
            <p><kbd>Space</kbd> 재생·정지</p>
            <p><kbd>M</kbd> 소리</p>
            <p><kbd>Esc</kbd> 영상으로</p>
          </div>
        </aside>
        <main className="device" id="deck" aria-label="오픈소스 릴스" data-project={reels[start].id} data-face="watch">
          {reels.map((reel, i) => <Scene key={reel.id} reel={reel} index={i} total={reels.length} start={start} exitLabel={exitLabel} />)}
          <div id="notice" role="status" aria-live="polite" />
        </main>
      </div>
      <dialog id="reader" aria-labelledby="reader-heading-0">
        <div className="reader-shell">
          <header>
            <p>더 읽기</p>
            <button data-action="close-more" className="icon reader-close" aria-label="더 읽기 닫기"><Icon id="close" /></button>
          </header>
          <article id="reader-body" tabIndex={0} aria-label="추가 설명">
            {reels.map((reel, i) => (
              <div key={reel.id} data-long={i} hidden>
                <p className="subject">{reel.card.name}</p>
                <h2 id={`reader-heading-${i}`}>{reel.longRead.title}</h2>
                {reel.longRead.blocks.map((block, j) => <Block key={j} block={block} />)}
                {reel.voice && <p className="voice-credit">{reel.voice.credit}</p>}
              </div>
            ))}
          </article>
        </div>
      </dialog>
    </div>
  );
}
