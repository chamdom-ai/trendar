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

// 릴스는 개발 버전에서만 연다(S-019). 운영 빌드에서는 조건이 상수 false가 되어 화면 코드·영상이 번들에서 빠진다.
const ReelsPage = import.meta.env.DEV || import.meta.env.VITE_ENABLE_REELS === 'true' ? lazy(() => import('./reels/ReelsPage')) : null;

export default function App() {
  const { status } = useAuth();
  const { t } = useTranslation();
  const { pathname } = useLocation();

  if (ReelsPage && pathname === '/reels') {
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
