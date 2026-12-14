import type { Cue } from './gate';
import { watchClock } from './preferences';

// design/reel-field-test/source/feed.js의 제스처·재생 로직을 그대로 옮긴 것. 포인터·휠·탭 보정은 실기기에서 검증된 동작이라
// React 상태로 다시 짜지 않고 렌더된 DOM에 붙인다. 반환값을 호출하면 모든 리스너를 뗀다.
// start: 처음 보여줄 편 번호. onShow: 보이는 편이 바뀔 때마다(처음 포함) 그 번호로 부른다. onExit: 돌아가기 버튼.
export function attachReelController(root: HTMLElement, cues: Cue[][], { start = 0, onShow, onExit, onWatch, flush }: {
  start?: number; onShow?: (index: number) => void; onExit?: () => void;
  onWatch?: (index:number, seconds:number) => void; flush?: () => void;
} = {}): () => void {
  const off = new AbortController();
  const on = { signal: off.signal };
  const deck = root.querySelector<HTMLElement>('#deck')!;
  const reader = root.querySelector<HTMLDialogElement>('#reader')!;
  const readerBody = root.querySelector<HTMLElement>('#reader-body')!;
  const notice = root.querySelector<HTMLElement>('#notice')!;
  const scenes = [...deck.querySelectorAll<HTMLElement>('.plane')];
  const videos = [...deck.querySelectorAll<HTMLVideoElement>('video')];
  const wanted = videos.map(() => true);
  const scene = (index: number, face: string) => scenes.find((p) => +p.dataset.index! === index && p.dataset.face === face);
  let active = scene(start, 'watch') ?? scene(0, 'watch')!;
  let shown = -1;
  type Drag = { id: number; x: number; y: number; t: number; axis: 'x' | 'y' | null; sgn: number; delta: number; traveled: boolean; control: Element | null; inScroll: boolean };
  type Pair = { from: HTMLElement; to: HTMLElement; axis: 'x' | 'y'; sgn: number; span: number; wrap?: boolean };
  let drag: Drag | null = null;
  let pair: Pair | null = null;
  let wrapArm: { index: number; sgn: number; until: number } | null = null;
  let animTimer = 0;
  let noticeTimer = 0;
  let blockClick = false;
  let wheelSum = 0;
  let wheelAxis: 'x' | 'y' | null = null;
  let wheelConsumed = false;
  let lastWheel = -Infinity;
  let handledTap: { control: Element; at: number } | null = null;
  const reduce = matchMedia('(prefers-reduced-motion:reduce)');
  const idx = (p: HTMLElement) => +p.dataset.index!;
  const isWatch = (p: HTMLElement) => p.dataset.face === 'watch';
  const movie = (p: HTMLElement) => videos[idx(p)];
  const focusedVideo = (v: HTMLVideoElement) => isWatch(active) && movie(active) === v && !document.hidden && !reader.open;
  // 소리는 기본으로 끈다. 사용자가 한 번 켜면 다른 편으로 넘어가도 유지한다.
  let sound = false;

  function announce(text: string, ms = 1900) {
    notice.textContent = text;
    clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => { notice.textContent = ''; }, ms);
  }
  function updateScrollable(plane: HTMLElement) {
    const scroller = plane.querySelector<HTMLElement>('.info-scroll');
    if (!scroller) return;
    scroller.classList.toggle('scrollable', scroller.scrollHeight > scroller.clientHeight);
  }
  function showControls(v: HTMLVideoElement) {
    const watch = v.closest<HTMLElement>('.watch')!;
    const button = watch.querySelector('.playback')!;
    button.querySelector('use')!.setAttribute('href', v.paused ? '#reel-play' : '#reel-pause');
    button.setAttribute('aria-label', v.paused ? '영상 재생' : '영상 일시정지');
    // 편을 넘기는 순간의 잠깐 멈춤에는 표시하지 않고, 사용자가 멈췄을 때만 보여준다.
    watch.toggleAttribute('data-paused', v.paused && !wanted[idx(watch)]);
  }
  function sync(v: HTMLVideoElement) {
    const p = v.closest<HTMLElement>('.watch')!;
    const t = v.currentTime;
    const track = cues[idx(p)];
    const end = v.duration || track[track.length - 1][1];
    const label = '0:' + String(Math.floor(t)).padStart(2, '0') + ' / 0:' + String(Math.floor(end)).padStart(2, '0');
    const time = p.querySelector('.time')!;
    const caption = p.querySelector('.caption')!;
    const cue = track.find((c) => t >= c[0] && t < c[1]);
    if (time.textContent !== label) time.textContent = label;
    const words = cue ? cue[2] : '';
    if (caption.textContent !== words) caption.textContent = words;
    p.querySelector<HTMLElement>('.time-line i')!.style.transform = 'scaleX(' + Math.min(1, t / end) + ')';
  }
  function setSound(on: boolean) {
    sound = on;
    for (const v of videos) v.muted = !on;
    root.querySelectorAll<HTMLElement>('[data-action="sound"]').forEach((b) => {
      b.setAttribute('aria-pressed', String(on));
      b.querySelector('use')!.setAttribute('href', on ? '#reel-sound-on' : '#reel-sound-off');
    });
  }
  function load(v: HTMLVideoElement) {
    if (v.dataset.src) {
      v.src = v.dataset.src;
      v.removeAttribute('data-src');
    }
  }
  function play(v: HTMLVideoElement) {
    if (!focusedVideo(v) || !wanted[idx(v.closest<HTMLElement>('.watch')!)]) return;
    load(v);
    v.play().catch((e: DOMException) => {
      if (off.signal.aborted || !focusedVideo(v) || e.name === 'AbortError') return;
      // 브라우저가 소리 재생을 막으면 소리만 끄고 계속 본다.
      if (e.name === 'NotAllowedError' && !v.muted) {
        setSound(false);
        announce('소리 없이 재생해요. 소리 버튼으로 다시 켜세요.');
        play(v);
        return;
      }
      showControls(v);
      announce(e.name === 'NotAllowedError' ? '재생 버튼을 눌러 시작하세요.' : '영상을 재생하지 못했어요. 재생 버튼으로 다시 시도하세요.');
    });
  }
  for (const [index,v] of videos.entries()) {
    const tick = watchClock();
    v.addEventListener('timeupdate', () => {
      sync(v);
      const delta = tick(focusedVideo(v) && !v.paused && !v.seeking && !v.error, v.currentTime, performance.now());
      if (delta) onWatch?.(index,delta);
    }, on);
    for (const event of ['pause','seeking','waiting','emptied']) {
      v.addEventListener(event, () => { tick(false,0,0); flush?.(); }, on);
    }
    v.addEventListener('loadedmetadata', () => sync(v), on);
    for (const e of ['play', 'pause', 'error']) v.addEventListener(e, () => showControls(v), on);
  }
  function togglePlay() {
    if (!isWatch(active)) return;
    const v = movie(active);
    const i = idx(active);
    if (v.paused) {
      wanted[i] = true;
      if (v.error) v.load();
      play(v);
    } else {
      wanted[i] = false;
      // 앞서 뜬 안내(소리 켬 등)가 멈춤 표시와 겹치지 않게 지운다.
      notice.textContent = '';
      v.pause();
    }
  }
  function status() {
    deck.dataset.project = active.dataset.reel;
    deck.dataset.face = active.dataset.face;
    root.querySelectorAll<HTMLElement>('[data-action="jump"]').forEach((b) => {
      if (+b.dataset.to! === idx(active)) b.setAttribute('aria-current', 'true');
      else b.removeAttribute('aria-current');
    });
    if (idx(active) !== shown) {
      shown = idx(active);
      onShow?.(shown);
    }
  }
  function enter(prev: HTMLElement, next: HTMLElement) {
    if (isWatch(prev)) movie(prev).pause();
    if (idx(prev) !== idx(next)) wrapArm = null;
    prev.inert = true;
    prev.setAttribute('aria-hidden', 'true');
    active = next;
    next.inert = false;
    next.removeAttribute('aria-hidden');
    status();
    if (isWatch(next)) {
      const v = movie(next);
      load(v);
      if (idx(prev) !== idx(next)) {
        wanted[idx(next)] = true;
        if (v.currentTime > 0) v.currentTime = 0;
      }
      showControls(v);
      play(v);
    } else {
      const scroller = next.querySelector<HTMLElement>('.info-scroll')!;
      scroller.scrollTop = 0;
      updateScrollable(next);
    }
    next.focus({ preventScroll: true });
  }
  function isBoundary(sgn: number) {
    const i = idx(active);
    const n = videos.length;
    return n > 1 && ((sgn < 0 && i === n - 1) || (sgn > 0 && i === 0));
  }
  function isWrapArmed(sgn: number) {
    return !!wrapArm && wrapArm.index === idx(active) && wrapArm.sgn === sgn && performance.now() <= wrapArm.until;
  }
  function neighbor(axis: 'x' | 'y', sign: number) {
    const i = idx(active);
    const n = videos.length;
    if (axis === 'x') return scene(i, isWatch(active) ? 'info' : 'watch');
    if (n <= 1) return undefined;
    if (isBoundary(sign)) return isWrapArmed(sign) ? scene((i + (sign < 0 ? 1 : -1) + n) % n, 'watch') : undefined;
    return scene(i + (sign < 0 ? 1 : -1), 'watch');
  }
  const size = (axis: 'x' | 'y') => (axis === 'x' ? deck.clientWidth : deck.clientHeight);
  function move(p: HTMLElement, axis: 'x' | 'y', d: number) {
    p.style.transform = axis === 'x' ? `translate3d(${d}px,0,0)` : `translate3d(0,${d}px,0)`;
  }
  function tidy() {
    clearTimeout(animTimer);
    for (const p of scenes) {
      p.style.transition = 'none';
      p.style.transform = '';
      p.style.zIndex = '';
      p.hidden = p !== active;
      p.inert = p !== active;
      if (p === active) p.removeAttribute('aria-hidden');
      else p.setAttribute('aria-hidden', 'true');
    }
    pair = null;
    deck.dataset.moving = 'false';
  }
  function prepare(to: HTMLElement | undefined, axis: 'x' | 'y', sgn: number, wrap = false): Pair | null {
    if (!to || to === active) return null;
    const span = size(axis);
    to.hidden = false;
    if (!isWatch(to)) updateScrollable(to);
    to.inert = true;
    to.setAttribute('aria-hidden', 'true');
    to.style.zIndex = '1';
    active.style.zIndex = '2';
    to.style.transition = active.style.transition = 'none';
    move(to, axis, -sgn * span);
    move(active, axis, 0);
    return { from: active, to, axis, sgn, span, wrap };
  }
  function slide(q: Pair, d: number) {
    move(q.from, q.axis, d);
    move(q.to, q.axis, d - q.sgn * q.span);
  }
  function settle(commit: boolean) {
    const q = pair;
    if (!q) return;
    const ms = reduce.matches ? 0 : 205;
    deck.dataset.moving = 'true';
    const trans = `transform ${ms}ms cubic-bezier(.22,.7,.2,1)`;
    q.from.getBoundingClientRect();
    q.from.style.transition = q.to.style.transition = trans;
    if (commit) {
      enter(q.from, q.to);
      if (q.wrap) announce(q.sgn < 0 ? '처음 릴스로 돌아왔어요.' : '마지막 릴스로 왔어요.');
    }
    slide(q, commit ? q.sgn * q.span : 0);
    if (ms) animTimer = window.setTimeout(tidy, ms + 18);
    else tidy();
  }
  function direct(to: HTMLElement | undefined, axis: 'x' | 'y', sign: number, wrap = false) {
    if (!to || to === active || reader.open) return;
    if (deck.dataset.moving === 'true') tidy();
    pair = prepare(to, axis, sign, wrap);
    if (pair) settle(true);
  }
  function vertical(sgn: number) {
    if (videos.length <= 1) {
      announce(sgn < 0 ? '마지막 릴스예요.' : '첫 번째 릴스예요.');
      return;
    }
    const wrap = isBoundary(sgn);
    const to = neighbor('y', sgn);
    if (to) {
      wrapArm = null;
      direct(to, 'y', sgn, wrap);
    } else {
      wrapArm = { index: idx(active), sgn, until: performance.now() + 4000 };
      announce(
        sgn < 0 ? '마지막 릴스예요. 한 번 더 넘기면 처음으로 가요.' : '첫 번째 릴스예요. 한 번 더 넘기면 마지막 편으로 가요.',
        2600,
      );
    }
  }
  function axisOf(dx: number, dy: number): 'x' | 'y' | null {
    const x = Math.abs(dx);
    const y = Math.abs(dy);
    return x > y * 1.16 ? 'x' : y > x * 1.16 ? 'y' : null;
  }
  const controlOf = (target: EventTarget | null) => (target instanceof Element ? target.closest('button[data-action],a[href]') : null);

  deck.addEventListener('pointerdown', (e) => {
    if (reader.open || e.button !== 0) return;
    handledTap = null;
    if (!e.isPrimary) {
      if (drag && pair) settle(false);
      drag = null;
      return;
    }
    if (deck.dataset.moving === 'true') tidy();
    blockClick = false;
    const inScroll = e.target instanceof Element && !!e.target.closest('.info-scroll.scrollable');
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, axis: null, sgn: 0, delta: 0, traveled: false, control: controlOf(e.target), inScroll };
  }, on);
  deck.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.traveled && dx * dx + dy * dy > 100) drag.traveled = true;
    if (!drag.axis) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      const axis = axisOf(dx, dy);
      if (!axis) return;
      if (axis === 'y' && drag.inScroll) {
        // 본문 스크롤에 맡긴다. 마우스로 링크 위에서 끈 경우 뒤따르는 click도 막는다.
        drag = null;
        blockClick = true;
        return;
      }
      drag.axis = axis;
      drag.sgn = Math.sign(axis === 'x' ? dx : dy);
      deck.setPointerCapture(e.pointerId);
      const wrap = axis === 'y' && isBoundary(drag.sgn);
      pair = prepare(neighbor(axis, drag.sgn), axis, drag.sgn, wrap);
    }
    drag.delta = drag.axis === 'x' ? dx : dy;
    if (pair) slide(pair, pair.sgn * Math.max(0, Math.min(pair.span, drag.delta * pair.sgn)));
  }, on);
  function end(e: PointerEvent, cancel: boolean) {
    if (!drag || e.pointerId !== drag.id) return;
    const g = drag;
    drag = null;
    if (deck.hasPointerCapture(e.pointerId)) deck.releasePointerCapture(e.pointerId);
    if (!g.axis) {
      if (cancel || g.traveled || Math.hypot(e.clientX - g.x, e.clientY - g.y) > 10 || (e.pointerType === 'touch' && e.timeStamp - g.t >= 500)) {
        blockClick = true;
        return;
      }
      // 모바일 브라우저는 팬 직후 첫 탭의 호환 click을 버리는 경우가 있다.
      if (e.pointerType === 'touch' && g.control && g.control === controlOf(e.target)) {
        handledTap = { control: g.control, at: e.timeStamp };
        (g.control as HTMLElement).click();
      }
      return;
    }
    blockClick = true;
    const d = Math.abs(g.delta);
    const correct = Math.sign(g.delta) === g.sgn;
    const enough = d >= Math.min(66, size(g.axis) * 0.14) || (d > 28 && d / Math.max(1, e.timeStamp - g.t) > 0.45);
    // 경계 순환은 놓는 순간에도 무장 시간이 남아 있어야 한다. 지났으면 되돌리고 다시 안내한다.
    const q = pair;
    const expired = !!q?.wrap && !isWrapArmed(q.sgn);
    if (q) settle(!cancel && correct && enough && !expired);
    if (!cancel && g.axis === 'y' && correct && enough && (!q || expired)) vertical(g.sgn);
  }
  deck.addEventListener('pointerup', (e) => end(e, false), on);
  deck.addEventListener('pointercancel', (e) => end(e, true), on);
  document.addEventListener('touchend', (e) => {
    if (handledTap && e.cancelable && e.timeStamp - handledTap.at < 100 && e.target instanceof Node && handledTap.control.contains(e.target)) e.preventDefault();
  }, { capture: true, passive: false, signal: off.signal });
  document.addEventListener('click', (e) => {
    if (blockClick && e.detail && e.target instanceof Element && deck.contains(e.target) && e.target.closest('.personal,.interests')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      blockClick = false;
      return;
    }
    if (handledTap && e.detail && e.timeStamp - handledTap.at < 600 && e.target instanceof Node && handledTap.control.contains(e.target)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      handledTap = null;
    }
  }, { capture: true, signal: off.signal });
  deck.addEventListener('wheel', (e) => {
    if (reader.open || e.ctrlKey) return;
    const axis = axisOf(e.deltaX, e.deltaY);
    const inScroll = e.target instanceof Element && !!e.target.closest('.info-scroll.scrollable');
    if (inScroll && (axis === 'y' || (!axis && Math.abs(e.deltaY) >= Math.abs(e.deltaX)))) return;
    if (e.cancelable) e.preventDefault();
    const t = performance.now();
    if (t - lastWheel > 180) {
      wheelAxis = null;
      wheelConsumed = false;
      wheelSum = 0;
    }
    lastWheel = t;
    if (wheelConsumed || deck.dataset.moving === 'true') return;
    if (!axis || (wheelAxis && axis !== wheelAxis)) return;
    wheelAxis = axis;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? (axis === 'y' ? deck.clientHeight : deck.clientWidth) : 1;
    const delta = (axis === 'x' ? e.deltaX : e.deltaY) * unit;
    if (Math.sign(wheelSum) !== Math.sign(delta)) wheelSum = 0;
    wheelSum += delta;
    if (Math.abs(wheelSum) < 38) return;
    wheelConsumed = true;
    if (axis === 'y') vertical(delta > 0 ? -1 : 1);
    else direct(neighbor('x', 1), 'x', delta > 0 ? -1 : 1);
  }, { passive: false, signal: off.signal });
  function more() {
    const i = idx(active);
    for (const part of readerBody.querySelectorAll<HTMLElement>('[data-long]')) part.hidden = +part.dataset.long! !== i;
    reader.setAttribute('aria-labelledby', `reader-heading-${i}`);
    reader.showModal();
    readerBody.scrollTop = 0;
    reader.querySelector<HTMLElement>('.reader-close')!.focus({ preventScroll: true });
  }
  reader.addEventListener('close', () => { active.querySelector<HTMLElement>('.more')?.focus({ preventScroll: true }); }, on);
  reader.addEventListener('click', (e) => { if (e.target === reader) reader.close(); }, on);
  document.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (blockClick && target && deck.contains(target) && e.detail) {
      e.preventDefault();
      blockClick = false;
      return;
    }
    if (!target || !root.contains(target)) return;
    const b = target.closest<HTMLElement>('[data-action]');
    if (!b) {
      if (target.closest('.watch') && !target.closest('a,button')) togglePlay();
      return;
    }
    switch (b.dataset.action) {
      case 'info': direct(scene(idx(active), 'info'), 'x', -1); break;
      case 'watch': direct(scene(idx(active), 'watch'), 'x', 1); break;
      case 'next': vertical(-1); break;
      case 'previous': vertical(1); break;
      case 'play': togglePlay(); break;
      case 'sound':
        setSound(!sound);
        announce(sound ? '소리를 켰어요.' : '소리를 껐어요.');
        break;
      case 'more': more(); break;
      case 'close-more': reader.close(); break;
      case 'exit': onExit?.(); break;
      case 'jump': {
        const i = +b.dataset.to!;
        if (scene(i, 'watch')) direct(scene(i, 'watch'), i === idx(active) ? 'x' : 'y', i > idx(active) ? -1 : 1);
        break;
      }
    }
  }, on);
  document.addEventListener('keydown', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    // 처음 열었을 때(body 포커스)와 릴스 안의 포커스에서만 단축키를 받는다.
    const outside = target && target !== document.body && target !== document.documentElement && !root.contains(target);
    if (outside || reader.open || e.altKey || e.ctrlKey || e.metaKey || target?.matches('input,textarea,select') || e.repeat) return;
    const key = e.key;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      e.preventDefault();
      vertical(key === 'ArrowDown' ? -1 : 1);
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      e.preventDefault();
      direct(neighbor('x', 1), 'x', key === 'ArrowRight' ? -1 : 1);
    } else if (key === 'Escape' && !isWatch(active)) {
      direct(scene(idx(active), 'watch'), 'x', 1);
    } else if (key === ' ' && !target?.closest('button,a,summary')) {
      e.preventDefault();
      togglePlay();
    } else if ((key === 'm' || key === 'M') && isWatch(active) && active.querySelector('.sound')) {
      setSound(!sound);
      announce(sound ? '소리를 켰어요.' : '소리를 껐어요.');
    }
  }, on);
  const pauseAll = () => { videos.forEach((v) => v.pause()); flush?.(); };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pauseAll();
    else if (isWatch(active)) play(movie(active));
  }, on);
  window.addEventListener('pagehide', pauseAll, on);
  window.addEventListener('pageshow', () => { if (isWatch(active)) play(movie(active)); }, on);
  // 창 크기뿐 아니라 웹폰트 교체로 본문 높이가 바뀌어도 스크롤 가능 여부를 다시 잰다.
  const resized = new ResizeObserver(() => { if (!isWatch(active)) updateScrollable(active); });
  for (const s of root.querySelectorAll('.info-scroll, .info-scroll > article')) resized.observe(s);
  tidy();
  status();
  play(movie(active));

  return () => {
    off.abort();
    resized.disconnect();
    clearTimeout(animTimer);
    clearTimeout(noticeTimer);
    pauseAll();
    if (reader.open) reader.close();
  };
}
