import { lazy, Suspense } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import TopNav from './components/TopNav';
import TokenInvalidBanner from './components/TokenInvalidBanner';
import DashboardPage from './pages/DashboardPage';
import QueriesPage from './pages/QueriesPage';
import ReposPage from './pages/ReposPage';
import RepoDetailPage from './pages/RepoDetailPage';
import LoginPage from './pages/LoginPage';
import AccountBillingPage from './pages/AccountBillingPage';
import WebhookPage from './pages/WebhookPage';
import AdminPage from './pages/AdminPage';
import { useAuth } from './auth/AuthContext';
import { LoadingState } from './components/States';
import { useTranslation } from 'react-i18next';
import { PricingPage, TermsPage, PrivacyPage, RefundPage, LegalFooter } from './pages/LegalPages';
import { canSeeReels } from './reels/access';

// 화면 코드·영상은 별도 청크라 /reels를 열 때만 내려받는다.
const ReelsPage = lazy(() => import('./reels/ReelsPage'));
const ProjectsPage = lazy(() => import('./pages/ProjectsPage'));

export default function App() {
  const { status, me } = useAuth();
  const { t } = useTranslation();
  const { pathname } = useLocation();

  // 볼 수 없는 사람은 아래 일반 라우트로 흘려 / 또는 /login으로 보낸다. /reels/<id>는 그 편부터 연다.
  if ((pathname === '/reels' || pathname.startsWith('/reels/')) && canSeeReels(me)) {
    return (
      <Suspense fallback={null}>
        <ReelsPage />
      </Suspense>
    );
  }

  if (status === 'loading') {
    return (
      <div className="app-shell">
        <main className="container">
          <LoadingState label={t('auth.checking')} />
        </main>
      </div>
    );
  }

  if ((pathname === '/projects' || pathname === '/projects/') && (import.meta.env.DEV || me?.isAdmin === true)) {
    return <div className="app-shell">
      {me && <TopNav />}
      <main className="container">
        <Suspense fallback={<LoadingState label="프로젝트를 불러오는 중…" />}>
          <ProjectsPage key={me ? `${me.user.id}:${me.isAdmin}` : 'guest'} />
        </Suspense>
      </main>
    </div>;
  }
  if (status === 'anon') {
    return (
      <div className="app-shell">
        <main className="container">
          <Routes>
            <Route path="/pricing" element={<PricingPage />} />
            <Route path="/terms" element={<TermsPage />} />
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/refund" element={<RefundPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="*" element={<Navigate to="/login" replace />} />
          </Routes>
        </main>
        <LegalFooter />
      </div>
    );
  }

  return (
    <div className="app-shell">
      <TopNav />
      <TokenInvalidBanner />
      <main className="container">
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/queries" element={<QueriesPage />} />
          <Route path="/repos" element={<ReposPage />} />
          <Route path="/repos/:id" element={<RepoDetailPage />} />
          <Route path="/account/billing" element={<AccountBillingPage />} />
          <Route path="/account/webhook" element={<WebhookPage />} />
          <Route path="/admin" element={<AdminPage />} />
          <Route path="/pricing" element={<PricingPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="/refund" element={<RefundPage />} />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      <LegalFooter />
    </div>
  );
}
