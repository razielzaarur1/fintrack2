/**
 * The transaction drawer – ONE component for the site (side panel / overlay), the phone (full sheet)
 * and the Telegram Mini App (full page). Data access goes through a TxnClient so the Mini App can use
 * its own initData-authenticated endpoints. Every capability is here; the Mini App only lacks
 * permanent delete and raw bank data (security plan §14.4).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, del, get, patch, post, put, withConfirm } from '../lib/api.ts';
import { date, dateTime, ils, KIND_HE, LINK_HE, SOURCE_HE } from '../lib/format.ts';
import { useCategories } from '../lib/hooks.ts';
import { MEMBER } from '../lib/mode.ts';
import { seen, useSeen } from '../lib/seen.ts';
import { Avatar, Badge, Empty, Field, Kv, Money, Spinner, Tabs, toneStyle, overlay, useEsc, type Tone } from './ui.tsx';
import { Icon, type IconName } from './icons.tsx';
import { CategoryIcon, CategoryName, CategoryPicker } from './CategoryPicker.tsx';
import { useFeedback } from './feedback.tsx';

// ── types ─────────────────────────────────────────────────────────────────────────────

export interface TxnRow {
  id: string; accountName: string; accountKind?: string; date: string; postedDate: string | null; amount: number; currency: string; originalAmount: number | null; originalCurrency: string | null;
  status: string; kind: string; categoryId: string | null; categorySource: string; confidence: number | null; isReviewed: boolean; isFlagged: boolean; isExcluded: boolean;
  installment: { number: number; total: number } | null; merchant: string | null; description: string | null; userDescription: string | null; notes: number; links: number; splits: number; receipts: number; needsReview: boolean;
}

export interface LinkedTxn { id: string; date: string; amount: number; merchant: string | null; accountName: string; categoryId: string | null }
export interface LinkedStatement { chargeDate: string; accountName: string; itemsTotal: number; itemsCount: number; difference: number | null; bankTxn: LinkedTxn | null; items: LinkedTxn[] }

export interface Detail {
  linkGroup?: (LinkedTxn & { counted: boolean })[];
  id: string; accountName: string; txnDate: string; postedDate: string | null; effectiveDate: string | null; amount: number; currency: string; originalAmount: number | null; originalCurrency: string | null;
  fx: { applied: number | null; reference: number | null; spreadPct: number | null; costIls: number | null } | null; status: string; kind: string; kindSource: string;
  merchant: string | null; description: string | null; memo: string | null; sector: string | null; userDescription: string | null; categoryId: string | null; categorySource: string; confidence: number | null;
  isReviewed: boolean; isFlagged: boolean; isExcluded: boolean; excludedReason: string | null; installment: { number: number; total: number; planId: string | null } | null; tripId: string | null;
  classification: { decidedBy: string; stage: string; engine: string; at: string; normalized?: { clean: string; signature: string | null; brand: string | null; removed: string[]; isGeneric: boolean }; evidence?: { source: string; categoryId: string; score: number; detail: string; data?: { weight?: number; p?: number } }[]; undecided?: number; thresholds?: { auto: number; suggest: number; margin: number }; combined?: { categoryId: string; score: number }[]; runnerUp?: { categoryId: string; score: number; whyLost: string } | null; rejected?: { categoryId: string; source: string; reason: string }[]; notes?: string[]; salary?: { isSalary: boolean; reason: string } } | null;
  aiOpinion?: { candidates: { categoryId: string; p: number }[]; reason: string | null; model: string | null; at: string } | null;
  today?: (NonNullable<Detail['classification']> & { categoryId: string }) | null;
  chargedIn?: LinkedStatement | null;
  links: { other?: LinkedTxn | null; statement?: LinkedStatement | null; id: string; type: string; direction: 'out' | 'in'; otherTxnId: string | null; statementId: string | null; status: string; source: string; confidence: number | null; reason: { explanation?: string; checks?: string[]; chosen?: { label: string; score: number; parts: { name: string; value: number; detail: string }[] } | null; alternatives?: { label: string; score: number }[]; note?: string } }[];
  ledger: { entryDate: string; monthKey: string; amount: number; bucket: string; categoryId: string | null; isFixed: boolean; isSavings: boolean; reason: string }[];
  splits: { id: string; amount: number; categoryId: string | null; note: string | null }[];
  amortization: { month: string; amount: number }[] | null;
  notes: { id: string; body: string | null; createdAt: string }[];
  receipts: { id: string; fileName: string; mime: string; status: string; isLink: boolean }[];
  history: { ts: string; actor: string; actorName: string | null; action: string; before: unknown; after: unknown }[];
  raw?: unknown;
}

interface Receipt { id: string; file_name: string; mime: string; status: string; url: string; link: string | null; extracted: { merchant?: string; date?: string; total?: number; currency?: string; items?: { name: string; amount: number; categoryId?: string }[] } | null }
interface Trip { id: string; name: string; start_date: string; end_date: string }
type CatResult = { ruleProposal?: { categoryId: string; count: number } | null; similar?: { count: number; token: string } | null };

export interface TxnClient {
  kind: 'web' | 'tma' | 'member';
  get: (id: string) => Promise<Detail>;
  setCategory: (id: string, body: { categoryId: string; similar?: 'preview' | 'apply'; similarToken?: string }) => Promise<CatResult>;
  update: (id: string, body: Record<string, unknown>) => Promise<unknown>;
  rule: (id: string, categoryId: string) => Promise<unknown>;
  splits: (id: string, splits: { amount: number; categoryId: string | null; note: string | null }[]) => Promise<unknown>;
  amortization: (id: string, entries: { month: string; amount: number }[] | null) => Promise<unknown>;
  addNote: (id: string, body: string) => Promise<unknown>;
  deleteNote: (id: string, noteId: string) => Promise<unknown>;
  decideLink: (id: string, linkId: string, decision: 'confirmed' | 'rejected') => Promise<unknown>;
  createLink: (id: string, type: string, otherId: string) => Promise<unknown>;
  candidates: (id: string, q: string) => Promise<TxnRow[]>;
  similar: (id: string) => Promise<TxnRow[]>;
  uploadReceipt: (id: string, file: File) => Promise<unknown>;
  addReceiptLink: (id: string, text: string) => Promise<unknown>;
  receipt: (id: string, rid: string) => Promise<Receipt>;
  trips: () => Promise<Trip[]>;
  voidTxn: (id: string, reason: string) => Promise<unknown>;
  hardDelete?: (id: string, ask: (m: string) => Promise<string | null>) => Promise<unknown>;
  showRaw: boolean;
}

export const webClient: TxnClient = {
  kind: MEMBER ? 'member' : 'web',
  get: (id) => get<Detail>(`/api/transactions/${id}`),
  setCategory: (id, body) => put<CatResult>(`/api/transactions/${id}/category`, body),
  update: (id, body) => patch(`/api/transactions/${id}`, body),
  rule: (id, categoryId) => post(`/api/transactions/${id}/rule`, { categoryId }),
  splits: (id, splits) => put(`/api/transactions/${id}/splits`, { splits }),
  amortization: (id, entries) => put(`/api/transactions/${id}/amortization`, { entries }),
  addNote: (id, body) => post(`/api/transactions/${id}/notes`, { body }),
  deleteNote: (id, noteId) => del(MEMBER ? `/api/transactions/${id}/notes/${noteId}` : `/api/notes/${noteId}`),
  decideLink: (_id, linkId, decision) => patch(`/api/links/${linkId}`, { decision }),
  createLink: (id, type, otherId) => post('/api/links', { type, aId: id, bId: otherId }),
  candidates: async (id, q) => (await get<{ items: TxnRow[] }>(`/api/transactions?q=${encodeURIComponent(q)}&limit=20`)).items.filter((t) => t.id !== id),
  similar: async (id) => (await get<{ items: TxnRow[] }>(`/api/transactions?similarTo=${id}&limit=50`)).items,
  uploadReceipt: (id, file) => { const fd = new FormData(); fd.append('txnId', id); fd.append('file', file); return api('/api/receipts', { method: 'POST', body: fd }); },
  addReceiptLink: (id, text) => post('/api/receipts/link', { txnId: id, text }),
  receipt: async (id, rid) => { seen('receipt', { txnId: id }); const [r, u] = await Promise.all([get<Omit<Receipt, 'url'>>(`/api/receipts/${rid}`), get<{ url: string }>(`/api/receipts/${rid}/url`)]); return { ...r, url: u.url }; },
  trips: () => get<Trip[]>('/api/trips'),
  voidTxn: (id, reason) => post(`/api/transactions/${id}/void`, { reason }),
  hardDelete: MEMBER ? undefined : (id, ask) => withConfirm('hard_delete', { txnId: id }, (c) => del(`/api/transactions/${id}`, c), ask),
  showRaw: !MEMBER,
};

// ── helpers ───────────────────────────────────────────────────────────────────────────

const EVIDENCE_HE: Record<string, string> = { history: 'היסטוריה שלך', history_amount: 'טווח סכום', directory: 'מאגר עסקים', sector: 'קטגוריית כרטיס', similar: 'עסק דומה', recurring: 'חיוב קבוע', ai: 'AI (Gemini)', refund_purchases: 'קניות באותו עסק', salary: 'זיהוי משכורת' };
const STAGES: [string, string][] = [['manual', 'סיווג ידני שלך'], ['link', 'קישור לתנועה אחרת'], ['structural', 'סוג תנועה טכני'], ['rule', 'כלל שהגדרת'], ['evidence', 'שקלול ראיות (כולל AI)'], ['default', 'ברירת מחדל']];
const STAGE_SKIP: Record<string, string> = { manual: 'לא סווגה ידנית', link: 'אין קישור שקובע קטגוריה', structural: 'לא העברה / חיוב כרטיס', rule: 'אין כלל שמתאים', evidence: 'הנקודות לא הספיקו', default: '' };
const sourceTone = (s: string): Tone => (s === 'manual' ? 'green' : s === 'ai' ? 'violet' : s === 'default' ? 'amber' : 'slate');
export const txnTitle = (t: { userDescription: string | null; merchant: string | null; description: string | null }) => t.userDescription ?? t.merchant ?? t.description ?? 'תנועה';

function useDetail(client: TxnClient, id: string) {
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => { let live = true; client.get(id).then((x) => live && (setD(x), setErr(null))).catch((e: Error) => live && setErr(e.message)); return () => { live = false; }; }, [client, id, n]);
  useEffect(() => { setD(null); }, [id]);
  return { d, err, reload: useCallback(() => setN((x) => x + 1), []) };
}

function Section({ title, children, actions }: { title: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return <div className="mb-4"><div className="mb-2 flex items-center justify-between"><h4 className="text-[12.5px] font-semibold text-muted">{title}</h4>{actions}</div>{children}</div>;
}

function ActionChip({ on, icon, label, onClick, tone = 'green' }: { on: boolean; icon: IconName; label: string; onClick: () => void; tone?: Tone }) {
  return <button type="button" onClick={onClick} aria-pressed={on} className="chip !px-3 !py-1 text-[12.5px] transition" style={on ? toneStyle(tone) : toneStyle('slate')}><Icon name={on ? 'check' : icon} size={14} strokeWidth={2.2} />{label}</button>;
}

// ── the view ──────────────────────────────────────────────────────────────────────────

type TabId = 'details' | 'why' | 'links' | 'ledger' | 'similar' | 'split' | 'notes' | 'receipts' | 'history' | 'advanced';

export function TxnView({ id, client = webClient, onClose, onOpen, onChanged, layout = 'sheet' }: { id: string; client?: TxnClient; onClose?: () => void; onOpen?: (id: string) => void; onChanged?: () => void; layout?: 'sheet' | 'panel' | 'page' }) {
  const { d: t, err, reload: reloadDetail } = useDetail(client, id);
  useSeen('txn', { txnId: id });
  const [tab, setTab] = useState<TabId>('details');
  const [splitSeed, setSplitSeed] = useState<{ amount: string; categoryId: string | null; note: string }[] | null>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const fb = useFeedback();
  const { byId } = useCategories();
  const reload = useCallback(() => { reloadDetail(); onChanged?.(); }, [reloadDetail, onChanged]);

  const setCategory = async (categoryId: string) => {
    const r = await client.setCategory(id, { categoryId, similar: 'preview' });
    reload();
    fb.toast('הקטגוריה עודכנה (נלמד)');
    if (r.similar && r.similar.count > 0 && (await fb.confirm(`נמצאו עוד ${r.similar.count} תנועות של אותו עסק שלא סווגו ידנית. להחיל עליהן את אותה קטגוריה?`))) {
      await client.setCategory(id, { categoryId, similar: 'apply', similarToken: r.similar.token });
      fb.toast(`הוחל על ${r.similar.count} תנועות`);
      reload();
    }
    if (r.ruleProposal && (await fb.confirm(`סיווגת את העסק הזה ${r.ruleProposal.count} פעמים באותה קטגוריה. ליצור כלל קבוע?`))) {
      await client.rule(id, categoryId);
      fb.toast('נוצר כלל');
    }
  };
  const update = async (body: Record<string, unknown>) => { await client.update(id, body); reload(); fb.toast('נשמר'); };
  const offerCategory = async (categoryId: string) => {
    const name = byId.get(categoryId)?.name;
    if (!name || !(await fb.confirm(`לשנות את הקטגוריה ל"${name}"?`))) return;
    await setCategory(categoryId);
  };

  if (err) return <Empty icon="alert">{err}</Empty>;
  if (!t) return <Spinner />;
  const fx = t.originalCurrency && t.originalCurrency !== t.currency;
  const tabs: { id: TabId; label: string }[] = [
    { id: 'details', label: 'פרטים' }, { id: 'why', label: 'למה הקטגוריה' }, { id: 'links', label: `קישורים${t.links.length ? ` · ${t.links.length}` : ''}` },
    { id: 'ledger', label: 'איך נספר' }, { id: 'similar', label: 'דומות' }, { id: 'split', label: `פיצול${t.splits.length ? ` · ${t.splits.length}` : ''}` },
    { id: 'notes', label: `הערות${t.notes.length ? ` · ${t.notes.length}` : ''}` }, { id: 'receipts', label: `קבלות${t.receipts.length ? ` · ${t.receipts.length}` : ''}` },
    { id: 'history', label: 'היסטוריה' }, { id: 'advanced', label: 'מתקדם' },
  ];
  const headPad = layout === 'page' ? 'px-4' : 'px-5';

  return (
    <div className={layout === 'panel' ? 'flex h-full flex-col' : ''}>
      <div className={`${headPad} -mx-5 border-b hairline pb-4 pt-1 ${layout === 'page' ? 'mx-0 rounded-[22px] border bg-[var(--surface-1)] pt-4 shadow-[var(--shadow)]' : ''}`} style={{ background: layout === 'page' ? undefined : 'radial-gradient(400px 160px at 100% 0%, color-mix(in oklab, var(--s1) 16%, transparent), transparent 70%)' }}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[12.5px] text-muted">{date(t.txnDate)} · {t.accountName}{t.postedDate && t.postedDate !== t.txnDate ? ` · חיוב ב-${date(t.postedDate)}` : ''}</div>
            <div className="mt-0.5 truncate text-[21px] font-bold">{txnTitle(t)}</div>
            {t.userDescription && t.merchant && <div className="truncate text-[12.5px] text-muted">{t.merchant}</div>}
          </div>
          <div className="shrink-0 text-end">
            <Money value={t.amount} currency={t.currency} colored signed pending={t.status === 'pending'} className="text-[26px] font-bold" />
            {fx && <div className="text-[12.5px] text-muted"><Money value={t.originalAmount} currency={t.originalCurrency!} /></div>}
          </div>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Badge>{KIND_HE[t.kind]}</Badge>
          {t.status === 'pending' && <Badge tone="amber" icon="history">זמנית</Badge>}
          {t.status === 'voided' && <Badge tone="red" icon="x">מבוטלת</Badge>}
          {t.installment && <Badge tone="blue">תשלום {t.installment.number}/{t.installment.total}</Badge>}
          {fx && t.fx?.spreadPct !== null && t.fx?.spreadPct !== undefined && <Badge tone={t.fx.spreadPct > 4 ? 'amber' : 'slate'} icon="globe">מרווח המרה {t.fx.spreadPct.toFixed(1)}%</Badge>}
          {t.amortization && <Badge tone="violet" icon="layers">פרוסה</Badge>}
          {t.splits.length > 0 && <Badge tone="violet" icon="split">מפוצלת</Badge>}
        </div>
        <div ref={pickerRef} className="mt-3 flex items-center gap-2">
          <div className="min-w-0 flex-1"><CategoryPicker value={t.categoryId} onPick={setCategory} direction={t.amount < 0 ? 'debit' : 'credit'} /></div>
          <Badge tone={sourceTone(t.categorySource)}>{SOURCE_HE[t.categorySource]}{t.confidence !== null && t.categorySource !== 'manual' ? ` · ${Math.round(t.confidence * 100)}%` : ''}</Badge>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <ActionChip on={t.isReviewed} icon="eye" label={t.isReviewed ? 'נבדק' : 'סמן כנבדק'} onClick={() => update({ isReviewed: !t.isReviewed })} />
          <ActionChip on={t.isFlagged} icon="flag" label={t.isFlagged ? 'מסומנת' : 'סמן לחזור אליה'} tone="amber" onClick={() => update({ isFlagged: !t.isFlagged })} />
          <ActionChip on={t.isExcluded} icon="x" label={t.isExcluded ? 'לא נספרת בסטטיסטיקה' : 'אל תספור'} tone="red" onClick={async () => { if (t.isExcluded) return update({ isExcluded: false, excludedReason: null }); const reason = await fb.ask('למה לא לספור? (לא חובה)', { placeholder: 'למשל: החזר מחבר' }); if (reason === null) return; await update({ isExcluded: true, excludedReason: reason || 'ידני' }); }} />
          {t.isExcluded && t.excludedReason && <span className="self-center text-[12px] text-muted">({t.excludedReason})</span>}
        </div>
      </div>

      <div className={layout === 'panel' ? 'flex min-h-0 flex-1 flex-col' : ''}>
        <Tabs<TabId> value={tab} onChange={setTab} tabs={tabs} dense className={`mt-1 ${layout === 'page' ? '' : '-mx-5 px-3'}`} />
        <div className={layout === 'panel' ? 'min-h-0 flex-1 overflow-auto pb-5' : 'pb-4'}>
          {tab === 'details' && <DetailsTab t={t} client={client} update={update} />}
          {tab === 'why' && <WhyTab t={t} client={client} reload={reload} pick={offerCategory} onFix={() => pickerRef.current?.querySelector('button')?.click()} onRule={async () => { if (!t.categoryId) return; await client.rule(id, t.categoryId); fb.toast('נוצר כלל קבוע לעסק הזה'); }} />}
          {tab === 'links' && <LinksTab t={t} client={client} reload={reload} onOpen={onOpen} />}
          {tab === 'ledger' && <LedgerTab t={t} />}
          {tab === 'similar' && <SimilarTab t={t} client={client} onOpen={onOpen} applyAll={async () => { if (t.categoryId) await setCategory(t.categoryId); }} />}
          {tab === 'split' && <SplitTab key={splitSeed ? 'seed' : 'own'} t={t} client={client} reload={reload} seed={splitSeed} />}
          {tab === 'notes' && <NotesTab t={t} client={client} reload={reload} />}
          {tab === 'receipts' && <ReceiptsTab t={t} client={client} reload={reload} onSplit={(rows) => { setSplitSeed(rows); setTab('split'); }} />}
          {tab === 'history' && <HistoryTab t={t} />}
          {tab === 'advanced' && <AdvancedTab t={t} client={client} reload={reload} onClose={onClose} />}
        </div>
      </div>
    </div>
  );
}

function DetailsTab({ t, client, update }: { t: Detail; client: TxnClient; update: (b: Record<string, unknown>) => Promise<void> }) {
  const [desc, setDesc] = useState(t.userDescription ?? '');
  const [trips, setTrips] = useState<Trip[] | null>(null);
  useEffect(() => { void client.trips().then(setTrips).catch(() => setTrips([])); }, [client]);
  const fx = t.originalCurrency && t.originalCurrency !== t.currency;
  return (
    <div className="space-y-5 text-sm">
      <Kv rows={[
        ['בית עסק', t.merchant ?? '—'],
        ['תיאור', t.description ?? '—'],
        ...(t.memo ? [['פרטים', t.memo] as [ReactNode, ReactNode]] : []),
        ...(t.sector ? [['קטגוריית הכרטיס', t.sector] as [ReactNode, ReactNode]] : []),
        ['סוג', <>{KIND_HE[t.kind]} <span className="text-xs text-muted">({t.kindSource === 'manual' ? 'נקבע ידנית' : 'זוהה אוטומטית'})</span></>],
        ['סטטוס', t.status === 'pending' ? 'זמנית – עוד לא נקלטה סופית' : t.status === 'voided' ? 'מבוטלת' : 'סופית'],
        ['תאריך עסקה', date(t.txnDate)],
        ['תאריך חיוב', date(t.postedDate)],
        ...(t.installment ? [['תשלומים', `תשלום ${t.installment.number} מתוך ${t.installment.total}`] as [ReactNode, ReactNode]] : []),
      ]} />
      {fx && t.fx && (
        <div className="card-flat">
          <div className="mb-2 flex items-center gap-1.5 text-[12.5px] font-semibold text-muted"><Icon name="globe" size={14} />מטבע זר</div>
          <Kv rows={[
            ['סכום מקורי', <Money value={t.originalAmount} currency={t.originalCurrency!} />],
            ['שער בפועל', t.fx.applied?.toFixed(4) ?? '—'],
            ['שער יציג', t.fx.reference?.toFixed(4) ?? '—'],
            ['מרווח', t.fx.spreadPct !== null ? `${t.fx.spreadPct.toFixed(2)}% (~${ils(t.fx.costIls)})` : '—'],
          ]} />
          <p className="mt-2 text-xs text-muted">הסכום כולו נספר בקטגוריית הקנייה. עלות ההמרה מוצגת כמידע בלבד.</p>
        </div>
      )}
      <Field label="תיאור שלי" help="נשמר ביציאה מהשדה או ב-Enter"><div className="flex gap-2"><input className="input" value={desc} onChange={(e) => setDesc(e.target.value)} onBlur={() => { if ((desc || null) !== t.userDescription) void update({ userDescription: desc || null }); }} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} placeholder="שם שיוצג במקום שם העסק" />{(desc || null) !== t.userDescription && <button className="btn-primary" onMouseDown={(e) => e.preventDefault()} onClick={() => update({ userDescription: desc || null })}>שמור</button>}</div></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="תאריך אפקטיבי (לאיזה חודש לשייך)" help="ריק = לפי תאריך העסקה/החיוב"><div className="flex gap-2"><input type="date" className="input" defaultValue={t.effectiveDate ?? ''} onBlur={(e) => { const v = e.target.value || null; if (v !== t.effectiveDate) void update({ effectiveDate: v }); }} />{t.effectiveDate && <button className="btn-ghost" onClick={() => update({ effectiveDate: null })} aria-label="נקה"><Icon name="x" size={16} /></button>}</div></Field>
        <Field label="טיול"><select className="input" value={t.tripId ?? ''} onChange={(e) => update({ tripId: e.target.value || null })}><option value="">ללא</option>{trips?.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
      </div>
      <Field label="סוג תנועה (שנה רק אם זוהה שגוי)">
        <select className="input" value={t.kind} onChange={(e) => update({ kind: e.target.value })}>{Object.entries(KIND_HE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
      </Field>
      {client.showRaw && t.raw !== undefined && <details><summary className="flex cursor-pointer items-center gap-1 text-xs text-muted"><Icon name="code" size={14} />נתונים גולמיים מהבנק</summary><pre className="mt-2 max-h-72 overflow-auto rounded-xl border hairline surface-2 p-3 text-xs" dir="ltr">{JSON.stringify(t.raw, null, 2)}</pre></details>}
    </div>
  );
}

/** Rounds exact shares to whole points that add up to exactly `total` (largest remainder). */
function wholePoints(exact: number[], total: number): number[] {
  const out = exact.map((x) => Math.floor(x));
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]);
  let left = total - out.reduce((a, b) => a + b, 0);
  for (let k = 0; left > 0 && order.length; k++, left--) out[order[k % order.length]![1]]!++;
  return out;
}

const CAND_COLORS = ['var(--brand-a)', 'var(--s4)', 'var(--s3)', 'var(--s7)', 'var(--s2)', 'var(--s8)'];

type Trace = NonNullable<Detail['classification']>;

type PickCategory = (categoryId: string) => void;

/** In "why this category", tapping a category's row offers to switch to it. The current one is not tappable. */
function tapTo(pick: PickCategory, current: string | null, categoryId: string) {
  if (categoryId === current) return { className: '' };
  return {
    className: 'cursor-pointer rounded-lg hover:surface-2', role: 'button', tabIndex: 0, onClick: () => pick(categoryId),
    onKeyDown: (e: { key: string; preventDefault(): void }) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(categoryId); } },
  };
}

/** The 100 points: who got how many, from which source, what was needed – every table adds up. */
function Points({ c, chosenId, chosenLabel, current, pick }: { c: Trace; chosenId: string | null; chosenLabel: string; current: string | null; pick: PickCategory }) {
  const ev = c.evidence ?? [];
  const combined = c.combined ?? [];
  // Whole points per candidate, then each candidate's points split between its sources – sums always match.
  const totals = combined.map((x) => Math.round(x.score * 100));
  while (totals.reduce((a, b) => a + b, 0) > 100) totals[totals.length - 1]!--;
  const undecided = 100 - totals.reduce((a, b) => a + b, 0);
  const cell = new Map<number, number>(); // evidence index → points
  combined.forEach((x, i) => {
    const mine = ev.map((e, j) => [e, j] as const).filter(([e]) => e.categoryId === x.categoryId);
    wholePoints(mine.map(([e]) => e.score * 100), totals[i]!).forEach((v, k) => cell.set(mine[k]![1], v));
  });
  const sources = [...new Set(ev.map((e) => e.source))].map((source) => {
    const rows = ev.map((e, j) => ({ ...e, points: cell.get(j) ?? 0 })).filter((e) => e.source === source);
    return { source, rows, weight: Math.round(Number(rows[0]?.data?.weight ?? 0)), given: rows.reduce((a, r) => a + r.points, 0) };
  }).sort((a, b) => b.weight - a.weight);
  const lead = totals[0] ?? 0;
  const gap = lead - (totals[1] ?? 0);
  const th = c.thresholds;
  return (
    <div className="space-y-4">
      {!combined.length && <p className="text-[13px] text-muted">אף מקור לא הציע קטגוריה לתנועה הזו.</p>}
      {combined.length > 0 && (
        <Section title="100 נקודות – איזו קטגוריה קיבלה כמה">
          <div className="flex h-3 gap-[2px] overflow-hidden rounded-full surface-3">
            {combined.slice(0, 6).map((x, i) => <span key={x.categoryId} className="block h-full" style={{ width: `${totals[i]}%`, background: CAND_COLORS[i] }} />)}
          </div>
          <div className="mt-2 space-y-2">
            {combined.slice(0, 6).map((x, i) => {
              const parts = ev.map((e, j) => ({ e, v: cell.get(j) ?? 0 })).filter((y) => y.e.categoryId === x.categoryId);
              const won = x.categoryId === chosenId;
              const tap = tapTo(pick, current, x.categoryId);
              return (
                <div key={x.categoryId} {...tap} className={`rounded-xl border hairline p-2.5 ${tap.className}`} style={won ? { borderColor: 'color-mix(in oklab, var(--brand-a) 50%, var(--line))' } : undefined}>
                  <div className="flex items-center gap-2">
                    <i className="size-2.5 shrink-0 rounded-[3px]" style={{ background: CAND_COLORS[i] }} />
                    <span className={`min-w-0 flex-1 truncate ${won ? 'font-semibold' : ''}`}><CategoryName id={x.categoryId} /></span>
                    {won && <Badge tone="green">{chosenLabel}</Badge>}
                    <span className="num text-[15px] font-bold">{totals[i]} נק׳</span>
                  </div>
                  <div className="mt-1 text-[12px] text-muted">{parts.map((y) => `${EVIDENCE_HE[y.e.source] ?? y.e.source} ${y.v}`).join(' + ')}{parts.length > 1 ? ` = ${totals[i]}` : ''}</div>
                </div>
              );
            })}
            <div className="flex items-center gap-2 px-2.5 text-muted"><i className="size-2.5 shrink-0 rounded-[3px] surface-3" /><span className="flex-1">לא ניתנו לאף קטגוריה</span><span className="num">{undecided} נק׳</span></div>
          </div>
        </Section>
      )}

      {sources.length > 0 && (
        <Section title="כמה משקל היה לכל מקור ומה הוא אמר">
          {sources.map((src) => (
            <div key={src.source} className="mb-2 rounded-xl surface-2 p-2.5">
              <div className="flex items-baseline justify-between gap-2"><b>{EVIDENCE_HE[src.source] ?? src.source}</b><span className="text-[12.5px]">משקל <b className="num">{src.weight}</b> מתוך 100</span></div>
              {src.rows.map((r, i) => (
                <div key={i} {...tapTo(pick, current, r.categoryId)} className={`mt-1.5 border-t hairline pt-1.5 ${tapTo(pick, current, r.categoryId).className}`}>
                  <div className="flex items-center justify-between gap-2 text-[13px]"><span className="min-w-0 truncate"><CategoryName id={r.categoryId} /></span><span className="num shrink-0">{Math.round(Number(r.data?.p ?? 1) * 100)}% × {src.weight} = <b>{r.points}</b></span></div>
                  <div className="text-[11.5px] text-muted">{r.detail}</div>
                </div>
              ))}
              {src.weight - src.given > 1 && <div className="mt-1.5 text-[11.5px] text-muted">{src.weight - src.given} נקודות מהמשקל הזה לא ניתנו (המקור לא היה בטוח, או שחלק מדעתו נפסל)</div>}
            </div>
          ))}
          <p className="text-[11.5px] leading-relaxed text-muted">כל מקור מחלק את המשקל שלו לפי מה שהוא חושב. אם סכום המשקלים עובר 100, כולם מוקטנים באותו יחס. משקלי בסיס: אישורים שלך 55–90 · קניות באותו עסק (לזיכוי) 55–85 · מאגר עסקים 75 (עסק רב-תחומי 35) · AI 65 · קטגוריית כרטיס 40 (קטגוריה רחבה כמו "מזון וצריכה": 20, שמתחלקות לפי מה שהמקורות המדויקים יותר אומרים) · חיוב קבוע 35. המשקלים קבועים שנקבעו מראש, והם לא נלמדים מהנתונים.</p>
        </Section>
      )}

      {th && combined.length > 0 && (
        <div className="rounded-xl border hairline p-2.5 text-[13px] leading-relaxed">
          <div>לאוטומטי נדרשות <b className="num">{th.auto}</b> נקודות ופער <b className="num">{th.margin}</b> מהמקום השני. להצעה (עם בדיקה) נדרשות <b className="num">{th.suggest}</b>.</div>
          <div>כאן: המובילה <b className="num">{lead}</b>, פער <b className="num">{gap}</b>.</div>
        </div>
      )}

      {c.rejected && c.rejected.length > 0 && (
        <Section title="דעות שנפסלו (לא קיבלו נקודות)">
          {c.rejected.map((r, i) => <div key={i} className="border-b hairline py-1.5 last:border-0"><div className="flex items-center gap-2">{EVIDENCE_HE[r.source] ?? 'כלל'}<span className="text-muted">←</span><CategoryName id={r.categoryId} /></div><div className="text-[11.5px] text-muted">{r.reason}</div></div>)}
        </Section>
      )}
      {c.notes?.map((n, i) => <div key={i} className="text-[12.5px] leading-relaxed" style={{ color: 'var(--warning-ink)' }}>• {n.replace(/^פער של \d+ נקודות בלבד/, `פער של ${gap} נקודות בלבד`)}</div>)}
    </div>
  );
}

/** Gemini's own answer – shown for every transaction it was asked about, whatever decided the category. */
function AiSays({ t, pick }: { t: Detail; pick: PickCategory }) {
  const o = t.aiOpinion;
  return (
    <div className="rounded-2xl border p-3" style={{ borderColor: 'color-mix(in oklab, var(--s7) 45%, var(--line))', background: 'color-mix(in oklab, var(--s7) 6%, var(--surface-1))' }}>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1"><b>מה ה-AI (Gemini) אמר על התנועה הזו</b>{o && <span className="text-[11px] text-muted"><bdi dir="ltr">{o.model === 'cache' ? 'תשובה שמורה' : o.model}</bdi> · {dateTime(o.at)}</span>}</div>
      {!o ? <p className="text-[13px] text-muted">אין תשובה של Gemini על התנועה הזו: או שלא נשאל, או שהסריקה לא הגיעה אליה.{!MEMBER && ' אפשר לשאול דרך הגדרות ← Gemini ← סריקת AI (או "המשך מאיפה שעצר").'}</p> : (
        <>
          {o.reason && <p className="mb-1.5 text-[13px] leading-relaxed">{o.reason}</p>}
          {o.candidates.map((x) => (
            <div key={x.categoryId} {...tapTo(pick, t.categoryId, x.categoryId)} className={`flex items-center gap-2 py-0.5 text-[13px] ${tapTo(pick, t.categoryId, x.categoryId).className}`}>
              <span className="min-w-0 flex-1 truncate"><CategoryName id={x.categoryId} /></span>
              <span className="h-1.5 w-20 overflow-hidden rounded-full surface-3"><span className="block h-full rounded-full" style={{ width: `${Math.round(x.p * 100)}%`, background: 'var(--s7)' }} /></span>
              <span className="num w-10 text-end font-semibold">{Math.round(x.p * 100)}%</span>
            </div>
          ))}
          <p className="mt-1 text-[11.5px] text-muted">זו ההסתברות לפי Gemini בלבד. כמה נקודות זה שווה בשקלול – בפירוט למטה.</p>
        </>
      )}
    </div>
  );
}

/** "Why this category": ONE kind of number – points out of 100 – and every table adds up. */
function WhyTab({ t, client, reload, onFix, onRule, pick }: { t: Detail; client: TxnClient; reload: () => void; onFix: () => void; onRule: () => void; pick: PickCategory }) {
  const fb = useFeedback();
  const c = t.classification;
  const today = t.today ?? null;
  const manual = t.categorySource === 'manual';
  if (!c && !today) return <Empty icon="info">אין עדיין הסבר לסיווג</Empty>;
  const base = c ?? today!;
  const hit = manual ? 'manual' : base.stage === 'ai' ? 'evidence' : base.stage ?? t.categorySource;
  const hitIdx = STAGES.findIndex(([k]) => k === hit);
  // What was actually scored: your own choice and structural decisions have no points of their own.
  const shown = today ?? c!;
  const scored = shown.undecided !== undefined;
  const todayDiffers = !!today && today.categoryId !== t.categoryId;
  const applyToday = async () => {
    const p = await post<{ token: string }>('/api/reclassify/preview', { scope: [t.id] });
    const r = await post<{ batchId: string; changed: number }>('/api/reclassify/apply', { scope: [t.id], token: p.token });
    fb.undoable(r.changed ? 'הקטגוריה עודכנה לפי החישוב של היום' : 'ההסבר עודכן', async () => { await post('/api/undo', { batchId: r.batchId }); reload(); });
    reload();
  };
  return (
    <div className="space-y-4 text-sm">
      <div className="rounded-2xl border p-3.5 leading-relaxed tint-brand">
        <b>החלטה:</b> {manual ? <>את הקטגוריה <CategoryName id={t.categoryId} /> קבעת ידנית. זה מה שקובע, והמערכת לא משנה אותה.</> : c?.decidedBy ?? '—'}
      </div>

      <AiSays t={t} pick={pick} />

      {today && (
        <div className="rounded-xl surface-2 p-3 text-[13px] leading-relaxed">
          <b>{manual ? 'כך המערכת הייתה מנקדת בלי הבחירה שלך' : 'כך המערכת מנקדת את התנועה היום'}</b>
          <span className="block text-muted">מחושב עכשיו, להצגה בלבד – שום דבר לא משתנה.{!manual && ' ההסבר השמור ישן יותר.'}</span>
          {today.decidedBy && <span className="mt-1 block">{today.decidedBy}</span>}
          {todayDiffers && <span className="mt-1 block" style={{ color: 'var(--warning-ink)' }}>{manual ? 'זה שונה מהבחירה שלך.' : 'זה שונה מהקטגוריה הנוכחית.'}</span>}
          {!manual && client.kind === 'web' && <button className="btn-outline mt-2 !py-1.5 text-xs" onClick={applyToday}>{todayDiffers ? 'החל את החישוב של היום על התנועה הזו' : 'שמור את ההסבר המעודכן'}</button>}
        </div>
      )}

      {scored ? <Points c={shown} chosenId={t.categoryId} chosenLabel={manual ? 'הבחירה שלך' : 'נבחרה'} current={t.categoryId} pick={pick} /> : (
        <>
          <p className="text-[13px] text-muted">{shown.stage === 'rule' || shown.stage === 'structural' || shown.stage === 'link' ? 'הקטגוריה נקבעה לפי כלל, קישור או סוג תנועה – לא נדרש ניקוד.' : 'אין ניקוד להסבר הזה.'} {shown.decidedBy}</p>
        </>
      )}

      <details>
        <summary className="cursor-pointer text-[12.5px] text-muted">שלבי ההחלטה, ניקוי שם העסק ופרטים טכניים</summary>
        <ol className="mt-2 space-y-1">
          {STAGES.map(([k, l], i) => {
            const state = hitIdx < 0 ? 'none' : i < hitIdx ? 'skip' : i === hitIdx ? 'hit' : 'after';
            return (
              <li key={k} className="flex items-center gap-2.5 rounded-xl px-2.5 py-1.5" style={{ background: state === 'hit' ? 'color-mix(in oklab, var(--brand-a) 16%, var(--surface-2))' : undefined }}>
                <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full text-[11px]" style={{ background: state === 'hit' ? 'var(--brand-a)' : 'var(--surface-3)', color: state === 'hit' ? '#fff' : 'var(--text-muted)' }}>{state === 'hit' ? <Icon name="check" size={12} strokeWidth={3} /> : i + 1}</span>
                <span className={state === 'hit' ? 'font-semibold' : ''}>{l}</span>
                <span className="text-[11.5px] text-muted">{state === 'hit' ? '← כאן הוחלט' : state === 'skip' ? STAGE_SKIP[k] : state === 'after' ? 'לא נדרש' : ''}</span>
              </li>
            );
          })}
        </ol>
        {base.normalized && (
          <div className="mt-2 text-[12.5px]">
            <div>"{base.normalized.clean}" → <code>{base.normalized.signature ?? 'אין חתימה (שם גנרי – לא לומדים ממנו)'}</code>{base.normalized.brand && base.normalized.brand !== base.normalized.signature && <> · מותג <code>{base.normalized.brand}</code></>}</div>
            {base.normalized.removed.length > 0 && <div className="mt-1 text-xs text-muted">הוסר: {base.normalized.removed.join(' · ')}</div>}
          </div>
        )}
        {base.salary && <div className="mt-2 text-xs text-muted">בדיקת משכורת: {base.salary.reason}</div>}
        {c && <div className="mt-2 text-xs text-muted">ההסבר השמור: מנוע {c.engine} · {dateTime(c.at)} · {c.decidedBy}</div>}
      </details>
      <div className="flex flex-wrap gap-2"><button className="btn-outline" onClick={onFix}><Icon name="tag" size={15} />שנה קטגוריה</button>{!MEMBER && <button className="btn-outline" onClick={onRule} disabled={!t.categoryId}><Icon name="bolt" size={15} />צור כלל קבוע</button>}</div>
    </div>
  );
}

/** One related transaction: what it is, and a tap opens it. */
function LinkedRow({ r, onOpen }: { r: LinkedTxn; onOpen?: (id: string) => void }) {
  return (
    <button type="button" className="mt-1 flex w-full items-center gap-2.5 rounded-xl border hairline bg-[var(--surface-1)] px-2.5 py-2 text-start hover:surface-2 disabled:cursor-default" disabled={!onOpen} onClick={() => onOpen?.(r.id)}>
      <CategoryIcon id={r.categoryId} size={30} />
      <span className="min-w-0 flex-1"><span className="block truncate font-medium">{r.merchant ?? 'תנועה'}</span><span className="block truncate text-xs text-muted">{date(r.date)} · {r.accountName}</span></span>
      <Money value={r.amount} colored signed className="font-semibold" />
      {onOpen && <Icon name="chevron" size={14} className="shrink-0 text-muted" />}
    </button>
  );
}

function StatementItems({ s, current, onOpen, open = false }: { s: LinkedStatement; current: string; onOpen?: (id: string) => void; open?: boolean }) {
  return (
    <details className="mt-2.5" open={open}>
      <summary className="cursor-pointer text-[13px] font-medium">העסקאות בדף החיוב · {s.items.length} · סה״כ <Money value={s.itemsTotal} />{s.difference ? <span className="text-muted"> · הפרש מול הבנק <Money value={s.difference} /></span> : null}</summary>
      <div className="mt-1 max-h-[55vh] overflow-auto">{s.items.filter((r) => r.id !== current).map((r) => <LinkedRow key={r.id} r={r} onOpen={onOpen} />)}</div>
    </details>
  );
}

function LinksTab({ t, client, reload, onOpen }: { t: Detail; client: TxnClient; reload: () => void; onOpen?: (id: string) => void }) {
  const fb = useFeedback();
  const [q, setQ] = useState('');
  const [type, setType] = useState('related');
  const [found, setFound] = useState<TxnRow[] | null>(null);
  useEffect(() => { if (q.trim().length < 2) { setFound(null); return; } const h = setTimeout(() => void client.candidates(t.id, q.trim()).then(setFound), 350); return () => clearTimeout(h); }, [q, client, t.id]);
  return (
    <div className="space-y-3 text-sm">
      {t.links.length === 0 && !t.chargedIn && <Empty icon="link">אין קישורים</Empty>}
      {t.linkGroup && t.linkGroup.length > 2 && (
        <div className="card-flat !p-3.5">
          <b>כל הקבוצה · {t.linkGroup.length} תנועות מקושרות</b>
          <p className="mt-0.5 text-xs text-muted">אותו כסף מופיע בכמה מקומות. נספרות רק התנועות שמסומנות "נספרת".</p>
          {t.linkGroup.map((r) => (
            <div key={r.id} className="mt-1.5 flex items-center gap-2">
              <div className="min-w-0 flex-1"><LinkedRow r={r} onOpen={r.id === t.id ? undefined : onOpen} /></div>
              <span className="w-[74px] shrink-0 text-center"><Badge tone={r.counted ? 'green' : 'slate'}>{r.counted ? 'נספרת' : 'לא נספרת'}</Badge>{r.id === t.id && <span className="mt-0.5 block text-[11px] text-muted">זו הפתוחה</span>}</span>
            </div>
          ))}
        </div>
      )}
      {t.chargedIn && (
        <div className="card-flat !p-3.5">
          <b>חויבה בדף החיוב של {date(t.chargedIn.chargeDate)}</b> <span className="text-muted">· {t.chargedIn.accountName}</span>
          {t.chargedIn.bankTxn
            ? <><div className="mt-2 text-xs text-muted">שורת הבנק ששילמה את הדף:</div><LinkedRow r={t.chargedIn.bankTxn} onOpen={onOpen} /></>
            : t.links.some((l) => l.type === 'settles_statement')
              ? <p className="mt-1.5 text-xs text-muted">העסקה הזאת חויבה או הוחזרה בבנק בשורה נפרדת (ראה בקישורים).</p>
              : <p className="mt-1.5 text-xs text-muted">עדיין לא זוהתה בבנק שורה ששילמה את הדף הזה.</p>}
          <StatementItems s={t.chargedIn} current={t.id} onOpen={onOpen} />
        </div>
      )}
      {t.links.map((l) => (
        <div key={l.id} className="card-flat !p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2"><b>{l.type === 'settles_statement' && l.other ? 'שורת הבנק ועסקת הכרטיס' : LINK_HE[l.type] ?? l.type}</b><span className="flex gap-1"><Badge tone={l.status === 'confirmed' ? 'green' : l.status === 'rejected' ? 'red' : 'amber'}>{l.status === 'confirmed' ? 'מאושר' : l.status === 'rejected' ? 'נדחה' : 'הצעה'}</Badge><Badge>{l.source === 'auto' ? 'אלגוריתם' : l.source === 'manual' ? 'ידני' : 'AI'}{l.confidence !== null ? ` · ${Math.round(l.confidence * 100)}%` : ''}</Badge></span></div>
          {l.reason.explanation && <p className="mt-1.5 leading-relaxed">{l.reason.explanation}</p>}
          {l.reason.checks && <ul className="mt-1.5 space-y-0.5 text-xs text-muted">{l.reason.checks.map((c, i) => <li key={i} className="flex items-center gap-1"><Icon name="check" size={12} style={{ color: 'var(--good)' }} />{c}</li>)}</ul>}
          {l.reason.chosen && <div className="mt-2">{l.reason.chosen.parts.map((p, i) => <div key={i} className="grid grid-cols-[1fr_auto] gap-2 border-b hairline py-1.5 text-xs last:border-0"><span>{p.name} <span className="text-muted">· {p.detail}</span></span><span className="num">{p.value.toFixed(2)}</span></div>)}</div>}
          {l.reason.alternatives && l.reason.alternatives.length > 0 && <div className="mt-1.5 text-xs text-muted">חלופות שנשקלו: {l.reason.alternatives.map((a) => `${a.label} (${a.score.toFixed(2)})`).join(' · ')}</div>}
          {l.reason.note && <div className="mt-1 text-xs text-muted">{l.reason.note}</div>}
          {l.other && <><div className="mt-2.5 text-xs text-muted">התנועה המקושרת:</div><LinkedRow r={l.other} onOpen={onOpen} /></>}
          {l.statement && <StatementItems s={l.statement} current={t.id} onOpen={onOpen} open />}
          {!MEMBER && <div className="mt-2.5 flex flex-wrap gap-2">
            {l.status !== 'confirmed' && <button className="btn-outline !py-1 text-xs" onClick={async () => { await client.decideLink(t.id, l.id, 'confirmed'); fb.toast('הקישור אושר'); reload(); }}>אשר</button>}
            {l.status !== 'rejected' && <button className="btn-ghost !py-1 text-xs" onClick={async () => { await client.decideLink(t.id, l.id, 'rejected'); fb.toast('הקישור נותק ולא יוצע שוב'); reload(); }}>נתק</button>}
          </div>}
        </div>
      ))}
      {!MEMBER && <Section title="קישור ידני">
        <div className="grid gap-2 sm:grid-cols-[180px_1fr]">
          <select className="input" value={type} onChange={(e) => setType(e.target.value)}>{Object.entries(LINK_HE).filter(([k]) => !['statement_item', 'settles_statement'].includes(k)).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="חפש את התנועה השנייה: שם עסק או סכום" />
        </div>
        {found && (found.length ? <div className="mt-2">{found.slice(0, 12).map((r) => (
          <button key={r.id} className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-start hover:surface-2" onClick={async () => { if (!(await fb.confirm(`לקשר כ"${LINK_HE[type]}" עם ${txnTitle(r)} (${date(r.date)}, ${ils(r.amount)})?`))) return; await client.createLink(t.id, type, r.id); setQ(''); fb.toast('קושר'); reload(); }}>
            <span className="w-14 shrink-0 text-xs text-muted">{date(r.date)}</span><span className="min-w-0 flex-1 truncate">{txnTitle(r)} <span className="text-xs text-muted">· {r.accountName}</span></span><Money value={r.amount} currency={r.currency} colored signed className="font-semibold" />
          </button>
        ))}</div> : <div className="mt-2 text-xs text-muted">לא נמצאו תנועות</div>)}
      </Section>}
    </div>
  );
}

function LedgerTab({ t }: { t: Detail }) {
  if (!t.ledger.length) return <Empty icon="layers">התנועה לא נספרת בסטטיסטיקה (טכנית – למשל חיוב כרטיס או העברה בין חשבונות – או שסומנה "לא לספור").</Empty>;
  return (
    <div>
      <p className="mb-3 text-xs text-muted">כך התנועה נכנסת לספר החשבונות – כל שורה היא השפעה כלכלית אחת. כל הסטטיסטיקות, התקציבים, FinQL, Gemini ו-MCP קוראים מכאן.</p>
      {t.ledger.map((e, i) => (
        <div key={i} className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 border-b hairline py-2.5 text-sm last:border-0">
          <span className="flex flex-wrap items-center gap-1.5"><span className="num text-muted">{e.monthKey}</span><CategoryName id={e.categoryId} /></span>
          <Money value={e.amount} className="font-semibold" />
          <span className="flex flex-wrap gap-1 text-xs text-muted"><Badge tone={e.bucket === 'expense' ? 'slate' : 'green'}>{e.bucket === 'expense' ? 'הוצאה' : 'הכנסה'}</Badge>{e.isFixed && <Badge>קבועה</Badge>}{e.isSavings && <Badge tone="violet">חיסכון</Badge>}</span>
          <span className="text-end text-xs text-muted">{e.reason}</span>
        </div>
      ))}
    </div>
  );
}

function SimilarTab({ t, client, onOpen, applyAll }: { t: Detail; client: TxnClient; onOpen?: (id: string) => void; applyAll: () => Promise<void> }) {
  const [rows, setRows] = useState<TxnRow[] | null>(null);
  useEffect(() => { void client.similar(t.id).then(setRows).catch(() => setRows([])); }, [client, t.id, t.categoryId]);
  const stats = useMemo(() => {
    if (!rows?.length) return null;
    const all = [...rows.map((r) => r.amount), t.amount];
    const sameCat = rows.filter((r) => r.categoryId === t.categoryId).length;
    return { avg: all.reduce((a, b) => a + b, 0) / all.length, min: Math.min(...all), max: Math.max(...all), sameCat };
  }, [rows, t.amount, t.categoryId]);
  if (!t.classification?.normalized?.signature && rows !== null && !rows.length) return <Empty icon="copy">לשם הזה אין חתימה (שם גנרי), ולכן אין תנועות "דומות".</Empty>;
  if (!rows) return <Spinner />;
  if (!rows.length) return <Empty icon="copy">אין עוד תנועות מאותו עסק</Empty>;
  return (
    <div className="text-sm">
      {stats && <div className="mb-3 grid grid-cols-3 gap-2">{[['פעמים', String(rows.length + 1)], ['ממוצע', ils(stats.avg)], ['באותה קטגוריה', `${stats.sameCat}/${rows.length}`]].map(([l, v]) => <div key={l} className="card-flat !p-2.5"><div className="text-[11.5px] text-muted">{l}</div><div className="money font-bold">{v}</div></div>)}</div>}
      {t.categoryId && stats && stats.sameCat < rows.length && <button className="btn-outline mb-3 w-full" onClick={applyAll}><Icon name="copy" size={15} />החל את הקטגוריה הנוכחית על הדומות שלא סווגו ידנית</button>}
      {rows.map((r) => (
        <button key={r.id} className="flex w-full items-center gap-3 border-b hairline py-2.5 text-start last:border-0 hover:text-primary" onClick={() => onOpen?.(r.id)} disabled={!onOpen}>
          <span className="w-14 shrink-0 text-xs text-muted">{date(r.date)}</span>
          <span className="min-w-0 flex-1"><span className="block truncate">{txnTitle(r)}</span><span className="text-xs text-muted"><CategoryName id={r.categoryId} /> · {SOURCE_HE[r.categorySource]}</span></span>
          <Money value={r.amount} currency={r.currency} colored signed pending={r.status === 'pending'} className="font-semibold" />
        </button>
      ))}
    </div>
  );
}

function SplitTab({ t, client, reload, seed }: { t: Detail; client: TxnClient; reload: () => void; seed: { amount: string; categoryId: string | null; note: string }[] | null }) {
  const [rows, setRows] = useState(seed ?? (t.splits.length ? t.splits.map((s) => ({ amount: String(s.amount), categoryId: s.categoryId, note: s.note ?? '' })) : [{ amount: '', categoryId: null as string | null, note: '' }]));
  const sum = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const rest = Math.round((t.amount - sum) * 100) / 100;
  const fb = useFeedback();
  const set = (i: number, p: Partial<(typeof rows)[number]>) => setRows(rows.map((x, j) => (j === i ? { ...x, ...p } : x)));
  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-muted">כל חלק נספר בקטגוריה שלו. מה שנשאר (<Money value={rest} />) נשאר בקטגוריית התנועה. הוצאה במינוס.</p>
      {rows.map((r, i) => (
        <div key={i} className="card-flat grid grid-cols-[1fr_auto] gap-2 !p-2.5 sm:grid-cols-[110px_1fr_1fr_auto]">
          <input className="input" dir="ltr" inputMode="decimal" value={r.amount} placeholder={String(t.amount)} onChange={(e) => set(i, { amount: e.target.value })} />
          <button className="btn-ghost size-9 !p-0 sm:order-last" onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label="הסר"><Icon name="x" size={16} /></button>
          <div className="col-span-2 sm:col-span-1"><CategoryPicker value={r.categoryId} onPick={(c) => set(i, { categoryId: c })} compact direction={t.amount < 0 ? 'debit' : 'credit'} /></div>
          <input className="input col-span-2 sm:col-span-1" placeholder="הערה" value={r.note} onChange={(e) => set(i, { note: e.target.value })} />
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <button className="btn-ghost" onClick={() => setRows([...rows, { amount: rest ? String(rest) : '', categoryId: null, note: '' }])}><Icon name="plus" size={15} />חלק</button>
        <button className="btn-primary" onClick={async () => { await client.splits(t.id, rows.filter((r) => r.amount).map((r) => ({ amount: Number(r.amount), categoryId: r.categoryId, note: r.note || null }))); fb.toast('הפיצול נשמר'); reload(); }}>שמור פיצול</button>
        {t.splits.length > 0 && <button className="btn-ghost" onClick={async () => { await client.splits(t.id, []); fb.toast('הפיצול בוטל'); reload(); }}>בטל פיצול</button>}
      </div>
    </div>
  );
}

function NotesTab({ t, client, reload }: { t: Detail; client: TxnClient; reload: () => void }) {
  const [body, setBody] = useState('');
  return (
    <div className="space-y-2.5 text-sm">
      {t.notes.length === 0 && <Empty icon="note">אין הערות</Empty>}
      {t.notes.map((n) => (
        <div key={n.id} className="card-flat flex items-start justify-between gap-3 !p-3">
          <div><div className="whitespace-pre-wrap">{n.body}</div><div className="mt-1 text-[11px] text-muted">{dateTime(n.createdAt)}</div></div>
          <button className="btn-ghost size-8 shrink-0 !p-0" onClick={async () => { await client.deleteNote(t.id, n.id); reload(); }} aria-label="מחק"><Icon name="trash" size={15} /></button>
        </div>
      ))}
      <form className="flex gap-2" onSubmit={async (e) => { e.preventDefault(); if (!body.trim()) return; await client.addNote(t.id, body.trim()); setBody(''); reload(); }}>
        <input className="input" value={body} onChange={(e) => setBody(e.target.value)} placeholder="הערה חדשה" /><button className="btn-primary" disabled={!body.trim()}>הוסף</button>
      </form>
    </div>
  );
}

function ReceiptsTab({ t, client, reload, onSplit }: { t: Detail; client: TxnClient; reload: () => void; onSplit: (rows: { amount: string; categoryId: string | null; note: string }[]) => void }) {
  const fb = useFeedback();
  const [open, setOpen] = useState<Receipt | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState('');
  const [reading, setReading] = useState(false);
  const sign = t.amount < 0 ? -1 : 1;
  // What is shown: a link, a PDF, or both. A JPG or PNG opens as a PDF; other image types open as they are.
  const asPdf = (mime: string) => ['application/pdf', 'image/jpeg', 'image/png'].includes(mime);
  const label = (r: { mime: string; fileName: string }, isLink: boolean) => (isLink ? 'קישור' : asPdf(r.mime) ? 'PDF' : r.fileName);
  return (
    <div className="space-y-3 text-sm">
      {t.receipts.length === 0 && <Empty icon="receipt">אין קבלות לתנועה הזו</Empty>}
      {t.receipts.map((r) => (
        <button key={r.id} className="card-flat flex w-full items-center gap-3 !p-3 text-start" onClick={async () => setOpen(await client.receipt(t.id, r.id))}>
          <Avatar icon="receipt" color="var(--s7)" size={34} />
          <span className="min-w-0 flex-1"><span className="block truncate">{label(r, r.isLink)}</span><span className="text-xs text-muted">{({ analyzed: 'נותחה', matched: 'מותאמת', failed: 'הניתוח נכשל', pending: 'ממתינה לניתוח', stored: 'נשמרה' } as Record<string, string>)[r.status] ?? r.status}</span></span>
          <Icon name="chevron" size={16} className="text-muted" />
        </button>
      ))}
      {open && (
        <div className="card-flat !p-3.5">
          <div className="mb-2 flex items-center justify-between gap-2">
            <b className="truncate">{label({ mime: open.mime, fileName: open.file_name }, !!open.link)}</b>
            <span className="flex shrink-0 gap-2">
              {open.link && <a className="btn-outline !py-1 text-xs" href={open.link} target="_blank" rel="noopener noreferrer"><Icon name="link" size={14} />קישור</a>}
              <a className="btn-outline !py-1 text-xs" href={asPdf(open.mime) && open.mime !== 'application/pdf' ? `${open.url}&pdf=1` : open.url} target="_blank" rel="noopener noreferrer"><Icon name="eye" size={14} />{asPdf(open.mime) ? 'PDF' : 'פתח'}</a>
            </span>
          </div>
          {open.mime.startsWith('image/') && !asPdf(open.mime) && <img src={open.url} alt="קבלה" className="mb-3 max-h-80 w-full rounded-xl object-contain surface-3" />}
          {open.extracted ? (
            <>
              <Kv rows={[['עסק', open.extracted.merchant ?? '—'], ['תאריך', date(open.extracted.date)], ['סכום', open.extracted.total !== undefined ? <Money value={open.extracted.total} currency={open.extracted.currency ?? 'ILS'} /> : '—']]} />
              {open.extracted.items?.length ? <>
                <div className="mt-3">{open.extracted.items.map((it, i) => <div key={i} className="flex justify-between gap-2 border-b hairline py-1.5 text-xs last:border-0"><span className="truncate">{it.name}{it.categoryId && <span className="text-muted"> · <CategoryName id={it.categoryId} /></span>}</span><Money value={it.amount} /></div>)}</div>
                <button className="btn-outline mt-3 w-full" onClick={() => onSplit(open.extracted!.items!.map((it) => ({ amount: String(Math.round(sign * Math.abs(it.amount) * 100) / 100), categoryId: it.categoryId ?? null, note: it.name })))}><Icon name="split" size={15} />פצל את התנועה לפי פריטי הקבלה</button>
              </> : null}
            </>
          ) : <div className="text-xs text-muted">אין ניתוח AI לקבלה הזו (AI כבוי או שהניתוח נכשל).</div>}
        </div>
      )}
      {!MEMBER && <><label className={`btn-primary w-full cursor-pointer ${busy ? 'opacity-60' : ''}`}><Icon name="receipt" size={16} />{busy ? 'מעלה…' : 'העלאת קבלה (תמונה / PDF)'}
        <input type="file" accept="image/*,application/pdf" hidden disabled={busy} onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return; setBusy(true); try { await client.uploadReceipt(t.id, f); fb.toast('הקבלה נשמרה'); reload(); } finally { setBusy(false); e.target.value = ''; } }} />
      </label>
      <form className="flex gap-2" onSubmit={async (e) => { e.preventDefault(); if (!link.trim() || reading) return; setReading(true); try { await client.addReceiptLink(t.id, link.trim()); setLink(''); fb.toast('הקבלה נשמרה'); reload(); } catch { /* the reason is shown as a message */ } finally { setReading(false); } }}>
        <input className="input" value={link} onChange={(e) => setLink(e.target.value)} placeholder="קישור לקבלה, או הודעה עם קישור" />
        <button className="btn-primary shrink-0" disabled={!link.trim() || reading}>{reading ? 'קורא…' : 'הוסף'}</button>
      </form></>}
    </div>
  );
}

function HistoryTab({ t }: { t: Detail }) {
  if (!t.history.length) return <Empty icon="history">אין שינויים</Empty>;
  return (
    <ol className="relative space-y-3 border-s hairline ps-4 text-sm">
      {t.history.map((h, i) => (
        <li key={i} className="relative">
          <span className="absolute -start-[21px] top-1.5 size-2.5 rounded-full" style={{ background: 'var(--brand-a)', boxShadow: '0 0 0 3px var(--surface-1)' }} />
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted"><span>{dateTime(h.ts)}</span><Badge>{h.actorName ?? ({ web: 'אתר', tma: 'טלגרם', mcp: 'Claude', system: 'מערכת', worker: 'סריקה', bot: 'בוט', member: 'משתמש נוסף' } as Record<string, string>)[h.actor] ?? h.actor}</Badge></div>
          <div className="mt-0.5 font-medium">{h.action}</div>
          {h.after !== null && h.after !== undefined && <div className="mt-0.5 truncate text-xs text-muted" dir="ltr" title={JSON.stringify(h.after)}>{JSON.stringify(h.after)}</div>}
        </li>
      ))}
    </ol>
  );
}

/** Rarely used actions: flexible amortization (any months, any amounts) and void/delete. */
function AdvancedTab({ t, client, reload, onClose }: { t: Detail; client: TxnClient; reload: () => void; onClose?: () => void }) {
  const fb = useFeedback();
  const [rows, setRows] = useState<{ month: string; amount: string }[]>(t.amortization?.map((a) => ({ month: a.month, amount: String(a.amount) })) ?? []);
  const [months, setMonths] = useState(12);
  const [startMonth, setStartMonth] = useState((t.effectiveDate ?? t.txnDate).slice(0, 7));
  const sum = useMemo(() => rows.reduce((s, r) => s + (Number(r.amount) || 0), 0), [rows]);
  const evenSplit = () => {
    const [y, m] = startMonth.split('-').map(Number);
    const base = Math.trunc((t.amount * 100) / months);
    let rem = Math.round(t.amount * 100) - base * months;
    setRows(Array.from({ length: months }, (_, i) => {
      const idx = y! * 12 + (m! - 1) + i;
      const step = rem === 0 ? 0 : Math.sign(rem);
      rem -= step;
      return { month: `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`, amount: String((base + step) / 100) };
    }));
  };
  const ok = Math.abs(sum - t.amount) < 0.005;
  return (
    <div className="space-y-5 text-sm">
      <Section title="פריסת עסקה (גמישה)">
        <p className="mb-3 text-xs text-muted">למשל ביטוח שנתי. חלוקה שווה, או סכום שונה לכל חודש – גם חודשים לא רציפים. הסכום הכולל חייב להיות שווה לסכום התנועה. זה משנה רק את הסטטיסטיקה, לא את התנועה.</p>
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <Field label="מחודש"><input type="month" className="input w-40" value={startMonth} onChange={(e) => setStartMonth(e.target.value)} /></Field>
          <Field label="מספר חודשים"><input type="number" min={2} max={60} className="input w-24" value={months} onChange={(e) => setMonths(Number(e.target.value))} /></Field>
          <button className="btn-outline" onClick={evenSplit}>חלוקה שווה</button>
          <button className="btn-ghost" onClick={() => setRows([...rows, { month: startMonth, amount: '' }])}><Icon name="plus" size={15} />חודש</button>
        </div>
        {rows.map((r, i) => (
          <div key={i} className="mb-1.5 flex gap-2"><input type="month" className="input" value={r.month} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, month: e.target.value } : x)))} /><input className="input" dir="ltr" inputMode="decimal" value={r.amount} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} /><button className="btn-ghost size-9 shrink-0 !p-0" onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label="הסר"><Icon name="x" size={16} /></button></div>
        ))}
        {rows.length > 0 && <div className="mt-1 flex items-center gap-1 text-xs" style={{ color: ok ? 'var(--good-ink)' : 'var(--critical-ink)' }}><Icon name={ok ? 'check' : 'alert'} size={13} />סה"כ {ils(sum)} מתוך {ils(t.amount)}</div>}
        <div className="mt-3 flex gap-2"><button className="btn-primary" disabled={!rows.length || !ok} onClick={async () => { await client.amortization(t.id, rows.map((r) => ({ month: r.month, amount: Number(r.amount) }))); fb.toast('הפריסה נשמרה'); reload(); }}>שמור פריסה</button>
          {t.amortization && <button className="btn-ghost" onClick={async () => { await client.amortization(t.id, null); setRows([]); fb.toast('הפריסה בוטלה'); reload(); }}>בטל פריסה</button>}</div>
      </Section>
      <Section title={MEMBER ? 'ביטול' : 'ביטול / מחיקה'}>
        <div className="flex flex-wrap gap-2">
          {t.status !== 'voided' && <button className="btn-outline" onClick={async () => { const reason = await fb.ask('סיבת הביטול'); if (!reason) return; await client.voidTxn(t.id, reason); fb.toast(MEMBER ? 'סומנה כמבוטלת' : 'סומנה כמבוטלת (אפשר לשחזר מיומן הפעולות)'); reload(); onClose?.(); }}><Icon name="x" size={15} />סמן כמבוטלת</button>}
          {client.hardDelete ? <button className="btn-danger" onClick={async () => { if (!(await fb.confirm('מחיקה לצמיתות. בטוח?'))) return; const r = await client.hardDelete!(t.id, fb.ask); if (r !== null) { fb.toast('נמחקה'); onClose?.(); } }}><Icon name="trash" size={15} />מחק לצמיתות</button>
            : !MEMBER && <p className="text-xs text-muted">מחיקה לצמיתות זמינה רק מהאתר (עם קוד אישור בטלגרם).</p>}
        </div>
      </Section>
    </div>
  );
}

/** Overlay drawer (phones: full sheet; desktop: side panel). */
/** Previous / next transaction of the list the drawer was opened from (review many without closing). */
export function TxnNav({ ids, cur, onGo }: { ids?: string[]; cur: string; onGo: (id: string) => void }) {
  const i = ids ? ids.indexOf(cur) : -1;
  if (!ids || i < 0 || ids.length < 2) return null;
  return (
    <div className="flex items-center gap-1 text-[12.5px] text-muted">
      <button className="btn-ghost !px-2 !py-1" disabled={i === 0} onClick={() => onGo(ids[i - 1]!)} aria-label="התנועה הקודמת">→ הקודמת</button>
      <span className="num">{i + 1}/{ids.length}</span>
      <button className="btn-ghost !px-2 !py-1" disabled={i === ids.length - 1} onClick={() => onGo(ids[i + 1]!)} aria-label="התנועה הבאה">הבאה ←</button>
    </div>
  );
}

export function TxnDrawer({ id, ids, onClose, onChanged, onNavigate }: { id: string; ids?: string[]; onClose: () => void; onChanged?: () => void; onNavigate?: (id: string) => void }) {
  const [cur, setCur] = useState(id);
  useEffect(() => setCur(id), [id]);
  const go = (x: string) => { setCur(x); onNavigate?.(x); };
  return (
    <DrawerShell onClose={onClose} nav={<TxnNav ids={ids} cur={cur} onGo={go} />}>
      <TxnView id={cur} onClose={onClose} onOpen={go} onChanged={onChanged} />
    </DrawerShell>
  );
}

function DrawerShell({ onClose, children, nav }: { onClose: () => void; children: ReactNode; nav?: ReactNode }) {
  useEsc(true, onClose);
  return overlay(
    <div className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[2px]" onClick={onClose}>
      <aside className="ft-sheet absolute inset-x-0 bottom-0 top-2 flex flex-col overflow-hidden rounded-t-[26px] border hairline bg-[var(--surface-1)] shadow-2xl md:inset-y-0 md:end-0 md:start-auto md:top-0 md:w-full md:max-w-[560px] md:rounded-none md:border-y-0 md:border-e-0" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="mx-auto mt-1.5 h-1.5 w-10 shrink-0 rounded-full surface-3 md:hidden" />
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 px-3"><div>{nav}</div><button className="btn-ghost size-9 shrink-0 !p-0" onClick={onClose} aria-label="סגור"><Icon name="x" /></button></div>
        <div className="flex-1 overflow-auto px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">{children}</div>
      </aside>
    </div>
  );
}
