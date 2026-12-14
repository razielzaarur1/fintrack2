import { useState } from 'react';
import { del, patch, post, put } from '../lib/api.ts';
import { ils } from '../lib/format.ts';
import { useApi, useCategories } from '../lib/hooks.ts';
import { MEMBER } from '../lib/mode.ts';
import { Badge, Card, Empty, Field, Modal, Money, Progress, Spinner, Tabs } from '../components/ui.tsx';
import { CategoryName, CategoryPicker } from '../components/CategoryPicker.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { Icon } from '../components/icons.tsx';
import { TxnListSheet } from '../components/TxnListSheet.tsx';
import { PageTitle } from '../components/Shell.tsx';

interface Budget { id: string; name: string; category_ids: string[]; period: string; amount: string; rollover: boolean; spent: number; pct: number | null }
interface Suggestion { categoryId: string; suggested: number; median: number; min: number; max: number; explanation: string }
interface Goal { id: string; title: string; target_amount: string; target_date: string | null; saved: number; pct: number }

export function BudgetsPage() {
  const [tab, setTab] = useState<'budgets' | 'plan' | 'coach' | 'goals'>('budgets');
  return (
    <div>
      <PageTitle>תקציבים ויעדים</PageTitle>
      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'budgets', label: 'תקציבים' }, ...(MEMBER ? [] : [{ id: 'plan' as const, label: 'בניית תוכנית' }]), { id: 'coach', label: 'מאמן חיסכון' }, { id: 'goals', label: 'יעדים' }]} />
      {tab === 'budgets' && <BudgetList onPlan={() => setTab('plan')} />}
      {!MEMBER && tab === 'plan' && <PlanBuilder />}
      {tab === 'coach' && <Coach />}
      {tab === 'goals' && <Goals />}
    </div>
  );
}

function BudgetList({ onPlan }: { onPlan: () => void }) {
  const b = useApi<Budget[]>('/api/budgets');
  const [edit, setEdit] = useState<Partial<Budget> | null>(null);
  if (!b.data) return <Spinner />;
  return (
    <>
      {!MEMBER && <div className="mb-3"><button className="btn-primary" onClick={() => setEdit({ name: '', category_ids: [], amount: '' as unknown as string })}>+ תקציב</button></div>}
      {!b.data.length ? <Empty icon="target"><div>אין עדיין תקציבים.</div>{!MEMBER && <div className="mt-3 flex flex-wrap justify-center gap-2"><button className="btn-primary" onClick={onPlan}>בנה תוכנית לפי ההיסטוריה</button><button className="btn-outline" onClick={() => setEdit({ name: '', category_ids: [], amount: '' as unknown as string })}>+ תקציב ידני</button></div>}</Empty> : (
        <div className="grid gap-3 md:grid-cols-2">{b.data.map((x) => (
          <Card key={x.id} title={x.name} actions={!MEMBER && <button className="btn-ghost text-xs" onClick={() => setEdit(x)}>ערוך</button>}>
            <div className="mb-1 flex justify-between text-sm"><span><Money value={x.spent} /> מתוך <Money value={Number(x.amount)} /></span><span>{x.pct ?? 0}%</span></div>
            <Progress value={x.spent} max={Number(x.amount)} />
            <div className="mt-1 text-xs text-muted">{x.category_ids.map((c) => <span key={c} className="me-2"><CategoryName id={c} /></span>)}</div>
          </Card>
        ))}</div>
      )}
      {!MEMBER && edit && <BudgetModal b={edit} onClose={() => { setEdit(null); b.reload(); }} />}
    </>
  );
}

function BudgetModal({ b, onClose }: { b: Partial<Budget>; onClose: () => void }) {
  const [name, setName] = useState(b.name ?? '');
  const [cats, setCats] = useState<string[]>(b.category_ids ?? []);
  const [amount, setAmount] = useState(String(b.amount ?? ''));
  const rollover = !!b.rollover; // kept as stored; carrying a balance over is not implemented, so there is no switch for it
  return (
    <Modal open onClose={onClose} title={b.id ? 'עריכת תקציב' : 'תקציב חדש'}>
      <div className="space-y-3">
        <Field label="שם"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="קטגוריות">{cats.map((c) => <button key={c} className="chip me-1 surface-2" onClick={() => setCats(cats.filter((x) => x !== c))}><CategoryName id={c} /> ✕</button>)}<div className="mt-1"><CategoryPicker value={null} onPick={(c) => setCats([...new Set([...cats, c])])} compact /></div></Field>
        <Field label="סכום חודשי"><input className="input" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <div className="flex justify-between">
          {b.id && <button className="btn-ghost text-[var(--critical-ink)]" onClick={async () => { await del(`/api/budgets/${b.id}`); onClose(); }}>מחק</button>}
          <button className="btn-primary" onClick={async () => { const body = { name, categoryIds: cats, amount: Number(amount), rollover }; if (b.id) await put(`/api/budgets/${b.id}`, body); else await post('/api/budgets', body); onClose(); }}>שמור</button>
        </div>
      </div>
    </Modal>
  );
}

interface Plan {
  months: string[]; income: number; detectedIncome: number; savingsPct: number; typicalTotal: number;
  items: (Suggestion & { typical: number; activeMonths: number; irregular: boolean; isProtected: boolean; pinned: boolean; deep: boolean; monthly: { month: string; amount: number }[] })[];
  notes: { level: 'warning' | 'info'; message: string }[];
}

/** Builds a plan that fits the income; the totals update while you type, and the checker explains problems. */
function PlanBuilder() {
  const [savings, setSavings] = useState(10);
  const [income, setIncome] = useState<number | null>(null); // null = detected from your history
  const [typed, setTyped] = useState('');
  const s = useApi<Plan>(`/api/budgets/suggestions?savings=${savings}${income === null ? '' : `&income=${income}`}`);
  const existing = useApi<Budget[]>('/api/budgets');
  const { byId } = useCategories();
  const [plan, setPlan] = useState<Record<string, string>>({});
  const [warnings, setWarnings] = useState<{ categoryId: string | null; level: string; message: string }[] | null>(null);
  const fb = useFeedback();
  const [sortBy, setSortBy] = useState<'amount' | 'name' | 'essentiality' | 'parent' | 'pinned'>('amount');
  const [opened, setOpened] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ categoryId: string | null; amount: string }>({ categoryId: null, amount: '' });
  if (!s.data) return <Spinner />;
  const d = s.data;
  const value = (id: string, def: number) => plan[id] ?? String(def);
  const forget = (id: string) => setPlan((x) => { const n = { ...x }; delete n[id]; return n; });
  const pin = async (id: string, text: string) => {
    const n = Number(text);
    if (!text.trim() || !Number.isFinite(n) || n < 0) { fb.toast('כתוב סכום (0 ומעלה)', 'error'); return; }
    await put(`/api/budgets/pins/${id}`, { amount: n });
    forget(id); setWarnings(null);
  };
  const unpin = async (id: string) => { await del(`/api/budgets/pins/${id}`); forget(id); setWarnings(null); };
  /** Amounts you typed that the rest of the plan does not take into account yet. */
  const changed = d.items.filter((x) => plan[x.categoryId] !== undefined && Number(plan[x.categoryId]) !== x.suggested);
  const recalculate = async () => {
    // All or nothing: one bad amount must not leave only half of the changes fixed.
    const bad = changed.find((x) => { const t = plan[x.categoryId]!.trim(); return !t || !Number.isFinite(Number(t)) || Number(t) < 0; });
    if (bad) { fb.toast(`הסכום של "${byId.get(bad.categoryId)?.name ?? 'קטגוריה'}" לא תקין`, 'error'); return; }
    setBusy(true);
    try {
      for (const x of changed) await put(`/api/budgets/pins/${x.categoryId}`, { amount: Number(plan[x.categoryId]) });
      restart();
      s.reload();
      fb.toast(changed.length ? `חושב מחדש. ${changed.length} סכומים שכתבת קובעו (מסומנים במנעול)` : 'חושב מחדש לפי ההיסטוריה והסכומים המקובעים');
    } finally { setBusy(false); }
  };
  const recalcLabel = busy ? 'מחשב…' : changed.length ? `חשב מחדש (${changed.length} שינויים)` : 'חשב מחדש';
  const nameOf = (id: string) => byId.get(id)?.name ?? '';
  const parentName = (id: string) => { const p = byId.get(id)?.parent_id; return p ? nameOf(p) : nameOf(id); };
  const RANK: Record<string, number> = { essential: 0, important: 1, flexible: 2 };
  const ordered = [...d.items].sort((a, b) => {
    if (sortBy === 'name') return nameOf(a.categoryId).localeCompare(nameOf(b.categoryId), 'he');
    if (sortBy === 'essentiality') return (RANK[byId.get(a.categoryId)?.essentiality ?? 'flexible']! - RANK[byId.get(b.categoryId)?.essentiality ?? 'flexible']!) || b.suggested - a.suggested;
    if (sortBy === 'parent') return parentName(a.categoryId).localeCompare(parentName(b.categoryId), 'he') || b.suggested - a.suggested;
    if (sortBy === 'pinned') return Number(b.pinned) - Number(a.pinned) || b.suggested - a.suggested;
    return b.suggested - a.suggested;
  });
  const openedItem = d.items.find((x) => x.categoryId === opened) ?? null;
  const amount = (x: Plan['items'][number]) => Number(value(x.categoryId, x.suggested)) || 0;
  const total = d.items.reduce((a, x) => a + amount(x), 0);
  const left = d.income - total;
  const restart = () => { setPlan({}); setWarnings(null); };
  const commitIncome = () => { const n = Number(typed); const next = typed.trim() && Number.isFinite(n) && n >= 0 ? n : null; if (next !== income) { setIncome(next); restart(); } };
  return (
    <div className="space-y-3">
      <Card title={`תוכנית תקציב לפי ${d.months.length} החודשים המלאים האחרונים`}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="הכנסה חודשית צפויה (₪)" help={income === null ? `זוהתה: חודש רגיל בהיסטוריה. אפשר להקליד סכום אחר.` : `הוזנה ידנית. מחק כדי לחזור לזוהתה (${ils(d.detectedIncome)}).`}>
            <input className="input" dir="ltr" inputMode="decimal" value={typed} placeholder={String(Math.round(d.detectedIncome))} onChange={(e) => setTyped(e.target.value)} onBlur={commitIncome} onKeyDown={(e) => e.key === 'Enter' && commitIncome()} />
          </Field>
          <Field label="כמה לחסוך מההכנסה" help="קודם קיצוץ עדין: גמיש עד 40%, חשוב עד 15%. אם זה עדיין מעל ההכנסה, מוותרים על יעד החיסכון ומקצצים עמוק יותר (מסומן באדום). סכום מקובע וחשבון קבוע הכרחי או חשוב לא משתנים.">
            <select className="input" value={savings} onChange={(e) => { setSavings(Number(e.target.value)); restart(); }}>{[0, 5, 10, 15, 20, 30].map((v) => <option key={v} value={v}>{v === 0 ? 'בלי יעד – רק לא לחרוג מההכנסה' : `${v}%`}</option>)}</select>
          </Field>
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {([['הכנסה צפויה', d.income], ['חודש רגיל שלך', d.typicalTotal], ['התוכנית', total], [left >= 0 ? 'נשאר לחיסכון' : 'חריגה מההכנסה', Math.abs(left)]] as const).map(([label, v], i) => (
            <div key={label} className="card-flat !p-2.5"><div className="text-[12px] text-muted">{label}</div><Money value={v} className={`text-[19px] font-bold ${i === 3 ? (left >= 0 ? 'text-income' : 'text-expense') : ''}`} /></div>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void recalculate()}><Icon name="repeat" size={15} />{recalcLabel}</button>
          <span className="min-w-0 flex-1 basis-56 text-xs text-muted">כל סכום ששינית יקובע, ושאר הקטגוריות יחושבו מחדש סביבו.</span>
        </div>
        {d.notes.map((n) => <div key={n.message} className={`mt-2 rounded-xl p-2.5 text-sm ${n.level === 'warning' ? 'alert-critical text-[var(--critical-ink)]' : 'surface-2 text-secondary'}`}>{n.message}</div>)}
      </Card>
      <Card>
        <p className="mb-2 rounded-xl surface-2 p-2.5 text-[12.5px] leading-relaxed text-secondary">לחיצה על <b>שם הקטגוריה</b> מציגה את התנועות שלה. כשמשהו השתנה (למשל גן חדש), כתוב את הסכום ולחץ על <b>חשב מחדש</b> (או על <b>המנעול</b> שבשורה): הסכום יישאר קבוע, לא יקוצץ, ושאר הקטגוריות יחושבו מחדש סביבו.</p>
        <label className="mb-1 flex items-center gap-2 text-[13px]"><span className="text-muted">סדר</span>
          <select className="input !w-auto !py-1" value={sortBy} onChange={(e) => setSortBy(e.target.value as typeof sortBy)}>
            <option value="amount">לפי סכום</option><option value="parent">לפי קטגוריית אב</option><option value="essentiality">לפי הכרחיות</option><option value="name">לפי שם</option><option value="pinned">מקובעות קודם</option>
          </select>
        </label>
        <div className="divide-y divide-[var(--line)]">{ordered.map((x) => {
          const c = byId.get(x.categoryId);
          const w = warnings?.filter((y) => y.categoryId === x.categoryId) ?? [];
          const text = value(x.categoryId, x.suggested);
          return (
            <div key={x.categoryId} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5" style={x.pinned ? { background: 'color-mix(in oklab, var(--brand-a) 6%, transparent)' } : undefined}>
              <button type="button" className="min-w-0 flex-1 basis-56 rounded-xl px-1.5 py-0.5 text-start hover:surface-2" onClick={() => setOpened(x.categoryId)} title="הצג את התנועות">
                <span className="flex flex-wrap items-center gap-2"><CategoryName id={x.categoryId} /><Badge tone={c?.essentiality === 'essential' ? 'red' : c?.essentiality === 'important' ? 'amber' : 'green'}>{c?.essentiality === 'essential' ? 'הכרחי' : c?.essentiality === 'important' ? 'חשוב' : 'גמיש'}</Badge>{x.pinned && <Badge tone="violet" icon="lock">מקובע</Badge>}{x.deep && <Badge tone="red" icon="alert">קיצוץ עמוק</Badge>}<span className="text-[11px] text-[var(--brand-a)]">תנועות ›</span></span>
                <span className="mt-0.5 block text-xs text-muted">{x.explanation}{x.max > 0 && !x.irregular && !x.pinned ? ` · בין ${ils(x.min)} ל-${ils(x.max)}` : ''}</span>
                {w.map((y) => <span key={y.message} className={`block text-xs ${y.level === 'warning' ? 'text-[var(--critical-ink)]' : 'text-[var(--warning-ink)]'}`}>{y.message}</span>)}
              </button>
              <span className="flex items-center gap-1.5">
                <input className="input !w-28" dir="ltr" inputMode="decimal" aria-label={`תקציב ל${c?.name ?? 'קטגוריה'}`} value={text} onChange={(e) => setPlan({ ...plan, [x.categoryId]: e.target.value })}
                  onBlur={() => { if (x.pinned && plan[x.categoryId] !== undefined && Number(plan[x.categoryId]) !== x.suggested) void pin(x.categoryId, plan[x.categoryId]!); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
                <button type="button" className="grid size-10 shrink-0 place-items-center rounded-xl border hairline" aria-pressed={x.pinned} style={x.pinned ? { background: 'var(--brand-a)', color: 'white', borderColor: 'var(--brand-a)' } : undefined}
                  title={x.pinned ? 'בטל קיבוע: חזרה לחישוב לפי ההיסטוריה' : 'קבע את הסכום הזה'} aria-label={x.pinned ? `בטל את הקיבוע של ${c?.name}` : `קבע את הסכום של ${c?.name}`}
                  // Taken on pointer-down, so that leaving a pinned input does not save it again right before unpinning.
                  onMouseDown={(e) => e.preventDefault()} onClick={() => void (x.pinned ? unpin(x.categoryId) : pin(x.categoryId, text))}>
                  <Icon name="lock" size={16} />
                </button>
              </span>
            </div>
          );
        })}</div>
        <div className="mt-3 rounded-2xl border hairline p-3">
          <div className="mb-1.5 text-[13px] font-semibold">הוצאה חדשה שעוד לא מופיעה בהיסטוריה</div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-[200px] flex-1"><CategoryPicker value={fresh.categoryId} onPick={(id) => setFresh((f) => ({ ...f, categoryId: id }))} direction="debit" compact /></div>
            <input className="input !w-28" dir="ltr" inputMode="decimal" placeholder="סכום לחודש" aria-label="סכום לחודש" value={fresh.amount} onChange={(e) => setFresh((f) => ({ ...f, amount: e.target.value }))} />
            <button type="button" className="btn-outline" disabled={!fresh.categoryId || !fresh.amount.trim()} onClick={async () => { await pin(fresh.categoryId!, fresh.amount); setFresh({ categoryId: null, amount: '' }); }}><Icon name="lock" size={14} />קבע והוסף</button>
          </div>
        </div>
        {openedItem && <PlanCategorySheet item={openedItem} onClose={() => setOpened(null)} />}
        {changed.length > 0 && (
          <div className="glass sticky bottom-[calc(76px+env(safe-area-inset-bottom))] z-20 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border hairline p-3 shadow-[var(--shadow)] md:bottom-4">
            <span className="text-[13px] text-secondary">{left >= 0 ? <>נשאר לחיסכון <Money value={left} className="font-semibold text-income" /></> : <>חריגה מההכנסה <Money value={-left} className="font-semibold text-expense" /></>}</span>
            <span className="flex gap-2">
              <button type="button" className="btn-ghost" disabled={busy} onClick={restart}>בטל שינויים</button>
              <button type="button" className="btn-primary" disabled={busy} onClick={() => void recalculate()}><Icon name="repeat" size={15} />{recalcLabel}</button>
            </span>
          </div>
        )}
        {warnings?.filter((w) => w.categoryId === null).map((w) => <div key={w.message} className="mt-2 rounded-xl alert-critical p-2 text-sm text-[var(--critical-ink)]">{w.message}</div>)}
        {warnings && !warnings.length && <div className="mt-2 rounded-xl surface-2 p-2 text-sm text-income">לא נמצאו בעיות בתוכנית.</div>}
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="btn-outline" onClick={async () => setWarnings(await post('/api/budgets/check', { plan: d.items.map((x) => ({ categoryId: x.categoryId, amount: amount(x) })), income: d.income }))}>בדוק תוכנית</button>
          <button className="btn-primary" disabled={!existing.data} onClick={async () => {
            const chosen = d.items.filter((x) => amount(x) > 0);
            const same = (id: string) => existing.data!.find((b) => b.category_ids.length === 1 && b.category_ids[0] === id);
            const updates = chosen.filter((x) => same(x.categoryId)).length;
            const warn = left < 0 ? `שים לב: התוכנית גבוהה מההכנסה ב-${ils(-left)}. ` : '';
            if (!(await fb.confirm(`${warn}ליצור ${chosen.length - updates} תקציבים${updates ? ` ולעדכן ${updates} קיימים` : ''}?`))) return;
            for (const x of chosen) {
              const old = same(x.categoryId);
              const body = { name: old?.name ?? byId.get(x.categoryId)?.name ?? 'תקציב', categoryIds: [x.categoryId], amount: amount(x), rollover: !!old?.rollover };
              if (old) await put(`/api/budgets/${old.id}`, body); else await post('/api/budgets', body);
            }
            existing.reload();
            fb.toast('התקציבים נשמרו');
          }}>שמור כתקציבים</button>
        </div>
      </Card>
    </div>
  );
}

/** What is behind one line of the plan: each month's spending (tap to filter) and the transactions, sortable. */
function PlanCategorySheet({ item, onClose }: { item: Plan['items'][number]; onClose: () => void }) {
  const [month, setMonth] = useState<string | null>(null);
  const top = Math.max(1, ...item.monthly.map((m) => Math.abs(m.amount)));
  const monthName = (m: string) => new Date(`${m}-15`).toLocaleDateString('he-IL', { month: 'short', year: '2-digit' });
  return (
    <TxnListSheet sortable byMonth={!month} onClose={onClose} title={<span className="inline-flex items-center gap-2"><CategoryName id={item.categoryId} /> · {month ? monthName(month) : 'כל התנועות'}</span>}
      query={`categories=${item.categoryId}&categoryTree=false${month ? `&month=${month}` : ''}`}
      header={
        <div className="mb-3">
          <p className="mb-2 text-[13px] text-secondary">{item.explanation}</p>
          <div className="rounded-2xl border hairline p-2.5">
            <div className="mb-1 text-xs text-muted">לפי זה חושבה התוכנית. לחץ על חודש כדי לראות רק אותו. הסכומים כאן הם כפי שנספרים בסטטיסטיקה, ולכן ברשימה המלאה עשויות להופיע גם תנועות שלא נספרות.</div>
            {item.monthly.map((m) => (
              <button key={m.month} type="button" aria-pressed={month === m.month} className="block w-full rounded-lg px-1.5 py-1 text-start text-[13px] hover:surface-2" style={month === m.month ? { boxShadow: 'inset 0 0 0 2px var(--brand-a)' } : undefined} onClick={() => setMonth(month === m.month ? null : m.month)}>
                <span className="flex justify-between gap-3"><span>{monthName(m.month)}</span><Money value={m.amount} className="font-semibold" /></span>
                <span className="mt-0.5 block h-1 overflow-hidden rounded-full surface-3"><span className="block h-full rounded-full" style={{ width: `${(Math.abs(m.amount) / top) * 100}%`, background: m.amount < 0 ? 'var(--good)' : 'var(--brand-a)' }} /></span>
              </button>
            ))}
          </div>
          {month && <button type="button" className="btn-ghost mt-1 !py-1 text-xs" onClick={() => setMonth(null)}>הצג את כל החודשים</button>}
        </div>
      } />
  );
}

function Coach() {
  const c = useApi<{ value: { input: { months: string[]; savingsShare: number }; advice: { summary: string; deficitDrivers?: string[]; recommendations: { category: string; currentAvg?: number; suggested: number; monthlySaving?: number; why: string }[] } } } | null>('/api/coach');
  const [busy, setBusy] = useState(false);
  return (
    <div className="space-y-3">
      <Card title="מאמן חיסכון (Gemini, על נתונים מצרפיים בלבד)" actions={!MEMBER && <button className="btn-outline" disabled={busy} onClick={async () => { setBusy(true); try { await post('/api/coach/run'); c.reload(); } finally { setBusy(false); } }}>{busy ? 'מנתח…' : 'נתח עכשיו'}</button>}>
        {/* The stored analysis can be partial (AI error, older format): never assume a field exists. */}
        {!c.data?.value?.advice ? <Empty>עדיין אין ניתוח לחודש הזה{c.data?.value ? ' (הניתוח האחרון לא הושלם)' : ''}</Empty> : (
          <div className="space-y-2 text-sm">
            <p>{c.data.value.advice.summary ?? ''}</p>
            {c.data.value.advice.deficitDrivers?.length ? <div><b>מה גרם לגירעון:</b> {c.data.value.advice.deficitDrivers.join(' · ')}</div> : null}
            <table className="data"><thead><tr><th>קטגוריה</th><th>ממוצע לחודש</th><th>יעד מוצע</th><th>חיסכון</th><th>למה</th></tr></thead>
              <tbody>{(c.data.value.advice.recommendations ?? []).map((r, i) => <tr key={i}><td>{r.category}</td><td><Money value={r.currentAvg} /></td><td><Money value={r.suggested} /></td><td className="text-[var(--good-ink)]"><Money value={r.monthlySaving} /></td><td className="text-xs">{r.why}</td></tr>)}</tbody></table>
          </div>
        )}
      </Card>
      {!MEMBER && <Card title="רמת הכרחיות של הקטגוריות">
        <p className="mb-2 text-xs text-muted">קובעת מה המאמן מציע לצמצם (רק גמיש). אפשר לשנות במסך הקטגוריות, או לבקש הצעה מה-AI.</p>
        <EssentialityAdvisor />
      </Card>}
    </div>
  );
}

const ESS_HE: Record<string, string> = { essential: 'הכרחי', important: 'חשוב', flexible: 'גמיש' };

/** Asks Gemini, shows what it would change, and applies only what is left ticked. */
function EssentialityAdvisor() {
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<{ categoryId: string; name: string; parent: string | null; current: string; essentiality: string; why: string | null }[] | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const fb = useFeedback();
  const changes = rows?.filter((r) => r.essentiality !== r.current) ?? [];
  const chosen = changes.filter((r) => !off.has(r.categoryId));
  return (
    <div>
      <button className="btn-outline" disabled={busy} onClick={async () => {
        setBusy(true); setError(null); setRows(null); setOff(new Set());
        try { setRows(await post('/api/essentiality/suggest')); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
      }}>{busy ? 'Gemini עובר על הקטגוריות…' : 'הצע רמות הכרחיות'}</button>
      {error && <div className="mt-2 rounded-xl alert-critical p-2.5 text-sm text-[var(--critical-ink)]">{error}</div>}
      {rows && !changes.length && <div className="mt-2 text-sm text-secondary">Gemini עבר על {rows.length} קטגוריות ומסכים עם הרמות הקיימות.</div>}
      {changes.length > 0 && (
        <div className="mt-3">
          <p className="mb-1 text-sm text-secondary">{changes.length} שינויים מוצעים (מתוך {rows!.length} קטגוריות). הסר סימון ממה שלא מתאים:</p>
          <div className="max-h-[50vh] divide-y divide-[var(--line)] overflow-auto">{changes.map((r) => (
            <label key={r.categoryId} className="flex items-center gap-3 py-2 text-sm">
              <input type="checkbox" checked={!off.has(r.categoryId)} onChange={() => setOff((o) => { const n = new Set(o); if (n.has(r.categoryId)) n.delete(r.categoryId); else n.add(r.categoryId); return n; })} />
              <span className="min-w-0 flex-1"><CategoryName id={r.categoryId} />{r.why && <span className="block text-xs text-muted">{r.why}</span>}</span>
              <span className="shrink-0 text-xs"><span className="text-muted">{ESS_HE[r.current]}</span> ← <b>{ESS_HE[r.essentiality]}</b></span>
            </label>
          ))}</div>
          <button className="btn-primary mt-2" disabled={!chosen.length} onClick={async () => {
            for (const r of chosen) await patch(`/api/categories/${r.categoryId}`, { essentiality: r.essentiality });
            fb.toast(`עודכנו ${chosen.length} קטגוריות`); setRows(null);
          }}>החל {chosen.length} שינויים</button>
        </div>
      )}
    </div>
  );
}

function Goals() {
  const g = useApi<Goal[]>('/api/goals');
  const accounts = useApi<{ id: string; displayName: string }[]>('/api/accounts');
  const [f, setF] = useState({ title: '', targetAmount: '', targetDate: '', linkedAccountId: '' });
  if (!g.data) return <Spinner />;
  return (
    <div className="space-y-3">
      <div className="grid gap-3 md:grid-cols-2">{g.data.map((x) => (
        <Card key={x.id} title={x.title} actions={!MEMBER && <button className="btn-ghost text-xs" onClick={async () => { await del(`/api/goals/${x.id}`); g.reload(); }}>מחק</button>}>
          <div className="mb-1 flex justify-between text-sm"><span><Money value={x.saved} /> / <Money value={Number(x.target_amount)} /></span><span>{x.pct}%</span></div>
          <Progress value={x.saved} max={Number(x.target_amount)} danger={1000} />
          {x.target_date && <div className="mt-1 text-xs text-muted">יעד: {x.target_date}</div>}
        </Card>
      ))}</div>
      {MEMBER && !g.data.length && <Empty icon="target">אין עדיין יעדים</Empty>}
      {!MEMBER && <Card title="יעד חדש">
        <div className="grid gap-2 md:grid-cols-4">
          <input className="input" placeholder="שם" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
          <input className="input" dir="ltr" placeholder="סכום" value={f.targetAmount} onChange={(e) => setF({ ...f, targetAmount: e.target.value })} />
          <input type="date" className="input" value={f.targetDate} onChange={(e) => setF({ ...f, targetDate: e.target.value })} />
          <select className="input" value={f.linkedAccountId} onChange={(e) => setF({ ...f, linkedAccountId: e.target.value })}><option value="">בלי חשבון מקושר</option>{accounts.data?.map((a) => <option key={a.id} value={a.id}>{a.displayName}</option>)}</select>
        </div>
        <button className="btn-primary mt-2" onClick={async () => { await post('/api/goals', { title: f.title, targetAmount: Number(f.targetAmount), targetDate: f.targetDate || null, linkedAccountId: f.linkedAccountId || null }); g.reload(); }}>הוסף</button>
      </Card>}
    </div>
  );
}
