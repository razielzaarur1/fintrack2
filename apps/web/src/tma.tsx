/**
 * Telegram Mini App: opened from a notification button. Every call sends Telegram's signed
 * initData; the server checks the signature and that it is the owner's Telegram account.
 * It renders the SAME transaction drawer as the site (all tabs and actions) – only permanent
 * delete and raw bank data are not available here.
 */
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { api } from './lib/api.ts';
import { setCategoriesLoader, type Category } from './lib/hooks.ts';
import { FeedbackProvider } from './components/feedback.tsx';
import { DefaultLogo, Icon } from './components/icons.tsx';
import { TxnView, type Detail, type TxnClient, type TxnRow } from './components/TxnDrawer.tsx';

declare global { interface Window { Telegram?: { WebApp: { initData: string; ready: () => void; expand: () => void; close: () => void; colorScheme: 'light' | 'dark'; setHeaderColor?: (c: string) => void; setBackgroundColor?: (c: string) => void; HapticFeedback?: { notificationOccurred: (t: string) => void } } } } }

const tg = window.Telegram?.WebApp;
const H = () => ({ 'x-telegram-init-data': tg?.initData ?? '' });
const call = <T,>(path: string, method = 'GET', body?: unknown) => api<T>(path, { method, body, headers: H() });
const haptic = <T,>(p: Promise<T>) => p.then((r) => { tg?.HapticFeedback?.notificationOccurred('success'); return r; });

const tmaClient: TxnClient = {
  kind: 'tma',
  get: (id) => call<Detail>(`/tma/api/t/${id}`),
  setCategory: (id, body) => haptic(call(`/tma/api/t/${id}/category`, 'PUT', body)),
  update: (id, body) => haptic(call(`/tma/api/t/${id}`, 'PATCH', body)),
  rule: (id, categoryId) => call(`/tma/api/t/${id}/rule`, 'POST', { categoryId }),
  splits: (id, splits) => haptic(call(`/tma/api/t/${id}/splits`, 'PUT', { splits })),
  amortization: (id, entries) => haptic(call(`/tma/api/t/${id}/amortization`, 'PUT', { entries })),
  addNote: (id, body) => haptic(call(`/tma/api/t/${id}/notes`, 'POST', { body })),
  deleteNote: (id, noteId) => call(`/tma/api/t/${id}/notes/${noteId}`, 'DELETE'),
  decideLink: (id, linkId, decision) => haptic(call(`/tma/api/t/${id}/links/${linkId}`, 'PATCH', { decision })),
  createLink: (id, type, otherId) => haptic(call(`/tma/api/t/${id}/links`, 'POST', { type, otherId })),
  candidates: (id, q) => call<TxnRow[]>(`/tma/api/t/${id}/candidates?q=${encodeURIComponent(q)}`),
  similar: (id) => call<TxnRow[]>(`/tma/api/t/${id}/similar`),
  uploadReceipt: (id, file) => { const fd = new FormData(); fd.append('file', file); return haptic(api(`/tma/api/t/${id}/receipt`, { method: 'POST', body: fd, headers: H() })); },
  addReceiptLink: (id, text) => haptic(call(`/tma/api/t/${id}/receipt-link`, 'POST', { text })),
  receipt: (id, rid) => call(`/tma/api/t/${id}/receipts/${rid}`),
  trips: () => call(`/tma/api/trips`),
  voidTxn: (id, reason) => haptic(call(`/tma/api/t/${id}/void`, 'POST', { reason })),
  showRaw: false,
};

setCategoriesLoader(() => call<Category[]>('/tma/api/categories'));

function App() {
  const id = location.pathname.split('/').pop() ?? '';
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    tg?.ready(); tg?.expand();
    const dark = (tg?.colorScheme ?? 'dark') === 'dark';
    document.documentElement.classList.toggle('dark', dark);
    tg?.setHeaderColor?.(dark ? '#070b16' : '#f4f6fb');
    tg?.setBackgroundColor?.(dark ? '#070b16' : '#f4f6fb');
    if (!tg?.initData) setErr('אפשר לפתוח רק מתוך טלגרם');
    else if (!/^[0-9a-f-]{36}$/.test(id)) setErr('קישור לא תקין');
  }, [id]);
  if (err) return <div className="grid min-h-screen place-items-center p-6 text-center"><div><Icon name="lock" size={28} className="mx-auto mb-3 text-muted" /><p className="text-secondary">{err}</p></div></div>;
  return (
    <div className="mx-auto min-h-screen max-w-xl px-3 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3">
      <div className="mb-3 flex items-center justify-between px-1">
        <span className="flex items-center gap-2 text-[15px] font-bold"><DefaultLogo size={28} />FinTrack</span>
        <button className="btn-ghost !py-1 text-sm" onClick={() => tg?.close()}><Icon name="x" size={16} />סגור</button>
      </div>
      <TxnView id={id} client={tmaClient} layout="page" onClose={() => tg?.close()} />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><FeedbackProvider><App /></FeedbackProvider></StrictMode>);
