import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router';
import './index.css';
import { applyLogo } from './lib/logo.ts';
import { api, authState } from './lib/api.ts';
import { FeedbackProvider } from './components/feedback.tsx';
import { MorePage, Shell } from './components/Shell.tsx';
import { Spinner } from './components/ui.tsx';
import { PairPage, SetupPage } from './pages/Onboarding.tsx';
import { HomePage } from './pages/Home.tsx';
import { MonthPage } from './pages/Month.tsx';
import { TransactionsPage } from './pages/Transactions.tsx';
import { ReviewPage } from './pages/Review.tsx';
import { FindingsPage } from './pages/Findings.tsx';
import { AnalyticsPage } from './pages/Analytics.tsx';
import { CashflowPage } from './pages/Cashflow.tsx';
import { BudgetsPage } from './pages/Budgets.tsx';
import { LiabilitiesPage } from './pages/Liabilities.tsx';
import { TripsPage } from './pages/Trips.tsx';
import { AccountsPage } from './pages/Accounts.tsx';
import { CategoriesPage } from './pages/Categories.tsx';
import { SystemPage } from './pages/System.tsx';
import { SettingsPage } from './pages/Settings.tsx';
import { HandoffPage } from './pages/Handoff.tsx';

// Dark-first; applied before the first paint so setup/pairing screens match too.
document.documentElement.classList.toggle('dark', localStorage.getItem('theme') !== 'light');
applyLogo();

type Gate = 'loading' | 'setup' | 'pair' | 'ok';

function App() {
  const [gate, setGate] = useState<Gate>('loading');
  const check = async () => {
    try {
      const s = await api<{ setupRequired: boolean }>('/api/setup/status', { quiet: true });
      if (s.setupRequired) { setGate('setup'); return; }
      const a = await api<{ paired: boolean }>('/api/auth/status', { quiet: true });
      setGate(a.paired ? 'ok' : 'pair');
    } catch { setGate('pair'); }
  };
  useEffect(() => {
    authState.onUnauthorized = () => setGate('pair');
    authState.onSetupRequired = () => setGate('setup');
    void check();
    if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => {});
  }, []);
  if (gate === 'loading') return <Spinner />;
  if (gate === 'setup') return <SetupPage onDone={() => setGate('ok')} />;
  if (gate === 'pair') return <PairPage onPaired={() => setGate('ok')} />;
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/month" element={<MonthPage />} />
        <Route path="/transactions" element={<TransactionsPage />} />
        <Route path="/review" element={<ReviewPage />} />
        <Route path="/findings" element={<FindingsPage />} />
        <Route path="/analytics" element={<AnalyticsPage />} />
        <Route path="/cashflow" element={<CashflowPage />} />
        <Route path="/budgets" element={<BudgetsPage />} />
        <Route path="/liabilities" element={<LiabilitiesPage />} />
        <Route path="/trips" element={<TripsPage />} />
        <Route path="/accounts" element={<AccountsPage />} />
        <Route path="/categories" element={<CategoriesPage />} />
        <Route path="/system" element={<SystemPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/more" element={<MorePage />} />
        <Route path="/handoff/:id" element={<HandoffPage />} />
      </Routes>
    </Shell>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <FeedbackProvider>
      <BrowserRouter><App /></BrowserRouter>
    </FeedbackProvider>
  </StrictMode>,
);
