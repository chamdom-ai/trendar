// 앱 화면에서 릴스로 가는 입구: 대시보드 입구 카드, 목록 행의 「릴스」 링크.
// 릴스를 볼 수 있는 사람(canSeeReels)에게만 그린다. 링크는 들어온 화면을 state.from에 실어 돌아가기에 쓴다.
import { useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth/AuthContext';
import { canSeeReels } from './access';
import { useReelCatalog } from './catalog';
import s from './entry.module.css';

const TIP_KEY = 'trendar.reels.installTip';

function useFrom() {
  const { pathname, search } = useLocation();
  return pathname + search;
}

function useCanSee() {
  const { me } = useAuth();
  return canSeeReels(me);
}

function useReelId(fullName: string) {
  const enabled = useCanSee();
  const catalog = useReelCatalog(enabled);
  return enabled ? catalog.lookup(fullName) : undefined;
}

function PlayMark() {
  return <svg className={s.play} viewBox="0 0 10 12" aria-hidden="true"><path d="M0 0v12l10-6z" fill="currentColor" /></svg>;
}

// 행 클릭(상세로 이동)과 Enter 처리에 넘기지 않는다.
const stop = (e: MouseEvent | KeyboardEvent) => e.stopPropagation();

// pill: 「▶ 릴스」 알약(넓은 칸), icon: ▶만 있는 동그란 링크(대시보드 2단 표처럼 이름 칸이 좁을 때), button: 상세 화면 버튼.
export function ReelBadge({ fullName, variant = 'pill' }: { fullName: string; variant?: 'pill' | 'icon' | 'button' }) {
  const { t } = useTranslation();
  const from = useFrom();
  const id = useReelId(fullName);
  if (!id) return null;
  return (
    <Link
      to={`/reels/${encodeURIComponent(id)}`}
      state={{ from }}
      className={variant === 'button' ? `btn btn--sm btn--primary ${s.button}` : variant === 'icon' ? `${s.badge} ${s.icon}` : s.badge}
      aria-label={t('reelsEntry.badgeLabel', { name: fullName })}
      title={variant === 'icon' ? t('reelsEntry.badgeLabel', { name: fullName }) : undefined}
      onClick={stop}
      onKeyDown={stop}
    >
      <PlayMark />{variant !== 'icon' && t('reelsEntry.badge')}
    </Link>
  );
}

// 저장소 이름 요소 옆에 「릴스」 링크를 붙인다. 릴스가 없으면 이름 요소를 그대로 둔다.
export function WithReelBadge({ fullName, compact = false, children }: { fullName: string; compact?: boolean; children: ReactNode }) {
  const id = useReelId(fullName);
  if (!id) return <>{children}</>;
  return <div className={s.nameRow}>{children}<ReelBadge fullName={fullName} variant={compact ? 'icon' : 'pill'} /></div>;
}

// 「사파리 공유 → 홈 화면에 추가」 안내는 아이폰·아이패드 사파리 탭에서만. navigator.standalone은 iOS 사파리 계열에만 있는
// 값이라(홈 화면 앱이면 true) 먼저 거르고, 사파리 토큰을 흉내 내는 다른 브라우저·앱 안 브라우저는 이름으로 뺀다.
function isIosSafariTab() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const safariTab = (navigator as Navigator & { standalone?: boolean }).standalone === false;
  const other = /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|GSA\/|KAKAOTALK|NAVER|Instagram|FBAN|FBAV|Line\/|Whale|DaumApps/.test(ua);
  return ios && safariTab && !other;
}

function readDismissed() {
  try {
    return localStorage.getItem(TIP_KEY) === 'dismissed';
  } catch {
    return false;
  }
}

export function ReelsEntry() {
  const { t } = useTranslation();
  const from = useFrom();
  const canSee = useCanSee();
  const { entries: reelCatalog } = useReelCatalog(canSee);
  const [tip, setTip] = useState(() => isIosSafariTab() && !readDismissed());
  if (!canSee || reelCatalog.length === 0) return null;

  const dismiss = () => {
    setTip(false);
    try {
      localStorage.setItem(TIP_KEY, 'dismissed');
    } catch {
      // 저장이 막힌 브라우저에서는 이번 화면에서만 숨긴다.
    }
  };

  return (
    <section className={s.entry} aria-label={t('reelsEntry.title')}>
      <Link to="/reels" state={{ from }} className={s.main}>
        <span className={s.text}>
          <span className={s.kicker}><b className={s.dot} />{t('reelsEntry.kicker', { count: reelCatalog.length })}</span>
          <span className={s.title}>{t('reelsEntry.title')}</span>
          <span className={s.desc}>{t('reelsEntry.desc')}</span>
        </span>
        <span className={s.posters} aria-hidden="true">
          {reelCatalog.slice(0, 5).map((r) => (r.poster ? <img key={r.id} src={r.poster} alt="" loading="lazy" decoding="async" /> : null))}
        </span>
        <span className={s.cta}><PlayMark />{t('reelsEntry.open')}</span>
      </Link>
      {tip && (
        <p className={s.tip}>
          <span>{t('reelsEntry.installTip')}</span>
          <button type="button" className="btn btn--ghost btn--icon" onClick={dismiss} aria-label={t('reelsEntry.installDismiss')}>✕</button>
        </p>
      )}
    </section>
  );
}
