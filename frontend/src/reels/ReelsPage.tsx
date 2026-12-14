import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { confirmGuest, preferences, type Profile } from './preferences';
import { feed } from './content';
import { rankedFirst } from './catalog-core';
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

function Scene({ reel, index, total, start, exitLabel, profile, update }: {
  reel: Reel; index: number; total: number; start: number; exitLabel: string;
  profile: Profile; update: (ok:boolean,message:string)=>void;
}) {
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
            <div className="personal">
              <button data-action="save" aria-pressed={profile.saved(repo.id)} disabled={!profile.available()}
                onClick={() => update(profile.save(reel),profile.saved(repo.id)?'이 편을 저장했어요.':'저장을 해제했어요.')}>
                {profile.saved(repo.id)?'저장됨':'이 편 저장'}</button>
              <a href="/projects">프로젝트 소개 보기 →</a>
            </div>
            <details className="interests">
              <summary>추천 설정</summary>
              <p>이 기기에서 본 시간과 저장한 편, 관심 언어를 다음 방문부터 반영해요.</p>
              <div className="personal">
                {[...new Set([repo.language,'Python','TypeScript','JavaScript','Rust','Go','Swift'])].map(lang => typeof lang === 'string' && lang && lang.length <= 80 &&
                  <button key={lang} data-action="language" disabled={!profile.available()} aria-pressed={profile.interested(lang)}
                    onClick={()=>update(profile.language(lang),'관심 언어를 변경했어요.')}>{lang}</button>)}
              </div>
              <button className="reset" data-action="reset" disabled={!profile.available()}
                onClick={()=>update(profile.reset(),'이 기기의 저장과 추천 기록을 지웠어요.')}>저장·추천 기록 초기화</button>
            </details>
            {!profile.available() && <p className="annotation">이 기기에 저장할 수 없어 기본 순서로 보여 드려요.</p>}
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
  const {status,me} = useAuth();
  const [guest,setGuest] = useState<boolean>();
  useEffect(()=>{
    if (status !== 'anon') { setGuest(undefined); return; }
    const ac = new AbortController();
    void confirmGuest(AbortSignal.any([ac.signal,AbortSignal.timeout(3000)])).then(isGuest=>{
      if (!ac.signal.aborted) setGuest(isGuest);
    });
    return ()=>ac.abort();
  },[status]);
  const account = status === 'anon' && guest ? 'guest' : me?.user.id;
  const profile = useMemo(()=>preferences(account),[account]);
  const ranked = useRankedFeed();
  const reels = useMemo(() => profile.order(rankedFirst(feed.shown, ranked.reels)), [ranked.reels,profile]);
  const location = useLocation();
  const path = location.pathname;
  const bundledLink = feed.shown.some(r => path === `/reels/${r.id}` || path === `/reels/${r.id}/`);
  const [resolved, setResolved] = useState('');
  useEffect(() => {
    if (bundledLink) return;
    let active = true;
    void refreshRankedFeed().then(() => { if (active) setResolved(path); });
    return () => { active = false; };
  }, [path, bundledLink]);
  // 목록을 받기 전 기존 첫 편의 URL을 고정하면 급상승 편이 도착해도 그 편에 머문다.
  if (status === 'loading' || (status === 'anon' && guest === undefined) || (!bundledLink && resolved !== path)) {
    return <div className="reels-root" lang="ko"><p className="empty" role="status">릴스를 불러오는 중…</p></div>;
  }
  return <ReelDeck key={String(account)} reels={reels} profile={profile} />;
}

function ReelDeck({ reels, profile }: { reels: Reel[]; profile:Profile }) {
  const [feedback,setFeedback] = useState({text:''});
  const update = (ok:boolean,message:string) => setFeedback({text:ok ? message : '이 기기에 저장하지 못했어요.'});
  useEffect(()=>{
    if (!feedback.text) return;
    const timer = window.setTimeout(()=>setFeedback({text:''}),2400);
    return ()=>window.clearTimeout(timer);
  },[feedback]);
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
      ? attachReelController(root.current, reels.map((r) => r.cues), { start, onShow, onExit: () => exit.current(),
          onWatch:(i,seconds)=>profile.watch(reels[i],seconds), flush:()=>{ if (!profile.flush()) update(false,''); } })
      : undefined;
    return () => {
      detach?.();
      document.title = prevTitle;
    };
  }, [reels, start, profile]);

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
          {reels.map((reel, i) => <Scene key={reel.id} reel={reel} index={i} total={reels.length} start={start} exitLabel={exitLabel} profile={profile} update={update} />)}
          <div className="personal-feedback" role="status">{feedback.text}</div>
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
