/**
 * Demo entry: the same screens as apps/web/src/main.tsx, without setup/pairing and without a service worker.
 * HashRouter, so every screen works from static hosting (GitHub Pages) with no server rewrites.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter, Route, Routes } from 'react-router';
import './demo.css';
import { applyLogo } from '../../apps/web/src/lib/logo.ts';
import { FeedbackProvider } from '../../apps/web/src/components/feedback.tsx';
import { MorePage, Shell } from '../../apps/web/src/components/Shell.tsx';
import { HomePage } from '../../apps/web/src/pages/Home.tsx';
import { MonthPage } from '../../apps/web/src/pages/Month.tsx';
import { TransactionsPage } from '../../apps/web/src/pages/Transactions.tsx';
import { ReviewPage } from '../../apps/web/src/pages/Review.tsx';
import { FindingsPage } from '../../apps/web/src/pages/Findings.tsx';
import { AnalyticsPage } from '../../apps/web/src/pages/Analytics.tsx';
import { CashflowPage } from '../../apps/web/src/pages/Cashflow.tsx';
import { BudgetsPage } from '../../apps/web/src/pages/Budgets.tsx';
import { LiabilitiesPage } from '../../apps/web/src/pages/Liabilities.tsx';
import { TripsPage } from '../../apps/web/src/pages/Trips.tsx';
import { AccountsPage } from '../../apps/web/src/pages/Accounts.tsx';
import { CategoriesPage } from '../../apps/web/src/pages/Categories.tsx';
import { SystemPage } from '../../apps/web/src/pages/System.tsx';
import { SettingsPage } from '../../apps/web/src/pages/Settings.tsx';

document.documentElement.classList.toggle('dark', localStorage.getItem('theme') !== 'light');
applyLogo();

function DemoBadge() {
  return (
    <div className="pointer-events-none fixed bottom-[86px] end-3 z-50 rounded-full px-3 py-1 text-[11.5px] font-semibold shadow lg:bottom-4" style={{ background: 'color-mix(in oklab, var(--warning) 22%, var(--surface-1))', color: 'var(--warning-ink)', border: '1px solid color-mix(in oklab, var(--warning) 45%, transparent)' }}>
      אתר הדגמה · כל הנתונים בדויים
    </div>
  );
}

function App() {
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
        <Route path="*" element={<HomePage />} />
      </Routes>
    </Shell>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <FeedbackProvider>
      <HashRouter><App /><DemoBadge /></HashRouter>
    </FeedbackProvider>
  </StrictMode>,
);
