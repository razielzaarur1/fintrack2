import { useMemo, useState, type KeyboardEvent } from 'react';
import { useSearchParams } from 'react-router';
import { post } from '../lib/api.ts';
import { date, LINK_HE } from '../lib/format.ts';
import { useApi, useCategories, useMedia } from '../lib/hooks.ts';
import { Badge, Card, Empty, Money, Spinner } from '../components/ui.tsx';
import { CategoryIcon, CategoryName, CategoryPicker } from '../components/CategoryPicker.tsx';
import { Icon } from '../components/icons.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { TxnDrawer, TxnNav, TxnView, type TxnRow } from '../components/TxnDrawer.tsx';
import { dayLabel, MarkedBar, TxnLine, useLongPress } from './Transactions.tsx';

interface Item { id: string; kind: string; txnId: string | null; data: Record<string, unknown>; date: string | null; amount: number | null; merchant: string | null }
const KIND: Record<string, string> = { link_choice: 'באיזה מהם מדובר?', uncategorized: 'ללא סיווג', income_unclassified: 'הכנסה לא מסווגת', low_confidence: 'ביטחון נמוך', pending_match: 'התאמת זמנית', balance_limit: 'יתרה ומסגרת', pending_old: 'זמנית ישנה', duplicate: 'כפילות' };

const CLASSIFY_KINDS = ['uncategorized', 'income_unclassified', 'low_confidence'];
const ON = { background: 'color-mix(in oklab, var(--brand-a) 14%, var(--surface-1))', border: '1px solid color-mix(in oklab, var(--brand-a) 45%, transparent)', color: 'var(--text-primary)' };
const OFF = { background: 'var(--surface-1)', border: '1px solid var(--line)', color: 'var(--text-secondary)' };
/** What the engine suggests for this transaction; nothing when it only fell back to "no category". */
const suggestionOf = (it: Item | undefined) => (it?.data.categoryId && Number(it.data.confidence ?? 0) > 0 ? String(it.data.categoryId) : null);

/**
 * The review queue is the transactions list, with one difference: the transactions of one business are one row,
 * which opens to show each of them. Nothing is approved by itself: you mark what you checked and approve it together.
 */
export function ReviewPage() {
  const [sp] = useSearchParams();
  const [kind, setKind] = useState<string>(sp.get('kind') ?? '');
  const scan = useApi<{ status: unknown; open: Record<string, number> }>('/api/ai/scan');
  const scanN = Object.values(scan.data?.open ?? {}).reduce((a, b) => a + b, 0);
  const r = useApi<{ counts: Record<string, number>; items: Item[] }>(kind === 'ai_scan' ? null : `/api/review${kind ? `?kind=${kind}` : ''}`);
  const txns = useApi<{ total: number; items: TxnRow[] }>(kind === 'ai_scan' ? null : '/api/transactions?needsReview=true&limit=5000');
  const [open, setOpen] = useState<string | null>(null);
  const [selected, setSelected] = useState<Map<string, TxnRow>>(new Map());
  const [selectMode, setSelectMode] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const wide = useMedia('(min-width: 1280px)');
  const fb = useFeedback();
  const reload = () => { r.reload(); txns.reload(); };

  const items = r.data?.items ?? [];
  const byTxn = useMemo(() => new Map(items.filter((i) => CLASSIFY_KINDS.includes(i.kind) && i.txnId).map((i) => [i.txnId!, i])), [items]);
  const questions = items.filter((i) => !CLASSIFY_KINDS.includes(i.kind));
  // One row per business (and direction), under the day of its latest transaction.
  const days = useMemo(() => {
    const biz = new Map<string, TxnRow[]>();
    for (const t of txns.data?.items ?? []) {
      if (!byTxn.has(t.id)) continue;
      const key = t.merchant ? `${t.merchant}|${Math.sign(t.amount)}` : t.id;
      biz.set(key, [...(biz.get(key) ?? []), t]);
    }
    const m = new Map<string, [string, TxnRow[]][]>();
    for (const [key, g] of biz) { const d = String(g[0]!.date).slice(0, 10); m.set(d, [...(m.get(d) ?? []), [key, g]]); }
    return [...m.entries()];
  }, [txns.data, byTxn]);
  const order = days.flatMap(([, gs]) => gs.flatMap(([, g]) => g.map((t) => t.id)));
  const count = order.length;
  const businesses = days.reduce((a, [, gs]) => a + gs.length, 0);
  const toggle = (rows: TxnRow[]) => setSelected((s) => {
    const n = new Map(s);
    const all = rows.every((t) => n.has(t.id));
    for (const t of rows) if (all) n.delete(t.id); else n.set(t.id, t);
    return n;
  });
  const endSelect = () => { setSelectMode(false); setSelected(new Map()); };
  const press = useLongPress((rows: TxnRow[]) => { if (!selectMode) setSelectMode(true); toggle(rows); });
  const bind = (rows: TxnRow[], onTap: () => void) => ({ ...press(rows, () => (selectMode ? toggle(rows) : onTap())), onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter') (selectMode ? toggle(rows) : onTap()); } });
  const tabs = [{ id: '', label: 'הכל', n: Object.values(r.data?.counts ?? {}).reduce((a, b) => a + b, 0) }, ...Object.entries(r.data?.counts ?? {}).map(([k, n]) => ({ id: k, label: KIND[k] ?? k, n })), ...(scanN ? [{ id: 'ai_scan', label: 'סריקת AI', n: scanN }] : [])];
  const loading = kind !== 'ai_scan' && (!r.data || !txns.data);
  const panel = wide && open;
  const sure = (t: TxnRow) => { const it = byTxn.get(t.id); return suggestionOf(it) ? <span>{Math.round(Number(it!.data.confidence) * 100)}%</span> : null; };
  const kindBadge = (rows: TxnRow[]) => [...new Set(rows.map((t) => byTxn.get(t.id)!.kind))].map((k) => <Badge key={k} tone="amber" icon="inbox">{KIND[k] ?? k}</Badge>);

  return (
    <div>
      <PageTitle sub={!loading && kind !== 'ai_scan' ? <>{count} תנועות ב-{businesses} עסקים{questions.length ? ` · ${questions.length} שאלות` : ''}</> : ' '}
        actions={kind !== 'ai_scan' && <button className={`btn-outline ${selectMode ? 'tint-brand' : ''}`} onClick={() => (selectMode ? endSelect() : setSelectMode(true))}><Icon name="check" size={15} />{selectMode ? 'סיום סימון' : 'סימון ואישור'}</button>}>תור בדיקה</PageTitle>
      <div className="mb-4 flex gap-2 overflow-x-auto pb-1 text-sm">
        {tabs.map((t) => <button key={t.id} className="chip shrink-0 !px-3 !py-1.5 text-[13px]" style={kind === t.id ? ON : OFF} onClick={() => { setKind(t.id); endSelect(); setOpen(null); }}>{t.label} · {t.n}</button>)}
      </div>
      {kind === 'ai_scan' ? <AiScanTab open={scan.data?.open ?? {}} initial={sp.get('scan')} onChanged={scan.reload} /> : loading ? <Spinner /> : !count && !questions.length ? <Empty icon="check">אין מה לבדוק – הכל מסודר</Empty> : (
        <div className={panel ? 'grid grid-cols-[minmax(0,1fr)_480px] items-start gap-[18px]' : ''}>
          <div className="space-y-4">
            {questions.map((it) => (
              <Card key={it.id}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <Badge tone="amber">{KIND[it.kind] ?? it.kind}</Badge>
                    {it.txnId && <button className="ms-2 font-medium hover:underline" onClick={() => setOpen(it.txnId)}>{it.merchant ?? 'תנועה'} · {date(it.date)} · <Money value={it.amount} /></button>}
                  </div>
                  <button className="btn-ghost shrink-0 text-xs" title="מסיר מהתור בלי לשנות את התנועה" onClick={async () => { await post(`/api/review/${it.id}/dismiss`); reload(); }}>לא עכשיו</button>
                </div>
                {it.kind === 'link_choice' && <LinkChoice item={it} onDone={reload} />}
                {it.kind === 'balance_limit' && (
                  <div className="mt-2 text-sm">
                    <p>{String(it.data.question)} <span className="text-muted">({String(it.data.detail)})</span></p>
                    <div className="mt-2 flex gap-2"><button className="btn-primary" onClick={async () => { await post(`/api/review/${it.id}/balance-limit`, { includes: true }); fb.toast('היתרות יוצגו בלי המסגרת'); reload(); }}>כן, להציג יתרה אמיתית</button><button className="btn-outline" onClick={async () => { await post(`/api/review/${it.id}/balance-limit`, { includes: false }); reload(); }}>לא, היתרה נכונה</button></div>
                  </div>
                )}
              </Card>
            ))}
            {count > 0 && (
              <Card className="!px-2.5 !py-1.5 sm:!px-3">
                {days.map(([d, gs]) => (
                  <div key={d}>
                    <div className="flex justify-between px-2 pb-1.5 pt-4 text-[12.5px] font-medium text-muted"><span>{dayLabel(d)}</span><Money value={gs.reduce((s, [, g]) => s + g.reduce((a, t) => a + t.amount, 0), 0)} /></div>
                    {gs.map(([key, g]) => {
                      const t = g[0]!;
                      if (g.length === 1) return <TxnLine key={key} t={t} selectMode={selectMode} selected={selected.has(t.id)} active={open === t.id} bind={bind(g, () => setOpen(t.id))} extra={<>{sure(t)}{kindBadge(g)}</>} />;
                      const isOpen = expanded.has(key);
                      return (
                        <div key={key}>
                          <TxnLine t={t} selectMode={selectMode} selected={g.every((x) => selected.has(x.id))} active={false} tags={false}
                            amount={g.reduce((a, x) => a + x.amount, 0)}
                            bind={bind(g, () => setExpanded((x) => { const n = new Set(x); if (n.has(key)) n.delete(key); else n.add(key); return n; }))}
                            extra={<><Badge tone="blue" icon="layers">{g.length} תנועות</Badge>{kindBadge(g)}<Icon name="chevron" size={13} style={{ transform: isOpen ? 'rotate(-90deg)' : undefined }} /></>} />
                          {isOpen && <div className="ms-5">{g.map((x) => <TxnLine key={x.id} t={x} selectMode={selectMode} selected={selected.has(x.id)} active={open === x.id} bind={bind([x], () => setOpen(x.id))} extra={<><span>{date(String(x.date))}</span>{sure(x)}</>} />)}</div>}
                        </div>
                      );
                    })}
                  </div>
                ))}
                <div className="py-4 text-center text-[12.5px] text-muted">סוף הרשימה · {count} תנועות</div>
              </Card>
            )}
          </div>
          {panel && (
            <aside className="card sticky top-6 flex max-h-[calc(100vh-3rem)] flex-col overflow-hidden !p-0">
              <div className="flex shrink-0 items-center justify-between px-3 pt-2"><TxnNav ids={order} cur={open} onGo={setOpen} /><button className="btn-ghost ms-auto size-8 !p-0" onClick={() => setOpen(null)} aria-label="סגור"><Icon name="x" size={17} /></button></div>
              <div className="min-h-0 flex-1 overflow-auto px-5"><TxnView id={open} onClose={() => setOpen(null)} onOpen={setOpen} onChanged={reload} /></div>
            </aside>
          )}
        </div>
      )}
      {selectMode && <MarkedBar rows={selected} onClose={endSelect} onDone={() => { endSelect(); reload(); }} actions={<ReviewActions rows={selected} byTxn={byTxn} onDone={() => { endSelect(); reload(); }} />} />}
      {open && !wide && <TxnDrawer id={open} ids={order} onNavigate={setOpen} onClose={() => { setOpen(null); reload(); }} onChanged={reload} />}
    </div>
  );
}

/** What to do with everything marked at once. Every change asks first and can be undone. */
function ReviewActions({ rows, byTxn, onDone }: { rows: Map<string, TxnRow>; byTxn: Map<string, Item>; onDone: () => void }) {
  const fb = useFeedback();
  const { byId } = useCategories();
  const [busy, setBusy] = useState(false);
  const ids = [...rows.keys()];
  const withSuggestion = ids.filter((id) => suggestionOf(byTxn.get(id)));
  const apply = async (parts: { ids: string[]; patch: Record<string, unknown> }[], question: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const pre = await Promise.all(parts.map((p) => post<{ count: number; token: string }>('/api/transactions/bulk', p)));
      if (!(await fb.confirm(question))) return;
      const batches: string[] = [];
      for (const [i, p] of parts.entries()) batches.push((await post<{ batchId: string }>('/api/transactions/bulk', { ...p, token: pre[i]!.token })).batchId);
      fb.undoable(`עודכנו ${pre.reduce((a, x) => a + x.count, 0)} תנועות`, async () => { for (const b of batches) await post('/api/undo', { batchId: b }); onDone(); });
      onDone();
    } finally { setBusy(false); }
  };
  const acceptSuggestions = () => {
    const by = new Map<string, string[]>();
    for (const id of withSuggestion) { const c = suggestionOf(byTxn.get(id))!; by.set(c, [...(by.get(c) ?? []), id]); }
    void apply([...by].map(([categoryId, list]) => ({ ids: list, patch: { categoryId } })),
      `${withSuggestion.length} תנועות יקבלו כל אחת את הקטגוריה שהוצעה לה${withSuggestion.length < ids.length ? ` (${ids.length - withSuggestion.length} בלי הצעה יישארו בתור)` : ''}. להמשיך?`);
  };
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t hairline pt-2">
      <button className="btn-primary !px-2.5 !py-1.5 text-xs" disabled={busy || !withSuggestion.length} onClick={acceptSuggestions}><Icon name="check" size={14} />אשר הצעה{withSuggestion.length ? ` (${withSuggestion.length})` : ''}</button>
      <div className="w-40"><CategoryPicker value={null} compact onPick={(c) => void apply([{ ids, patch: { categoryId: c } }], `${ids.length} תנועות יסווגו ל"${byId.get(c)?.name ?? 'הקטגוריה שנבחרה'}". להמשיך?`)} /></div>
      <button className="btn-outline !px-2.5 !py-1.5 text-xs" disabled={busy} title="הסיווג הנוכחי נשאר, והתנועות יוצאות מהתור" onClick={() => void apply([{ ids, patch: { isReviewed: true } }], `${ids.length} תנועות יסומנו כנבדקו עם הסיווג שיש להן עכשיו. להמשיך?`)}>נבדק</button>
      <button className="btn-ghost !px-2.5 !py-1.5 text-xs" disabled={busy} title="יוצאות מהתור בלי שינוי" onClick={async () => { for (const id of ids) { const it = byTxn.get(id); if (it) await post(`/api/review/${it.id}/dismiss`); } onDone(); }}>לא עכשיו</button>
    </div>
  );
}

function LinkChoice({ item, onDone }: { item: Item; onDone: () => void }) {
  const d = item.data as { type: string; explanation: string; alternatives: { label: string; score: number; parts: { name: string; detail: string }[] }[] };
  const fb = useFeedback();
  return (
    <div className="mt-2 text-sm">
      <p className="mb-2"><b>{LINK_HE[d.type]}</b>: {d.explanation}</p>
      <div className="grid gap-2 md:grid-cols-2">
        {d.alternatives.map((a, i) => (
          <div key={i} className="rounded-xl p-3 border hairline">
            <div className="font-medium">{a.label}</div>
            <ul className="my-1 text-xs text-muted">{a.parts.map((p, j) => <li key={j}>{p.name}: {p.detail}</li>)}</ul>
            <button className="btn-primary text-xs" onClick={async () => { await post(`/api/review/${item.id}/link-choice`, { choice: i }); fb.toast('קושר'); onDone(); }}>זה המתאים</button>
          </div>
        ))}
      </div>
      <button className="btn-ghost mt-2 text-xs" onClick={async () => { await post(`/api/review/${item.id}/link-choice`, { choice: null }); onDone(); }}>אף אחד מהם</button>
    </div>
  );
}

const SCAN_KIND_HE: Record<string, string> = { ai_gap: 'חריג: פער גדול מה-AI', manual_mismatch: 'ידני שלא מתאים', changed: 'הסיווג השתנה', newly_classified: 'היו בלי סיווג – סווגו', ai_boosted: 'AI חיזק', ai_disagrees: 'AI חולק', still_unclassified: 'עדיין בלי סיווג' };
const SCAN_KIND_HELP: Record<string, string> = {
  ai_gap: 'Gemini בטוח לפחות ב-60% בקטגוריה אחת, והסיווג הסופי הוא אחר. זה לא רגיל, ולכן כדאי לבדוק כל אחת.',
  manual_mismatch: 'סיווגת אותן ידנית, ו-Gemini בטוח שזו קטגוריה אחרת. שום דבר לא שונה – רק התראה. אפשר לאשר את ההצעה או להשאיר.',
  changed: 'אחרי השקלול עם דעת ה-AI הקטגוריה השתנתה. אפשר להשאיר או להחזיר לקודמת.',
  newly_classified: 'תנועות שהיו בלי סיווג וקיבלו קטגוריה.',
  ai_boosted: 'AI הסכים עם הסיווג הקיים והציון עלה.',
  ai_disagrees: 'AI חושב אחרת, אבל שאר הראיות חזקות יותר – הסיווג נשאר.',
  still_unclassified: 'גם עם AI אין מספיק ביטחון.',
};
interface ScanRow { id: number; txn_id: string; kind: string; before_category: string | null; before_source: string | null; after_category: string | null; after_conf: number | null; ai_top: string | null; ai_p: number | null; date: string; amount: number; merchant: string | null; current_category: string | null; candidates: { categoryId: string; p: number }[] | null; reason: string | null }

/** Results of the full-history AI scan, split by what happened. */
function AiScanTab({ open, initial, onChanged }: { open: Record<string, number>; initial: string | null; onChanged: () => void }) {
  const order = ['ai_gap', 'manual_mismatch', 'changed', 'newly_classified', 'ai_disagrees', 'ai_boosted', 'still_unclassified'].filter((k) => open[k]);
  const [k, setK] = useState<string>(initial && open[initial] ? initial : order[0] ?? 'manual_mismatch');
  const rows = useApi<ScanRow[]>(`/api/ai/scan/results?kind=${k}`);
  const [txn, setTxn] = useState<string | null>(null);
  const fb = useFeedback();
  const act = async (r: ScanRow, action: 'accept_ai' | 'revert' | 'keep') => { await post(`/api/ai/scan/results/${r.id}`, { action }); fb.toast(action === 'accept_ai' ? 'הוחלה הצעת ה-AI (נשמר כסיווג ידני)' : action === 'revert' ? 'הוחזר לקטגוריה הקודמת' : 'נשאר כמו שהוא'); onChanged(); };
  if (!order.length) return <Empty icon="check">אין תוצאות פתוחות מהסריקה</Empty>;
  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-1.5">{order.map((x) => <button key={x} className="chip !px-3 !py-1.5 text-[13px]" style={x === k ? { background: `color-mix(in oklab, ${x === 'ai_gap' ? 'var(--critical)' : 'var(--brand-a)'} 16%, var(--surface-1))`, border: `1px solid color-mix(in oklab, ${x === 'ai_gap' ? 'var(--critical)' : 'var(--brand-a)'} 45%, transparent)` } : { background: 'var(--surface-1)', border: x === 'ai_gap' ? '1px solid color-mix(in oklab, var(--critical) 45%, transparent)' : '1px solid var(--line)' }} onClick={() => setK(x)}>{x === 'ai_gap' && <Icon name="alert" size={13} />}{SCAN_KIND_HE[x]} · {open[x]}</button>)}</div>
      <p className="mb-3 text-[13px] text-muted">{SCAN_KIND_HELP[k]}</p>
      {!rows.data ? <Spinner /> : !rows.data.length ? <Empty icon="check">אין פריטים</Empty> : (
        <div className="space-y-2">{rows.data.map((r) => (
          <Card key={r.id}>
            <div className="flex flex-wrap items-start gap-3">
              <CategoryIcon id={r.current_category} size={38} />
              <button className="min-w-0 flex-1 text-start" onClick={() => setTxn(r.txn_id)}>
                <div className="truncate font-semibold hover:underline">{r.merchant ?? 'תנועה'}</div>
                <div className="text-xs text-muted">{date(r.date)} · <Money value={r.amount} /></div>
              </button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[13px]">
              <span className="text-muted">{r.before_source === 'manual' ? 'הסיווג שלך:' : 'לפני:'}</span><CategoryName id={r.before_category} />
              {r.kind !== 'manual_mismatch' && r.after_category !== r.before_category && <><span className="text-muted">← אחרי:</span><CategoryName id={r.after_category} /></>}
            </div>
            {r.candidates && r.candidates.length > 0 && (
              <div className="mt-2 rounded-xl surface-2 p-2.5 text-[12.5px]">
                <div className="mb-1 text-muted">דעת Gemini (הסתברויות){r.reason ? ` – ${r.reason}` : ''}</div>
                {r.candidates.map((c) => (
                  <div key={c.categoryId} className="flex items-center gap-2 py-0.5"><span className="min-w-0 flex-1 truncate"><CategoryName id={c.categoryId} /></span><span className="h-1.5 w-24 overflow-hidden rounded-full surface-3"><span className="block h-full rounded-full" style={{ width: `${Math.round(c.p * 100)}%`, background: 'var(--brand-a)' }} /></span><span className="num w-10 text-end">{Math.round(c.p * 100)}%</span></div>
                ))}
              </div>
            )}
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {r.ai_top && r.ai_top !== r.current_category && <button className="btn-primary !py-1.5 text-xs" onClick={() => act(r, 'accept_ai')}><Icon name="check" size={14} />קבל את הצעת ה-AI</button>}
              {['ai_gap', 'changed', 'newly_classified'].includes(r.kind) && r.before_category && r.before_category !== r.current_category && <button className="btn-outline !py-1.5 text-xs" onClick={() => act(r, 'revert')}><Icon name="undo" size={14} />החזר לקודם</button>}
              <button className="btn-ghost !py-1.5 text-xs" onClick={() => act(r, 'keep')}>{r.kind === 'manual_mismatch' ? 'הסיווג שלי נכון' : 'השאר'}</button>
              <button className="btn-ghost !py-1.5 text-xs" onClick={() => setTxn(r.txn_id)}>פרטים</button>
            </div>
          </Card>
        ))}</div>
      )}
      {txn && <TxnDrawer id={txn} onClose={() => setTxn(null)} />}
    </div>
  );
}
