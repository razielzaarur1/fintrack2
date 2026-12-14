/** The additional user's site: the money screens, and editing a transaction. Nothing else is in this bundle's routes. */
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import './index.css';
import { api, authState, post } from './lib/api.ts';
import { FeedbackProvider, useFeedback } from './components/feedback.tsx';
import { MorePage, Shell } from './components/Shell.tsx';
import { Card, Field, Spinner } from './components/ui.tsx';
import { HomePage } from './pages/Home.tsx';
import { MonthPage } from './pages/Month.tsx';
import { TransactionsPage } from './pages/Transactions.tsx';
import { AnalyticsPage } from './pages/Analytics.tsx';
import { CashflowPage } from './pages/Cashflow.tsx';
import { BudgetsPage } from './pages/Budgets.tsx';
import { LiabilitiesPage } from './pages/Liabilities.tsx';
import { TripsPage } from './pages/Trips.tsx';
import { PhoneAppPage } from './pages/PhoneApp.tsx';
import { applyLogo } from './lib/logo.ts';
import { forgetPush, refreshPush } from './lib/app-install.ts';
import { SeenPages } from './lib/seen.ts';

document.documentElement.classList.toggle('dark', localStorage.getItem('theme') !== 'light');
applyLogo();

function ConnectPage({ onPaired }: { onPaired: () => void }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState(() => (/(iPhone|iPad|Android|Mac|Windows|Linux)/.exec(navigator.userAgent)?.[1] ?? 'מכשיר'));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="mx-auto mt-16 max-w-sm p-4">
      <Card title="חיבור המכשיר">
        <p className="mb-4 text-sm text-secondary">צריך קוד חד-פעמי, שתקף ל-15 דקות: שולחים <code dir="ltr">/pair</code> לבוט בטלגרם, או מבקשים ממנהל המערכת. מחברים כל מכשיר פעם אחת.</p>
        <form className="space-y-3" onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setErr(null); setBusy(true);
          try { await api('/api/auth/pair', { method: 'POST', body: { code: code.trim(), name: name.trim() }, quiet: true }); onPaired(); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
        }}>
          <Field label="קוד חיבור"><input className="input text-center text-lg tracking-widest" dir="ltr" placeholder="XXXX-XXXX-XXXX" autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={20} required value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} autoFocus /></Field>
          <Field label="שם המכשיר"><input className="input" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></Field>
          {err && <div className="text-sm text-[var(--critical-ink)]">{err}</div>}
          <button className="btn-primary w-full" disabled={busy}>{busy ? 'מתחבר…' : 'חיבור'}</button>
        </form>
      </Card>
    </div>
  );
}

function App() {
  const [gate, setGate] = useState<'loading' | 'pair' | 'ok'>('loading');
  const fb = useFeedback();
  useEffect(() => {
    authState.onUnauthorized = () => setGate('pair');
    api<{ paired: boolean }>('/api/auth/status', { quiet: true }).then((a) => setGate(a.paired ? 'ok' : 'pair')).catch(() => setGate('pair'));
  }, []);
  useEffect(() => { if (gate === 'ok') void refreshPush().catch(() => {}); }, [gate]);
  if (gate === 'loading') return <Spinner />;
  if (gate === 'pair') return <ConnectPage onPaired={() => setGate('ok')} />;
  const logout = async () => {
    if (!(await fb.confirm('לנתק את המכשיר הזה? כדי לחזור צריך קוד חדש.'))) return;
    await post('/api/auth/logout');
    await forgetPush().catch(() => {});
    setGate('pair');
  };
  return (
    <>
    {/* Outside the Shell, which builds its content anew for every screen. */}
    <SeenPages />
    <Shell onLogout={logout}>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/month" element={<MonthPage />} />
        <Route path="/transactions" element={<TransactionsPage />} />
        <Route path="/analytics" element={<AnalyticsPage />} />
        <Route path="/cashflow" element={<CashflowPage />} />
        <Route path="/budgets" element={<BudgetsPage />} />
        <Route path="/liabilities" element={<LiabilitiesPage />} />
        <Route path="/trips" element={<TripsPage />} />
        <Route path="/app" element={<PhoneAppPage />} />
        <Route path="/more" element={<MorePage onLogout={logout} />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Shell>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <FeedbackProvider>
      <BrowserRouter><App /></BrowserRouter>
    </FeedbackProvider>
  </StrictMode>,
);
