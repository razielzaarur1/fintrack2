import { useCallback, useEffect, useMemo, useRef, useState, type HTMLAttributes, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { post } from '../lib/api.ts';
import { ACCOUNT_KIND_HE, date, ils, isoDay, KIND_HE } from '../lib/format.ts';
import { useApi, useCategories, useMedia } from '../lib/hooks.ts';
import { markedTotals } from '../lib/marked.ts';
import { MEMBER } from '../lib/mode.ts';
import { filterText, seen } from '../lib/seen.ts';
import { Badge, Card, Empty, Field, Modal, Money, Skeleton } from '../components/ui.tsx';
import { Icon, type IconName } from '../components/icons.tsx';
import { CategoryIcon, CategoryName, CategoryPicker, CategoryTag } from '../components/CategoryPicker.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { TxnDrawer, TxnNav, TxnView, txnTitle, type TxnRow } from '../components/TxnDrawer.tsx';

export { TxnDrawer } from '../components/TxnDrawer.tsx';

export const dayLabel = (d: string) => {
  const today = isoDay();
  const y = isoDay(new Date(Date.now() - 864e5));
  const base = `${Number(d.slice(8))}.${Number(d.slice(5, 7))}`;
  if (d === today) return `היום · ${base}`;
  if (d === y) return `אתמול · ${base}`;
  return `${new Date(`${d}T12:00:00`).toLocaleDateString('he-IL', { weekday: 'long' })} · ${base}`;
};

const FILTERS: [string, string, IconName][] = [['unreviewed', 'לא נבדקו', 'eye'], ...(MEMBER ? [] : [['needsReview', 'לבדיקה', 'inbox'] as [string, string, IconName]]), ['uncategorized', 'ללא סיווג', 'tag'], ['flagged', 'מסומנות', 'flag'], ['installments', 'תשלומים', 'card'], ['foreign', 'מט"ח', 'globe']];

export function TransactionsPage() {
  const [sp, setSp] = useSearchParams();
  const [q, setQ] = useState(sp.get('q') ?? '');
  const open = sp.get('t');
  const setOpen = useCallback((id: string | null) => { const n = new URLSearchParams(sp); if (id) n.set('t', id); else n.delete('t'); setSp(n, { replace: true }); }, [sp, setSp]);
  // The rows themselves, so the total stays right after a search or scrolling on.
  const [selected, setSelected] = useState<Map<string, TxnRow>>(new Map());
  const [selectMode, setSelectMode] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const wide = useMedia('(min-width: 1280px)');
  const accounts = useApi<{ id: string; displayName: string }[]>('/api/accounts');
  const params = new URLSearchParams(sp);
  params.delete('t');
  params.delete('page');
  params.delete('push');
  const qs = params.toString();
  const { byId } = useCategories();
  const filtered = filterText(params, { account: (id) => accounts.data?.find((a) => a.id === id)?.displayName, category: (id) => byId.get(id)?.name });
  useEffect(() => { if (!filtered) return; const t = setTimeout(() => seen('search', { text: filtered }), 1500); return () => clearTimeout(t); }, [filtered]);
  // Infinite scroll: the list grows by 100 when the bottom comes into view (same query, bigger limit – the
  // rows already on screen stay put, and a live refresh reloads exactly what is shown).
  const [shown, setShown] = useState(100);
  useEffect(() => setShown(100), [qs]);
  const list = useApi<{ total: number; sum: number; items: TxnRow[] }>(`/api/transactions?${qs}${qs ? '&' : ''}limit=${shown}`);
  const sentinel = useRef<HTMLDivElement>(null);
  const hasMore = !!list.data && list.data.items.length < list.data.total;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore) return;
    const io = new IntersectionObserver((e) => { if (e[0]?.isIntersecting && !list.loading) setShown((n) => n + 100); }, { rootMargin: '600px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, list.loading]);
  const months = useMemo(() => { const out: string[] = []; const d = new Date(); d.setDate(15); for (let i = 0; i < 36; i++) { out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`); d.setMonth(d.getMonth() - 1); } return out; }, []);
  const set = (k: string, v: string | null) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); n.delete('page'); setSp(n); };
  useEffect(() => { const t = setTimeout(() => { if ((sp.get('q') ?? '') !== q) set('q', q || null); }, 350); return () => clearTimeout(t); }, [q]);
  const groups = useMemo(() => {
    const m = new Map<string, TxnRow[]>();
    for (const t of list.data?.items ?? []) { const k = String(t.date).slice(0, 10); m.set(k, [...(m.get(k) ?? []), t]); }
    return [...m.entries()];
  }, [list.data]);
  const activeFilters = [...params.keys()].filter((k) => !['page', 'q'].includes(k)).length;
  const toggleSel = (t: TxnRow) => setSelected((s) => { const n = new Map(s); if (n.has(t.id)) n.delete(t.id); else n.set(t.id, t); return n; });
  const endSelect = () => { setSelectMode(false); setSelected(new Map()); };
  // An amount that changed meanwhile changes the total too.
  useEffect(() => setSelected((s) => (s.size && list.data?.items.some((t) => s.has(t.id) && s.get(t.id) !== t) ? new Map([...s].map(([id, t]) => [id, list.data!.items.find((x) => x.id === id) ?? t])) : s)), [list.data]);
  const press = useLongPress((t: TxnRow) => { if (!selectMode) setSelectMode(true); toggleSel(t); });
  const panel = wide && open;

  return (
    <div>
      <PageTitle sub={list.data ? <>{list.data.total.toLocaleString('he-IL')} תנועות · <Money value={list.data.sum} /></> : ' '}
        actions={<>
          <button className={`btn-outline ${selectMode ? 'tint-brand' : ''}`} onClick={() => (selectMode ? endSelect() : setSelectMode(true))}><Icon name="check" size={15} />{selectMode ? 'סיום סימון' : 'סימון וסיכום'}</button>
          {!MEMBER && <><a className="btn-outline" href={`/api/transactions.csv?${qs}`}><Icon name="download" size={15} /><span className="hidden sm:inline">ייצוא CSV</span></a>
          <AddManual onDone={list.reload} /></>}
        </>}>תנועות</PageTitle>

      <div className="mb-4 space-y-2.5">
        <div className="flex gap-2">
          <div className="relative flex-1"><Icon name="search" size={16} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted" /><input className="input !ps-9 !py-2.5" placeholder="חיפוש: עסק, תיאור, הערה או סכום" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <button className={`btn-outline lg:hidden ${activeFilters ? 'tint-brand' : ''}`} onClick={() => setShowFilters(!showFilters)}><Icon name="filter" size={15} />סינון{activeFilters ? ` · ${activeFilters}` : ''}</button>
        </div>
        <div className={`${showFilters ? 'grid' : 'hidden'} grid-cols-2 gap-2 lg:grid lg:grid-cols-[150px_150px_1fr_1fr]`}>
          <Field label="מתאריך"><input type="date" className="input" value={sp.get('from') ?? ''} onChange={(e) => set('from', e.target.value || null)} /></Field>
          <Field label="עד תאריך"><input type="date" className="input" value={sp.get('to') ?? ''} onChange={(e) => set('to', e.target.value || null)} /></Field>
          <Field label="חשבון"><select className="input" value={sp.get('accounts') ?? ''} onChange={(e) => set('accounts', e.target.value || null)}><option value="">כל החשבונות</option>{accounts.data?.map((a) => <option key={a.id} value={a.id}>{a.displayName}</option>)}</select></Field>
          <Field label="קטגוריה"><CategoryPicker value={sp.get('categories')} onPick={(id) => set('categories', id)} compact /></Field>
        </div>
        {/* Filters that came from another screen (e.g. a category in the monthly breakdown) are always visible and removable. */}
        {(sp.get('month') || sp.get('categories') || sp.get('trip')) && (
          <div className="flex flex-wrap gap-2 text-[13px]">
            {sp.get('month') && <button className="chip tint-brand !px-3 !py-1.5" onClick={() => set('month', null)}>חודש: {new Date(`${sp.get('month')}-15`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric' })} <Icon name="x" size={13} /></button>}
            {sp.get('categories') && <button className="chip tint-brand !px-3 !py-1.5" onClick={() => { const n = new URLSearchParams(sp); n.delete('categories'); n.delete('categoryTree'); setSp(n); }}>קטגוריה: <CategoryName id={sp.get('categories')!.split(',')[0]!} />{sp.get('categoryTree') === 'false' ? '' : ' (כולל תתי-קטגוריות)'} <Icon name="x" size={13} /></button>}
            {sp.get('trip') && <button className="chip tint-brand !px-3 !py-1.5" onClick={() => set('trip', null)}>טיול <Icon name="x" size={13} /></button>}
          </div>
        )}
        <div className="flex gap-2 overflow-x-auto pb-1 text-sm">
          {FILTERS.map(([k, l, ic]) => {
            const on = sp.get(k) === 'true';
            return <button key={k} className="chip !px-3 !py-1.5 text-[13px]" style={on ? { background: 'color-mix(in oklab, var(--brand-a) 14%, var(--surface-1))', border: '1px solid color-mix(in oklab, var(--brand-a) 45%, transparent)', color: 'var(--text-primary)' } : { background: 'var(--surface-1)', border: '1px solid var(--line)', color: 'var(--text-secondary)' }} onClick={() => set(k, on ? null : 'true')}><Icon name={ic} size={14} />{l}</button>;
          })}
          <select className="chip !py-1.5 text-[13px]" style={sp.get('month') ? { background: 'color-mix(in oklab, var(--brand-a) 14%, var(--surface-1))', border: '1px solid color-mix(in oklab, var(--brand-a) 45%, transparent)', color: 'var(--text-primary)' } : { background: 'var(--surface-1)', border: '1px solid var(--line)', color: 'var(--text-secondary)' }} value={sp.get('month') ?? ''} onChange={(e) => set('month', e.target.value || null)} aria-label="חודש"><option value="">כל החודשים</option>{months.map((m) => <option key={m} value={m}>{new Date(`${m}-15`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric' })}</option>)}</select>
          <select className="chip !py-1.5 text-[13px]" style={{ background: 'var(--surface-1)', border: '1px solid var(--line)', color: 'var(--text-secondary)' }} value={sp.get('direction') ?? ''} onChange={(e) => set('direction', e.target.value || null)}><option value="">חיובים + זיכויים</option><option value="debit">רק חיובים</option><option value="credit">רק זיכויים</option></select>
          <select className="chip !py-1.5 text-[13px]" style={{ background: 'var(--surface-1)', border: '1px solid var(--line)', color: 'var(--text-secondary)' }} value={sp.get('sort') ?? ''} onChange={(e) => set('sort', e.target.value || null)}><option value="">חדשות קודם</option><option value="date_asc">ישנות קודם</option><option value="amount_desc">סכום גבוה קודם</option><option value="amount_asc">סכום נמוך קודם</option></select>
          {(qs || q) && <button className="chip !px-3 !py-1.5 text-[13px]" style={{ background: 'color-mix(in oklab, var(--critical) 12%, transparent)', color: 'var(--critical-ink)' }} onClick={() => { setQ(''); setSp(new URLSearchParams()); }}><Icon name="x" size={14} />נקה</button>}
        </div>
      </div>

      <div className={panel ? 'grid grid-cols-[minmax(0,1fr)_480px] items-start gap-[18px]' : ''}>
        <Card className="!px-2.5 !py-1.5 sm:!px-3">
          {list.loading && !list.data ? <div className="space-y-2 p-2">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-14" />)}</div>
            : !list.data?.items.length ? <Empty icon="list">אין תנועות לסינון הזה</Empty> : (
              <>
                {groups.map(([d, rows]) => (
                  <div key={d}>
                    <div className="flex justify-between px-2 pb-1.5 pt-4 text-[12.5px] font-medium text-muted"><span>{dayLabel(d)}</span><Money value={rows.reduce((s, r) => s + (r.isExcluded ? 0 : r.amount), 0)} /></div>
                    {rows.map((t) => (
                      <TxnLine key={t.id} t={t} selectMode={selectMode} selected={selected.has(t.id)} active={open === t.id}
                        bind={{ ...press(t, () => (selectMode ? toggleSel(t) : setOpen(t.id))), onKeyDown: (e) => e.key === 'Enter' && (selectMode ? toggleSel(t) : setOpen(t.id)) }} />
                    ))}
                  </div>
                ))}
                <div ref={sentinel} className="py-4 text-center text-[12.5px] text-muted">{hasMore ? (list.loading ? 'טוען עוד…' : <button className="btn-ghost text-xs" onClick={() => setShown((n) => n + 100)}>טען עוד</button>) : `סוף הרשימה · ${list.data.total.toLocaleString('he-IL')} תנועות`}</div>
              </>
            )}
        </Card>
        {panel && (
          <aside className="card sticky top-6 flex max-h-[calc(100vh-3rem)] flex-col overflow-hidden !p-0">
            <div className="flex shrink-0 items-center justify-between px-3 pt-2"><TxnNav ids={list.data?.items.map((x) => x.id)} cur={open} onGo={setOpen} /><button className="btn-ghost ms-auto size-8 !p-0" onClick={() => setOpen(null)} aria-label="סגור"><Icon name="x" size={17} /></button></div>
            <div className="min-h-0 flex-1 overflow-auto px-5"><TxnView id={open} onClose={() => setOpen(null)} onOpen={setOpen} onChanged={list.reload} /></div>
          </aside>
        )}
      </div>
      {selectMode && <MarkedBar rows={selected} onClose={endSelect} onDone={() => { endSelect(); list.reload(); }} />}
      {open && !wide && <TxnDrawer id={open} ids={list.data?.items.map((x) => x.id)} onNavigate={setOpen} onClose={() => setOpen(null)} onChanged={list.reload} />}
    </div>
  );
}

/**
 * One row of the transactions list. The review queue uses the same row; there one row can stand for several
 * transactions of one business (`title`, `amount` and `extra` say so).
 */
export function TxnLine({ t, selectMode, selected, active, bind, title, amount, extra, tags = true }: {
  t: TxnRow; selectMode: boolean; selected: boolean; active: boolean; bind: HTMLAttributes<HTMLDivElement>;
  title?: string; amount?: number; extra?: ReactNode; tags?: boolean;
}) {
  return (
    <div role="button" tabIndex={0} aria-pressed={selectMode ? selected : undefined} {...bind}
      className={`grid cursor-pointer grid-cols-[auto_1fr_auto] items-center gap-3 rounded-2xl px-2.5 py-2.5 transition hover:surface-2 [-webkit-touch-callout:none] [@media(hover:none)]:select-none ${t.isExcluded ? 'opacity-55' : ''}`}
      style={active ? { background: 'var(--surface-2)', boxShadow: 'inset 0 0 0 1px color-mix(in oklab, var(--brand-a) 45%, transparent)' } : selected ? { background: 'color-mix(in oklab, var(--brand-a) 10%, transparent)' } : undefined}>
      {selectMode ? <span className="grid size-10 place-items-center"><input type="checkbox" checked={selected} readOnly /></span> : <CategoryIcon id={t.categoryId} size={40} />}
      <div className="min-w-0">
        <div className="truncate text-[14.5px] font-semibold">{title ?? txnTitle(t)}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-muted">
          <CategoryTag id={t.categoryId} />
          {extra}
          <span className="truncate">{t.accountName}</span>
          {tags && <>
            {t.installment && <Badge tone="blue">{t.installment.number}/{t.installment.total}</Badge>}
            {t.kind !== 'purchase' && t.kind !== 'income' && <Badge>{KIND_HE[t.kind]}</Badge>}
            {t.status === 'pending' && <Badge tone="amber">זמנית</Badge>}
            {t.needsReview && extra === undefined && <Badge tone="amber" icon="inbox">לבדיקה</Badge>}
            {t.isFlagged && <Icon name="flag" size={13} style={{ color: 'var(--warning)' }} />}
            {t.links > 0 && <Icon name="link" size={13} aria-label="קישורים" />}
            {t.notes > 0 && <Icon name="note" size={13} aria-label="הערות" />}
            {t.receipts > 0 && <Icon name="receipt" size={13} aria-label="קבלה" />}
            {t.splits > 0 && <Icon name="split" size={13} aria-label="מפוצל" />}
          </>}
        </div>
      </div>
      <div className="text-end">
        <Money value={amount ?? t.amount} currency={t.currency} colored signed pending={t.status === 'pending'} className="text-[15px] font-semibold" />
        {amount === undefined && t.originalCurrency && t.originalCurrency !== t.currency && <div className="text-[11.5px] text-muted"><Money value={t.originalAmount} currency={t.originalCurrency} /></div>}
      </div>
    </div>
  );
}

/** Holding a finger on a row for half a second. Scrolling cancels it, and the tap that ends it does not also open the row. */
export function useLongPress<T>(onLong: (x: T) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const from = useRef({ x: 0, y: 0 });
  const held = useRef(false);
  const cancel = () => { if (timer.current) clearTimeout(timer.current); timer.current = null; };
  useEffect(() => cancel, []);
  return (x: T, onTap: () => void) => ({
    onPointerDown: (e: PointerEvent) => {
      held.current = false;
      cancel();
      if (e.pointerType === 'mouse') return;
      from.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => { timer.current = null; held.current = true; navigator.vibrate?.(15); onLong(x); }, 450);
    },
    onPointerMove: (e: PointerEvent) => { if (timer.current && Math.hypot(e.clientX - from.current.x, e.clientY - from.current.y) > 10) cancel(); },
    onPointerUp: cancel, onPointerCancel: cancel,
    // The phone's own menu would open at the same moment.
    onContextMenu: (e: MouseEvent) => { if (timer.current || held.current) e.preventDefault(); },
    onClick: () => { if (held.current) { held.current = false; return; } onTap(); },
  });
}

/** What was marked: how many and how much. Stays at the bottom of the screen, above the phone's navigation. */
export function MarkedBar({ rows, onClose, onDone, actions }: { rows: Map<string, TxnRow>; onClose: () => void; onDone: () => void; actions?: ReactNode }) {
  const totals = markedTotals(rows.values());
  return (
    <>
      <div className="h-32" />
      <div className="pointer-events-none fixed inset-x-0 bottom-[calc(max(.6rem,env(safe-area-inset-bottom))+3.9rem)] z-20 flex justify-center px-3 lg:bottom-5">
        <div className="ft-in pointer-events-auto w-full max-w-[640px] rounded-2xl border p-3 shadow-2xl" style={{ background: 'var(--surface-1)', borderColor: 'color-mix(in oklab, var(--brand-a) 40%, transparent)' }} role="status">
          <div className="flex items-start justify-between gap-3">
            {!rows.size ? <span className="py-1 text-sm text-secondary">מקישים על תנועות כדי לסמן אותן, וכאן יופיע הסכום</span> : (
              <div className="min-w-0">
                <div className="text-[12.5px] text-secondary">{rows.size === 1 ? 'תנועה אחת סומנה' : `${rows.size} תנועות סומנו`} · סה״כ</div>
                {totals.map((t) => (
                  <div key={t.currency} className="flex flex-wrap items-baseline gap-x-3">
                    <Money value={t.net} currency={t.currency} className="text-[22px] font-bold leading-tight" />
                    {t.out !== 0 && t.in !== 0 && <span className="text-[12.5px] text-muted">חיובים <Money value={t.out} currency={t.currency} /> · זיכויים <Money value={t.in} currency={t.currency} /></span>}
                  </div>
                ))}
              </div>
            )}
            <button className="btn-ghost size-8 shrink-0 !p-0" onClick={onClose} aria-label="סיום סימון"><Icon name="x" size={17} /></button>
          </div>
          {rows.size > 0 && (actions ?? (!MEMBER && <BulkActions ids={[...rows.keys()]} onDone={onDone} />))}
        </div>
      </div>
    </>
  );
}

function BulkActions({ ids, onDone }: { ids: string[]; onDone: () => void }) {
  const [cat, setCat] = useState<string | null>(null);
  const fb = useFeedback();
  const run = async (p: Record<string, unknown>) => {
    const pre = await post<{ preview?: boolean; count: number; token: string; applied?: number; batchId?: string }>('/api/transactions/bulk', { ids, patch: p });
    if (!(await fb.confirm(`ישתנו ${pre.count} תנועות. להמשיך?`))) return;
    const r = await post<{ applied: number; batchId: string }>('/api/transactions/bulk', { ids, patch: p, token: pre.token });
    fb.undoable(`עודכנו ${r.applied} תנועות`, async () => { await post('/api/undo', { batchId: r.batchId }); onDone(); });
    onDone();
  };
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t hairline pt-2">
      <div className="w-40"><CategoryPicker value={cat} onPick={(c) => { setCat(c); void run({ categoryId: c }); }} compact /></div>
      <button className="btn-outline !px-2.5 !py-1.5 text-xs" onClick={() => run({ isReviewed: true })}>נבדק</button>
      <button className="btn-outline !px-2.5 !py-1.5 text-xs" onClick={() => run({ isFlagged: true })} aria-label="סמן בדגל"><Icon name="flag" size={14} /></button>
      <button className="btn-outline !px-2.5 !py-1.5 text-xs" onClick={() => run({ isExcluded: true })}>לא לספור</button>
    </div>
  );
}

function AddManual({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const accounts = useApi<{ id: string; displayName: string; kind: string }[]>(open ? '/api/accounts' : null);
  const [f, setF] = useState({ accountId: '', date: isoDay(), amount: '', description: '', memo: '', categoryId: null as string | null });
  const fb = useFeedback();
  const manual = accounts.data?.filter((a) => ['wallet', 'manual', 'prepaid', 'savings'].includes(a.kind)) ?? [];
  return (
    <>
      <button className="btn-primary" onClick={() => setOpen(true)}><Icon name="plus" size={16} />תנועה ידנית</button>
      <Modal open={open} onClose={() => setOpen(false)} title="תנועה ידנית (ארנק / חשבון ידני / נטען)">
        {accounts.data && manual.length === 0 ? <Empty icon="wallet">אין חשבון ידני. צור ארנק או חשבון ידני במסך החשבונות.</Empty> : (
          <form className="space-y-3" onSubmit={async (e) => { e.preventDefault(); await post('/api/transactions', { accountId: f.accountId, date: f.date, amount: Number(f.amount), description: f.description, memo: f.memo || undefined, categoryId: f.categoryId ?? undefined }); fb.toast('נוסף'); setOpen(false); setF({ ...f, amount: '', description: '', memo: '' }); onDone(); }}>
            <Field label="חשבון"><select className="input" required value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}><option value="" />{manual.map((a) => <option key={a.id} value={a.id}>{a.displayName} ({ACCOUNT_KIND_HE[a.kind]})</option>)}</select></Field>
            <div className="grid grid-cols-2 gap-2"><Field label="תאריך"><input type="date" className="input" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field><Field label="סכום (הוצאה במינוס)"><input className="input" dir="ltr" inputMode="decimal" required value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="-45" /></Field></div>
            <Field label="תיאור"><input className="input" required value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
            <Field label="פרטים נוספים (לא חובה)"><input className="input" value={f.memo} onChange={(e) => setF({ ...f, memo: e.target.value })} /></Field>
            <Field label="קטגוריה"><CategoryPicker value={f.categoryId} onPick={(c) => setF({ ...f, categoryId: c })} direction={Number(f.amount) > 0 ? 'credit' : 'debit'} /></Field>
            <button className="btn-primary w-full">הוסף {f.amount && Number.isFinite(Number(f.amount)) ? ils(Number(f.amount)) : ''}</button>
          </form>
        )}
      </Modal>
    </>
  );
}

