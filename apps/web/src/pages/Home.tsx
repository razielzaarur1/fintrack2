import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { post } from '../lib/api.ts';
import { date, ils, isoDay, pct } from '../lib/format.ts';
import { useApi, useCategories, useMutationTick } from '../lib/hooks.ts';
import { MEMBER } from '../lib/mode.ts';
import { Avatar, Badge, Card, Empty, HowButton, Meter, Modal, Money, Segmented, Skeleton, Spinner, Stat, Status } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { CalendarHeat, ForecastChart, Legend, Sparkline, useTheme, type ForecastDay } from '../components/charts.tsx';
import { ExplainModal, FinqlChart, isEmptyMetric, type MetricResult } from '../components/FinqlView.tsx';
import { SliceSheet } from '../components/SliceSheet.tsx';
import { pieTotals } from '../lib/pie.ts';

interface Overview {
  month: string;
  incomeProjection?: { actual: number; expected: { label: string; amount: number; date: string | null; basis: string }[]; projected: number; projectedSavingsRate: number | null };
  range: { start: string; end: string };
  current: { income: number; expense: number; net: number; savings: number; savingsRate: number | null; fixed: number; variable: number; pending: number; byEssentiality: Record<string, number> };
  previous: { expense: number; income: number };
  average: { income: number; expense: number; type: string; months: number };
  burn: { daysElapsed: number; daysTotal: number; perDay: number; projectedExpense: number; spentByNow: number; usualByNow: number | null; paceMonths: number };
  howCalculated: string;
}
interface Account { id: string; kind: string; displayName: string; showBalance: boolean; overdraftLimit?: number; balance: { balance_actual: string; available_credit: string | null; as_of: string } | null }
interface CardProj { accountId: string; name: string; chargeDate: string; known: number; knownInstallments: number; average: number; typicalShareByNow: number; paceProjection: number | null; projected: number; remaining: number; cycles: number; explanation: string }
interface Forecast { accountId: string; cards?: CardProj[]; days: ForecastDay[]; lowest: { date: string; balance: number; causes: { label: string; amount: number }[] }; alerts: { type: string; message: string; daysUntil: number }[]; stale: boolean }
interface Def { id: string; name: string; source_text: string; placement: { key?: string; visible?: boolean; order?: number } | null }
interface ReviewItem { id: string; kind: string; txnId: string | null; amount: number | null; merchant: string | null }
interface Budget { id: string; name: string; amount: string; spent: number; pct: number | null }

const REVIEW_KIND: Record<string, string> = { link_choice: 'באיזה מהם מדובר?', uncategorized: 'ללא סיווג', income_unclassified: 'הכנסה לא מסווגת', low_confidence: 'ביטחון נמוך', pending_match: 'התאמת זמנית', balance_limit: 'יתרה ומסגרת', pending_old: 'זמנית ישנה', duplicate: 'כפילות' };
// Shown elsewhere on the home screen (hero cards / the monthly breakdown): not repeated as widgets.
const HERO_KEYS = new Set(['trend', 'by_parent', 'daily', 'by_category', 'essentiality', 'fixed_variable']);

function greeting(): string {
  const h = new Date().getHours();
  return h < 5 ? 'לילה טוב' : h < 12 ? 'בוקר טוב' : h < 17 ? 'צהריים טובים' : h < 21 ? 'ערב טוב' : 'לילה טוב';
}

/** Runs a FinQL metric; `asOf` (YYYY-MM) makes "this month" / "last N months" relative to that month. */
function useMetric(source: string | undefined, asOf: string | null = null): { m: MetricResult | null; err: string | null } {
  const [m, setM] = useState<MetricResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const tick = useMutationTick();
  const [last, setLast] = useState('');
  useEffect(() => {
    if (!source) return;
    let live = true;
    // A live refresh (same metric, data changed) keeps the old numbers on screen until the new ones arrive.
    const key = `${source}|${asOf}`;
    if (key !== last) { setM(null); setLast(key); }
    setErr(null);
    post<{ ok: boolean; metrics?: MetricResult[]; issues?: { message: string }[] }>('/api/finql/run', { source, asOf })
      .then((r) => { if (live) (r.ok ? setM(r.metrics![0]!) : setErr(r.issues?.[0]?.message ?? 'שגיאה')); })
      .catch((e: Error) => live && setErr(e.message));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, asOf, tick]);
  return { m, err };
}

export const shiftYm = (ym: string, d: number) => { const [y, m] = ym.split('-').map(Number) as [number, number]; const x = new Date(y, m - 1 + d, 1); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`; };
export const monthName = (ym: string) => new Date(`${ym}-15`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric' });

/** ‹ month › – every number on the page follows it (summary, categories, charts). */
const MONTHS_SHORT = ['ינו׳', 'פבר׳', 'מרץ', 'אפר׳', 'מאי', 'יוני', 'יולי', 'אוג׳', 'ספט׳', 'אוק׳', 'נוב׳', 'דצמ׳'];

export function MonthPicker({ month, current, range, onChange }: { month: string; current: string | null; range: { start: string; end: string }; onChange: (m: string | null) => void }) {
  const isCurrent = !current || month === current;
  const [open, setOpen] = useState(false);
  const [year, setYear] = useState(() => Number(month.slice(0, 4)));
  const maxYm = current ?? month;
  const pick = (ym: string) => { setOpen(false); onChange(ym === current ? null : ym); };
  useEffect(() => { if (open) setYear(Number(month.slice(0, 4))); }, [open, month]);
  return (
    <div className="relative flex items-center gap-1">
      <div className="card flex items-center gap-1 !rounded-2xl !p-1">
        <button className="btn-ghost size-8 !p-0" onClick={() => onChange(shiftYm(month, -1))} aria-label="חודש קודם">→</button>
        <button className="flex items-center gap-2 rounded-xl px-1.5 py-1 text-sm font-semibold hover:surface-2" onClick={() => setOpen((o) => !o)} aria-expanded={open} title="בחר חודש">
          <Icon name="cal" size={16} />{monthName(month)}<span className="num hidden font-normal text-muted sm:inline">{date(range.start).slice(0, 5)}–{date(range.end).slice(0, 5)}</span><Icon name="arrowDown" size={14} className="text-muted" />
        </button>
        <button className="btn-ghost size-8 !p-0" disabled={isCurrent} onClick={() => onChange(current && shiftYm(month, 1) === current ? null : shiftYm(month, 1))} aria-label="חודש הבא">←</button>
      </div>
      {!isCurrent && <button className="btn-outline !py-1.5 text-xs" onClick={() => onChange(null)}>לחודש הנוכחי</button>}
      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className="card absolute start-0 top-full z-40 mt-2 w-[290px] !p-3 shadow-[var(--shadow-lg,var(--shadow))]">
            <div className="mb-2 flex items-center justify-between">
              <button className="btn-ghost size-8 !p-0" onClick={() => setYear((y) => y - 1)} aria-label="שנה קודמת">→</button>
              <span className="num font-semibold">{year}</span>
              <button className="btn-ghost size-8 !p-0" disabled={year >= Number(maxYm.slice(0, 4))} onClick={() => setYear((y) => y + 1)} aria-label="שנה הבאה">←</button>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {MONTHS_SHORT.map((l, i) => {
                const ym = `${year}-${String(i + 1).padStart(2, '0')}`;
                const sel = ym === month;
                const future = ym > maxYm;
                return <button key={ym} disabled={future} onClick={() => pick(ym)} className="rounded-xl py-2 text-sm transition disabled:opacity-30" style={{ background: sel ? 'var(--brand-a)' : 'var(--surface-2)', color: sel ? '#fff' : undefined, fontWeight: sel || ym === current ? 600 : 400, outline: ym === current && !sel ? '1.5px solid var(--brand-a)' : undefined }}>{l}</button>;
              })}
            </div>
            <div className="mt-2.5 flex flex-wrap gap-1.5 border-t hairline pt-2.5 text-xs">
              {[['החודש', 0], ['לפני חודש', -1], ['לפני 3', -3], ['לפני 6', -6], ['לפני שנה', -12]].map(([l, d]) => <button key={l as string} className="chip !px-2.5 !py-1" onClick={() => pick(shiftYm(maxYm, d as number))}>{l as string}</button>)}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export function HomePage() {
  const t = useTheme();
  const nav = useNavigate();
  const [horizon, setHorizon] = useState<string>(() => localStorage.getItem('ft_horizon') ?? '30');
  const horizonDays = Number(horizon);
  const [showChart, setShowChart] = useState(() => localStorage.getItem('ft_forecast_chart') === '1');
  const [slice, setSlice] = useState<{ title: string; source: string; keys?: (string | null)[] | null; month?: string | null } | null>(null);
  const [sp, setSp] = useSearchParams();
  const asOf = /^\d{4}-\d{2}$/.test(sp.get('m') ?? '') ? sp.get('m') : null;
  const setMonth = (m: string | null) => { const n = new URLSearchParams(sp); if (m) n.set('m', m); else n.delete('m'); setSp(n, { replace: true }); };
  const ov = useApi<Overview>(`/api/stats/overview${asOf ? `?month=${asOf}` : ''}`);
  const cur = useApi<Overview>(asOf ? '/api/stats/overview' : null);
  const accounts = useApi<Account[]>('/api/accounts');
  const forecast = useApi<Forecast[]>(`/api/forecast?days=${horizonDays}`);
  const review = useApi<{ counts: Record<string, number>; items: ReviewItem[] }>(MEMBER ? null : '/api/review');
  const findings = useApi<{ id: string; severity: string; title: string }[]>(MEMBER ? null : '/api/findings');
  const budgets = useApi<Budget[]>('/api/budgets');
  const defs = useApi<Def[]>('/api/finql/definitions');
  const coach = useApi<{ value: { advice?: { summary?: string; recommendations?: { category: string; suggested: number; monthlySaving?: number; why: string }[] } } } | null>('/api/coach');
  const [explain, setExplain] = useState<string | null>(null);
  const [howText, setHowText] = useState<string | null>(null);

  const [accId, setAccId] = useState<string | null>(null);
  const o = ov.data;
  const byKey = (k: string) => defs.data?.find((d) => d.placement?.key === k);
  const trend = useMetric(byKey('trend')?.source_text, asOf);
  const parent = useMetric(byKey('by_parent')?.source_text, asOf);
  const daily = useMetric(byKey('daily')?.source_text, asOf);
  const reviewN = Object.values(review.data?.counts ?? {}).reduce((a, b) => a + b, 0);

  const series = useMemo(() => {
    const rows = trend.m?.rows ?? [];
    const months = [...new Set(rows.map((r) => r.month ?? ''))].sort();
    const pick = (label: string) => months.map((mo) => Math.abs(rows.find((r) => r.month === mo && (r.label ?? r.key) === label)?.value ?? 0));
    return { income: pick('הכנסה'), expense: pick('הוצאה') };
  }, [trend.m]);

  const balAccounts = (accounts.data ?? []).filter((a) => a.showBalance && a.balance && ['checking', 'savings', 'prepaid', 'wallet'].includes(a.kind));
  const checking = balAccounts.filter((a) => a.kind === 'checking');
  const hero = checking.find((a) => a.id === accId) ?? checking[0] ?? balAccounts[0];
  const fc = forecast.data?.find((f) => f.accountId === hero?.id);
  const alerts = forecast.data?.flatMap((f) => f.alerts.map((a) => ({ ...a, accountId: f.accountId }))) ?? [];
  const afterIncome = fc?.days.find((d) => d.date > fc.lowest.date && d.events.some((e) => e.source === 'income'));
  const monthPct = o ? (o.burn.daysElapsed / o.burn.daysTotal) * 100 : 0;
  // Against what was really spent by this day in earlier months: rent on the 1st is not spread over the month.
  const expDelta = o?.burn.usualByNow ? Math.round(((o.burn.spentByNow - o.burn.usualByNow) / o.burn.usualByNow) * 100) : null;
  const daysLeft = o ? o.burn.daysTotal - o.burn.daysElapsed : 0;
  // Signed: a category whose refunds exceed its purchases must lower the total, exactly like the summary and the breakdown.
  const parentSlices = (parent.m?.rows ?? []).map((r) => ({ key: r.key, label: r.label ?? r.key ?? 'ללא קטגוריה', value: r.value ?? 0 })).filter((r) => Math.abs(r.value) >= 0.005);

  return (
    <div className="space-y-[18px]">
      <PageTitle sub={o ? (asOf ? <>מציג את {monthName(o.month)} · הוצאות {ils(o.current.expense)} · הכנסות {ils(o.current.income)}</> : <>נשארו {daysLeft} ימים בחודש{expDelta !== null && Number.isFinite(expDelta) ? <> · ההוצאות שלך {expDelta <= 0 ? 'נמוכות' : 'גבוהות'} ב-{Math.abs(expDelta)}% מהרגיל לנקודה הזו בחודש</> : null}</>) : null}
        actions={o && <MonthPicker month={o.month} current={asOf ? cur.data?.month ?? null : o.month} range={o.range} onChange={setMonth} />}>
        {greeting()}
      </PageTitle>

      {/* Critical findings (e.g. access to the real data detected by the watchdog) stay on top, loud, until handled. */}
      {findings.data?.filter((f) => f.severity === 'critical').map((f) => (
        <Link key={f.id} to="/findings" className="ft-pulse flex items-center gap-3.5 rounded-2xl border-2 p-4 text-[15px] font-bold" style={{ background: 'color-mix(in oklab, var(--critical) 26%, var(--surface-1))', borderColor: 'var(--critical)', color: 'var(--critical-ink)' }}>
          <span className="grid size-11 shrink-0 place-items-center rounded-xl" style={{ background: 'var(--critical)', color: 'white' }}><Icon name="alert" size={22} /></span>
          <span className="min-w-0 flex-1">{f.title}<span className="block text-[12.5px] font-normal text-secondary">לחץ לפרטים ולסימון "טופל"</span></span>
        </Link>
      ))}

      {alerts.map((a, i) => (
        <div key={i} className="ft-in flex items-center gap-3.5 rounded-2xl border p-4" style={{ background: 'linear-gradient(90deg, color-mix(in oklab, var(--critical) 14%, var(--surface-1)), var(--surface-1))', borderColor: 'color-mix(in oklab, var(--critical) 28%, transparent)' }}>
          <span className="grid size-10 shrink-0 place-items-center rounded-xl" style={{ background: 'color-mix(in oklab, var(--critical) 18%, transparent)', color: 'var(--critical)' }}><Icon name="alert" size={20} /></span>
          <div className="min-w-0 flex-1"><b className="font-semibold">{a.message}</b><p className="mt-0.5 text-[13px] text-secondary">בעוד {a.daysUntil} ימים · {accounts.data?.find((x) => x.id === a.accountId)?.displayName}</p></div>
          <Link to="/cashflow" className="btn-outline !py-1.5 text-xs">פרטים</Link>
        </div>
      ))}

      <div className="grid grid-cols-12 gap-[18px]">
        {/* Hero: real balance + forecast */}
        <article className="card col-span-12 overflow-hidden !px-5 !pt-6 sm:!px-7" style={{ background: 'radial-gradient(600px 240px at 100% 0%, color-mix(in oklab, var(--brand-a) 16%, transparent), transparent 70%), var(--surface-1)' }}>
          {!accounts.data ? <Skeleton className="h-64" /> : !hero ? <Empty icon="bank">עוד אין יתרה. אחרי הסריקה הראשונה של חשבון עו"ש תופיע כאן היתרה האמיתית והתחזית. {!MEMBER && <Link to="/accounts" className="btn-primary mt-2">חיבור חשבון</Link>}</Empty> : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-[13.5px] text-secondary">יתרה אמיתית · {hero.displayName}<Badge tone="green" icon="check">בלי המסגרת</Badge>{fc?.stale && <Badge tone="amber" icon="alert">מהסריקה האחרונה</Badge>}</div>
                  <Money value={Number(hero.balance!.balance_actual)} className="mt-1.5 mb-1 inline-block text-[44px] font-bold leading-none tracking-tight sm:text-[54px]" />
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-[13.5px] text-secondary">
                    {hero.balance!.available_credit !== null && <span>מסגרת פנויה <b className="money text-primary">{ils(Number(hero.balance!.available_credit))}</b></span>}
                    {fc && <span>· שפל צפוי <b className="money" style={{ color: fc.lowest.balance < 0 ? 'var(--critical-ink)' : 'var(--text-primary)' }}>{ils(fc.lowest.balance / 100)}</b> ב-{date(fc.lowest.date).slice(0, 5)}</span>}
                    {afterIncome && <span>· אחרי הכנסה ({date(afterIncome.date).slice(0, 5)}) <b className="money text-primary">{ils(afterIncome.balance / 100)}</b></span>}
                  </div>
                </div>
                <div className="flex flex-col items-end gap-2">
                  <Segmented value={horizon} onChange={(v) => { setHorizon(v); localStorage.setItem('ft_horizon', v); }} options={[{ id: '7', label: '7 ימים' }, { id: '30', label: '30 ימים' }, { id: '90', label: '90 ימים' }, { id: '180', label: 'חצי שנה' }]} />
                  <HowButton onClick={() => setHowText('התחזית מחושבת על היתרה האמיתית (בלי המסגרת).\n\nידוע בוודאות: חיובי כרטיס שחברת האשראי כבר רשמה לתאריך החיוב, תשלומים, חיובים קבועים (בתאריך המוקדם) והכנסות קבועות מאושרות (בתאריך המאוחר).\n\nהערכה: המשך חיוב הכרטיס לפי הקצב הרגיל שלך מול הממוצע, חיובי כרטיס של החודשים הבאים לפי הממוצע, משכורת שזוהתה אך לא אושרה, הכנסות נוספות והוצאות משתנות מהעו"ש לפי ממוצע 3 החודשים האחרונים.\n\nהתראות לטלגרם נשלחות רק לפי החלק הוודאי.')} />
                </div>
              </div>
              {checking.length > 1 && <div className="mt-3 flex flex-wrap gap-1.5">{checking.map((a) => <button key={a.id} onClick={() => setAccId(a.id)} className="chip" style={a.id === hero.id ? { background: 'color-mix(in oklab, var(--brand-a) 18%, transparent)', color: 'var(--text-primary)' } : { background: 'var(--surface-2)', color: 'var(--text-secondary)' }}>{a.displayName}</button>)}</div>}
              {fc ? (
                <div className="mt-3 rounded-2xl border hairline surface-2 px-3.5 py-2.5">
                  {/* One plain sentence first; the chart is optional (it was big and hard to read). */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[13.5px]">
                    <span>
                      תחזית ל-{horizonDays} ימים: היתרה תרד עד <b className="money" style={{ color: fc.lowest.balance < 0 ? 'var(--critical-ink)' : 'var(--text-primary)' }}>{ils(fc.lowest.balance / 100)}</b> ב-{date(fc.lowest.date).slice(0, 5)}
                      {fc.lowest.causes.length > 0 && <span className="text-muted"> · בעיקר בגלל {fc.lowest.causes.slice(0, 2).map((c) => `${c.label} (${ils(Math.abs(c.amount) / 100)})`).join(', ')}</span>}
                    </span>
                    <button className="btn-ghost !py-1 text-xs" onClick={() => { const v = !showChart; setShowChart(v); localStorage.setItem('ft_forecast_chart', v ? '1' : '0'); }}>{showChart ? 'הסתר גרף' : 'הצג גרף'}</button>
                  </div>
                  {(() => {
                    // Known (listed by the bank / card company, approved fixed items) vs estimated (pace, averages, expected income).
                    const EST = new Set(['card_estimate', 'income_estimate', 'avg_income', 'avg_expense']);
                    const evs = fc.days.slice(0, horizonDays + 1).flatMap((d) => d.events);
                    const sum = (f: (e: ForecastDay['events'][number]) => boolean) => evs.filter(f).reduce((a, e) => a + e.amount, 0) / 100;
                    const kOut = sum((e) => !EST.has(e.source) && e.amount < 0), kIn = sum((e) => !EST.has(e.source) && e.amount > 0);
                    const eOut = sum((e) => EST.has(e.source) && e.amount < 0), eIn = sum((e) => EST.has(e.source) && e.amount > 0);
                    return (
                      <div className="mt-2 grid grid-cols-2 gap-2 text-[12.5px]">
                        <div className="rounded-xl bg-[var(--surface-1)] px-2.5 py-1.5"><div className="text-muted">ידוע בוודאות</div><div>יוצא <b className="money">{ils(-kOut)}</b> · נכנס <b className="money">{ils(kIn)}</b></div></div>
                        <div className="rounded-xl px-2.5 py-1.5" style={{ border: '1px dashed var(--line-2)' }}><div className="text-muted">הערכה (קצב / ממוצע / משכורת צפויה)</div><div>יוצא <b className="money">{ils(-eOut)}</b> · נכנס <b className="money">{ils(eIn)}</b></div></div>
                      </div>
                    );
                  })()}
                  {fc.cards && fc.cards.length > 0 && (
                    <div className="mt-2 space-y-1.5">
                      {fc.cards.map((c) => (
                        <button key={c.accountId} className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-xl bg-[var(--surface-1)] px-2.5 py-1.5 text-start text-[12.5px]" onClick={() => setHowText(`${c.name} – חיוב ב-${date(c.chargeDate)}\n\nכבר רשום אצל חברת האשראי: ${ils(c.known / 100)} (מתוכם תשלומים ${ils(c.knownInstallments / 100)}).\nצפי סופי: ${ils(c.projected / 100)}.\n\n${c.explanation}`)}>
                          <Icon name="card" size={14} className="text-muted" /><b>{c.name}</b><span className="text-muted">· {date(c.chargeDate).slice(0, 5)}</span>
                          <span>רשום <b className="money">{ils(c.known / 100)}</b></span>
                          {c.remaining > 0 && <span>· צפי סופי <b className="money rounded px-1" style={{ border: '1px dashed var(--s2)' }}>{ils(c.projected / 100)}</b></span>}
                          <span className="ms-auto text-[11px] text-[var(--brand-a)]">איך?</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {showChart && <>
                    <div className="mt-2"><ForecastChart days={fc.days.slice(0, horizonDays + 1)} overdraft={hero.overdraftLimit || undefined} /></div>
                    <Legend items={[{ color: t['--s1'], label: 'יתרה צפויה' }, { color: t['--critical'], label: 'קו אפס', dashed: true }, { color: t['--s3'], label: 'הכנסה צפויה' }, { color: t['--s2'], label: 'חיוב כרטיס' }, { color: t['--text-muted'], label: 'קבוע / תשלום' }]} />
                  </>}
                </div>
              ) : <p className="mt-3 text-sm text-muted">אין תחזית לחשבון הזה.</p>}
              {balAccounts.length > 1 && (
                <div className="mt-4 flex gap-2.5 overflow-x-auto border-t hairline pt-4">
                  {balAccounts.filter((a) => a.id !== hero.id).map((a) => (
                    <button key={a.id} onClick={() => (a.kind === 'checking' ? setAccId(a.id) : nav('/accounts'))} className="card-flat min-w-[150px] shrink-0 text-start">
                      <div className="truncate text-[12px] text-muted">{a.displayName}</div>
                      <Money value={Number(a.balance!.balance_actual)} className="text-[17px] font-bold" />
                      {a.balance!.available_credit !== null && <div className="text-[11px] text-muted">מסגרת פנויה {ils(Number(a.balance!.available_credit))}</div>}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </article>

        {/* KPIs */}
        {!o ? [0, 1, 2, 3].map((i) => <Skeleton key={i} className="col-span-6 h-36 lg:col-span-3" />) : <>
          <Stat className="col-span-6 lg:col-span-3" onClick={() => setSlice({ title: `הכנסות · ${monthName(o.month)}`, source: BREAKDOWN_INC })} dot={t['--s3']} label="הכנסות בפועל" value={ils(o.current.income)} sub={o.incomeProjection?.expected.length ? <span className="flex flex-col gap-0.5">
            <span>צפי לחודש <b className="money rounded px-1" style={{ border: '1px dashed var(--s3)', color: 'var(--text-primary)' }}>{ils(o.incomeProjection.projected)}</b></span>
            {o.incomeProjection.expected.slice(0, 2).map((e, i) => <span key={i} className="text-[11.5px]">+ {e.label} {ils(e.amount)}{e.date ? ` · ~${date(e.date).slice(0, 5)}` : ''} <i>(צפוי)</i></span>)}
          </span> : <>ממוצע {ils(o.average.income)}</>}><Sparkline data={series.income} color={t['--s3']} /></Stat>
          <Stat className="col-span-6 lg:col-span-3" onClick={() => setSlice({ title: `הוצאות · ${monthName(o.month)}`, source: BREAKDOWN_EXP })} dot={t['--s2']} label="הוצאות" value={ils(o.current.expense)} sub={<>
            {expDelta !== null && Number.isFinite(expDelta) && <span className="num inline-flex items-center gap-0.5 rounded-full px-1.5 text-[12px] font-semibold" style={expDelta <= 0 ? { color: 'var(--good-ink)', background: 'color-mix(in oklab, var(--good) 12%, transparent)' } : { color: 'var(--critical-ink)', background: 'color-mix(in oklab, var(--critical) 12%, transparent)' }}>{expDelta <= 0 ? '▼' : '▲'} {Math.abs(expDelta)}%</span>}
            <span>קודם {ils(o.previous.expense)}</span>{o.current.pending ? <span>· <span className="pending money">{ils(o.current.pending)}</span> זמניות</span> : null}</>}><Sparkline data={series.expense} color={t['--s2']} /></Stat>
          {/* Mid-month, before the salary arrives, a savings rate like −405% is noise: wait for real income. */}
          {(() => {
            const early = o.average.income > 0 && o.current.income < o.average.income * 0.5;
            return (
              <Stat className="col-span-6 lg:col-span-3" onClick={() => setExplain(SAVINGS_RATE)} dot={t['--s7']} label={early && o.incomeProjection?.projectedSavingsRate != null ? 'שיעור חיסכון (צפי)' : 'שיעור חיסכון'} value={early ? (o.incomeProjection?.projectedSavingsRate != null ? <span className="rounded-lg px-1.5" style={{ border: '1.5px dashed var(--s7)' }}>{pct(o.incomeProjection.projectedSavingsRate)}</span> : '—') : pct(o.current.savingsRate)} sub={early ? <>צפי לפי הכנסה צפויה {ils(o.incomeProjection?.projected ?? 0)} והוצאות צפויות · נטו בפועל עד עכשיו <Money value={o.current.net} colored /></> : <>נטו <Money value={o.current.net} colored /> · מתוכן חיסכון {ils(o.current.savings)} (נספר כקבוע)</>}>
                <div className="mt-3.5"><Meter parts={[{ value: Math.max(0, (early ? o.incomeProjection?.projectedSavingsRate : o.current.savingsRate) ?? 0), color: t['--s7'] }]} /></div>
              </Stat>
            );
          })()}
          <Stat className="col-span-6 lg:col-span-3" onClick={() => nav('/cashflow')} dot={t['--s1']} label="צפי הוצאות לסוף החודש" value={ils(o.burn.projectedExpense)} sub={<>{daysLeft > 0 && o.burn.projectedExpense > o.burn.spentByNow ? <>עוד {ils(Math.round(o.burn.projectedExpense - o.burn.spentByNow))} {o.burn.paceMonths ? 'כמו שיורד בדרך כלל עד סוף החודש' : 'לפי הקצב עד היום'} · </> : null}{o.burn.daysElapsed}/{o.burn.daysTotal} ימים</>}>
            <div className="mt-3.5"><Meter parts={[{ value: monthPct, color: t['--s1'] }]} /></div>
          </Stat>
        </>}

        <Card className="col-span-12 lg:col-span-7" title="הכנסות מול הוצאות · 12 חודשים" actions={byKey('trend') && <HowButton onClick={() => setExplain(byKey('trend')!.source_text)} />}>
          {trend.err ? <div className="text-sm" style={{ color: 'var(--critical-ink)' }}>{trend.err}</div> : trend.m ? <FinqlChart m={trend.m} height={250} onPick={(_k, mo, x) => mo && setSlice({ title: `${x?.label ?? 'הכנסות והוצאות'} · ${monthName(mo)}`, source: byKey('trend')!.source_text, keys: x?.keys ?? null, month: mo })} /> : <Skeleton className="h-60" />}
        </Card>

        <Card className="col-span-12 lg:col-span-5" title={`לאן הלך הכסף${o ? ` · ${new Date(`${o.month}-15`).toLocaleDateString('he-IL', { month: 'long' })}` : ''}`} actions={byKey('by_parent') && <HowButton onClick={() => setExplain(byKey('by_parent')!.source_text)} />}>
          {parent.err ? <div className="text-sm">{parent.err}</div> : !parent.m ? <Skeleton className="h-44" /> : !parentSlices.length ? <Empty icon="chart">אין הוצאות החודש</Empty> : (
            <FinqlChart m={{ ...parent.m, rows: parentSlices.map((x) => ({ key: x.key, label: x.label, month: null, value: x.value })) }} onPick={(_k, _mo, x) => x?.keys && byKey('by_parent') && setSlice({ title: `${x.label ?? 'קטגוריה'} · ${o ? monthName(o.month) : ''}`, source: byKey('by_parent')!.source_text, keys: x.keys })} />
          )}
        </Card>

        {o && <MonthBreakdown asOf={asOf} range={o.range} monthLabel={monthName(o.month)} onOpen={(title, source, key) => setSlice({ title: `${title} · ${monthName(o.month)}`, source, keys: [key] })} />}

        {!MEMBER && <Card className="col-span-12 md:col-span-6 lg:col-span-4" title="תור בדיקה" actions={<Link to="/review"><Badge tone={reviewN ? 'amber' : 'green'} icon="inbox">{reviewN} פריטים</Badge></Link>}>
          {!review.data ? <Spinner /> : !review.data.items.length ? <Empty icon="check">אין מה לבדוק</Empty> : review.data.items.slice(0, 4).map((it) => (
            <Link key={it.id} to={it.txnId ? `/transactions?t=${it.txnId}` : '/review'} className="flex items-center gap-3 border-b hairline py-2.5 last:border-0">
              <Avatar icon={it.kind === 'link_choice' ? 'link' : it.kind.startsWith('pending') ? 'history' : 'tag'} color={it.kind === 'link_choice' ? 'var(--s7)' : 'var(--s4)'} />
              <div className="min-w-0 flex-1"><div className="truncate text-[14px] font-semibold">{it.kind === 'link_choice' ? REVIEW_KIND[it.kind] : (it.merchant ?? REVIEW_KIND[it.kind])}</div><div className="truncate text-[12.5px] text-muted">{REVIEW_KIND[it.kind] ?? it.kind}{it.amount !== null && <> · <Money value={it.amount} /></>}</div></div>
              <span className="btn-outline !px-2.5 !py-1 text-xs">{it.kind === 'link_choice' ? 'בחר' : 'טפל'}</span>
            </Link>
          ))}
        </Card>}

        <Card className={`col-span-12 md:col-span-6 ${MEMBER ? '' : 'lg:col-span-4'}`} title="תקציבים" actions={<Link to="/budgets" className="btn-ghost !py-1 text-xs">הכל</Link>}>
          {!budgets.data ? <Spinner /> : !budgets.data.length ? <Empty icon="target">אין תקציבים. {!MEMBER && <Link to="/budgets" className="underline">הצעות תקציב אוטומטיות</Link>}</Empty> : budgets.data.slice().sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0)).slice(0, 4).map((b) => {
            const p = b.pct ?? (Number(b.amount) ? (b.spent / Number(b.amount)) * 100 : 0);
            const level = p >= 100 ? 'critical' : p > monthPct + 15 ? 'warning' : 'good';
            return (
              <Link key={b.id} to="/budgets" className="block border-b hairline py-2.5 last:border-0 hover:opacity-90">
                <div className="mb-1.5 flex items-center justify-between text-[13.5px]"><span>{b.name}</span><Status level={level}>{level === 'critical' ? 'חריגה' : level === 'warning' ? 'בקצב גבוה' : 'בסדר'}</Status></div>
                <Meter parts={[{ value: p, color: level === 'critical' ? t['--critical'] : level === 'warning' ? t['--warning'] : t['--good'] }]} />
                <div className="mt-1.5 flex justify-between text-[12px] text-muted"><span className="money">{ils(b.spent)} / {ils(Number(b.amount))}</span><span className="num">{Math.round(p)}% · {Math.round(monthPct)}% מהחודש</span></div>
              </Link>
            );
          })}
        </Card>

        <Card className={`col-span-12 ${MEMBER ? 'md:col-span-6' : 'lg:col-span-4'}`} title="הוצאה יומית" actions={byKey('daily') && <HowButton onClick={() => setExplain(byKey('daily')!.source_text)} />}>
          {!o || !daily.m ? <Skeleton className="h-52" /> : <CalendarHeat start={o.range.start} end={o.range.end} today={isoDay()} values={new Map(daily.m.rows.map((r) => [String(r.key ?? r.label).slice(0, 10), r.value ?? 0]))} onPick={(d) => setSlice({ title: `הוצאות ${date(d)}`, source: byKey('daily')!.source_text, keys: [daily.m!.rows.find((r) => String(r.key ?? r.label).slice(0, 10) === d)?.key ?? d] })} />}
        </Card>

        {!MEMBER && <Card className="col-span-12" title="דורש תשומת לב">
          <Link to="/findings" className="flex items-center gap-3 border-b hairline py-2.5"><Avatar icon="search" color="var(--s8)" /><span className="flex-1 font-semibold">ממצאים פתוחים</span><Badge tone={findings.data?.length ? 'red' : 'green'}>{findings.data?.length ?? 0}</Badge></Link>
          {findings.data?.slice(0, 3).map((f) => <Link key={f.id} to="/findings" className="flex items-center gap-2 py-1.5 text-[13px] text-secondary"><Status level={f.severity === 'critical' || f.severity === 'high' ? 'critical' : f.severity === 'medium' ? 'warning' : 'muted'}>{''}</Status><span className="truncate">{f.title}</span></Link>)}
          <Link to="/review" className="mt-1 flex items-center gap-3 border-t hairline pt-2.5"><Avatar icon="inbox" color="var(--s4)" /><span className="flex-1 font-semibold">תור בדיקה</span><Badge tone={reviewN ? 'amber' : 'green'}>{reviewN}</Badge></Link>
        </Card>}

        {coach.data?.value?.advice?.summary && (
          <article className="card col-span-12 flex flex-col gap-4 sm:flex-row sm:items-center" style={{ background: 'linear-gradient(110deg, color-mix(in oklab, var(--brand-a) 13%, var(--surface-1)), var(--surface-1) 60%)' }}>
            <span className="grid size-12 shrink-0 place-items-center rounded-2xl text-white" style={{ background: 'linear-gradient(135deg, var(--brand-a), var(--brand-b))' }}><Icon name="spark" size={22} /></span>
            <div className="flex-1">
              <b>המאמן החודשי</b> · <span className="text-secondary">{coach.data.value.advice.summary}</span>
              {coach.data.value.advice.recommendations?.length ? <ul className="mt-2 space-y-1 text-[13px] text-secondary">{coach.data.value.advice.recommendations.slice(0, 3).map((r, i) => <li key={i}>• <b className="text-primary">{r.category}</b>: עד {ils(r.suggested)}{r.monthlySaving ? ` (חוסך ${ils(r.monthlySaving)} בחודש)` : ''} – {r.why}</li>)}</ul> : null}
            </div>
            {!MEMBER && <Link to="/budgets" className="btn-primary">בנה תוכנית</Link>}
          </article>
        )}

        {defs.data?.filter((d) => d.placement?.visible !== false && !HERO_KEYS.has(d.placement?.key ?? '')).slice(0, 6).map((d) => <Widget key={d.id} def={d} asOf={asOf} hideEmpty onExplain={() => setExplain(d.source_text)} className="col-span-12 lg:col-span-6" />)}
      </div>

      {o && <p className="text-[12px] text-muted">{o.howCalculated}</p>}
      {explain && <ExplainModal source={explain} asOf={asOf} onClose={() => setExplain(null)} />}
      {slice && <SliceSheet title={slice.title} source={slice.source} keys={slice.keys} month={slice.month ?? null} asOf={asOf} onClose={() => setSlice(null)} />}
      <Modal open={!!howText} onClose={() => setHowText(null)} title="איך חושב"><div className="space-y-2.5 text-[14px] leading-relaxed text-secondary">{howText?.split('\n\n').map((para, i) => <p key={i} className={i === 0 ? 'font-semibold text-primary' : ''}>{para.split('\n').map((l, j) => <span key={j} className="block">{l}</span>)}</p>)}</div></Modal>
    </div>
  );
}

const ESS_HE: Record<string, string> = { essential: 'הכרחי', important: 'חשוב', flexible: 'גמיש' };
const ESS_COLOR: Record<string, string> = { essential: 'var(--s1)', important: 'var(--s7)', flexible: 'var(--s4)' };
const BREAKDOWN_EXP = 'metric "פירוט הוצאות" where bucket = expense value sum(spend) by category period this month show table limit 300';
const BREAKDOWN_INC = 'metric "פירוט הכנסות" where bucket = income value sum(earn) by category period this month show table limit 300';
const BY_PARENT_EXP = 'metric "הוצאות לפי קטגוריה ראשית" where bucket = expense value sum(spend) by parent_category period this month show table limit 300';
const BY_PARENT_INC = 'metric "הכנסות לפי קטגוריה ראשית" where bucket = income value sum(earn) by parent_category period this month show table limit 300';
const SAVINGS_RATE = 'metric "שיעור חיסכון" value (sum(earn) - sum(spend) + sum(spend where is_savings = true)) / sum(earn) * 100 period this month show number';
const BY_ESS = 'metric "הוצאות לפי הכרחיות" where bucket = expense value sum(spend) by essentiality period this month show table';

/**
 * "What did I spend on this month": every category (not only the top 4), grouped by parent category or by
 * essentiality, expandable. Amounts keep their sign: a category whose refunds exceed its purchases is negative
 * and REDUCES the total – exactly like the summary and the pie (they all read the same ledger).
 * Tapping a row lists its transactions on this screen (the page does not change).
 */
function MonthBreakdown({ asOf, range, monthLabel, onOpen }: { asOf: string | null; range: { start: string; end: string }; monthLabel: string; onOpen: (title: string, source: string, key: string | null) => void }) {
  const [mode, setMode] = useState<'category' | 'essentiality' | 'income'>('category');
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const exp = useMetric(BREAKDOWN_EXP, asOf);
  const inc = useMetric(mode === 'income' ? BREAKDOWN_INC : undefined, asOf);
  const { byId } = useCategories();
  const src = mode === 'income' ? inc : exp;
  const source = mode === 'income' ? BREAKDOWN_INC : BREAKDOWN_EXP;
  const rows = (src.m?.rows ?? []).map((r) => ({ id: r.key === null || r.key === undefined ? '' : String(r.key), value: r.value ?? 0 })).filter((r) => Math.abs(r.value) >= 0.005);
  const total = rows.reduce((a, r) => a + r.value, 0);
  const scale = Math.max(1, ...rows.map((r) => Math.abs(r.value)));
  const groups = new Map<string, { key: string; name: string; color: string; total: number; items: { id: string; name: string; value: number }[] }>();
  for (const r of rows) {
    const c = byId.get(r.id);
    const parent = c?.parent_id ? byId.get(c.parent_id) : c;
    const key = mode === 'essentiality' ? (c?.essentiality ?? 'flexible') : (parent?.id ?? '');
    const g = groups.get(key) ?? { key, name: mode === 'essentiality' ? ESS_HE[key] ?? key : parent?.name ?? 'ללא קטגוריה', color: mode === 'essentiality' ? ESS_COLOR[key] ?? 'var(--s1)' : parent?.color ?? 'var(--s1)', total: 0, items: [] };
    g.total += r.value;
    g.items.push({ id: r.id, name: c ? (mode === 'essentiality' && parent && parent.id !== c.id ? `${parent.name} › ${c.name}` : c.name) : 'ללא קטגוריה', value: r.value });
    groups.set(key, g);
  }
  const list = [...groups.values()].sort((a, b) => b.total - a.total);
  const gscale = Math.max(1, ...list.map((g) => Math.abs(g.total)));
  const gross = pieTotals(list.map((g) => g.total)).gross;
  const pct = (v: number) => (gross > 0 && v > 0 ? `${Math.round((v / gross) * 100)}%` : '');
  const toggle = (k: string) => setOpenGroups((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const groupSource = mode === 'essentiality' ? BY_ESS : mode === 'income' ? BY_PARENT_INC : BY_PARENT_EXP;
  return (
    <Card className="col-span-12" title={`פירוט החודש · ${monthLabel}`} actions={<Segmented value={mode} onChange={(v) => { setMode(v); setOpenGroups(new Set()); }} options={[{ id: 'category', label: 'לפי קטגוריה' }, { id: 'essentiality', label: 'הכרחי / גמיש' }, { id: 'income', label: 'הכנסות' }]} />}>
      {src.err ? <div className="text-sm" style={{ color: 'var(--critical-ink)' }}>{src.err}</div> : !src.m ? <Skeleton className="h-40" /> : !list.length ? <Empty icon="chart">{mode === 'income' ? 'אין הכנסות בחודש הזה' : 'אין הוצאות בחודש הזה'}</Empty> : (
        <div>
          <div className="mb-3 flex items-baseline justify-between text-sm"><span className="text-secondary">{mode === 'income' ? 'סה"כ הכנסות' : 'סה"כ הוצאות'} · {date(range.start)}–{date(range.end)}</span><Money value={total} className="text-[18px] font-bold" /></div>
          <div className="divide-y divide-[var(--line)]">{list.map((g) => {
            const open = openGroups.has(g.key) || list.length === 1;
            return (
              <div key={g.key}>
                <button className="flex w-full items-center gap-3 py-2.5 text-start" onClick={() => toggle(g.key)} aria-expanded={open}>
                  <i className="size-2.5 shrink-0 rounded-[3px]" style={{ background: g.color }} />
                  <span className="min-w-0 flex-1 truncate font-semibold">{g.name}<span className="ms-1.5 text-xs font-normal text-muted">{g.items.length} {g.items.length === 1 ? 'קטגוריה' : 'קטגוריות'}</span></span>
                  <span className="num w-12 text-end text-xs text-muted">{pct(g.total)}</span>
                  <Money value={g.total} colored={g.total < 0} className="w-24 text-end font-semibold" />
                  <span className="w-4 text-muted">{open ? '▾' : '◂'}</span>
                </button>
                <div className="mb-1 h-1 overflow-hidden rounded-full surface-3"><span className="block h-full rounded-full" style={{ width: `${(Math.abs(g.total) / gscale) * 100}%`, background: g.total < 0 ? 'var(--good)' : g.color }} /></div>
                {open && (
                  <div className="mb-2 ms-5 mt-1 space-y-0.5">
                    {g.items.sort((a, b) => b.value - a.value).map((it) => (
                      <button key={it.id || 'none'} className="flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-start text-[13.5px] hover:surface-2" onClick={() => onOpen(it.name, source, it.id || null)} title="הצג את התנועות כאן">
                        <span className="min-w-0 flex-1 truncate text-secondary">{it.name}{it.value < 0 && <span className="ms-1 text-xs" style={{ color: 'var(--good-ink)' }}>(זיכויים)</span>}</span>
                        <span className="num w-12 text-end text-xs text-muted">{pct(it.value)}</span>
                        <Money value={it.value} colored={it.value < 0} className="w-24 text-end" />
                        <span className="w-4 text-xs text-[var(--brand-a)]">›</span>
                      </button>
                    ))}
                    {g.key && <button className="px-2 py-1 text-xs text-[var(--brand-a)]" onClick={() => onOpen(g.name, groupSource, g.key)}>כל התנועות של {g.name} ›</button>}
                  </div>
                )}
              </div>
            );
          })}</div>
          {rows.some((r) => r.value < 0) && <p className="mt-2 text-xs text-muted">שורה ירוקה = זיכויים/החזרים גדולים מהקניות באותה קטגוריה – הם מקטינים את סך ההוצאות (כמו בסיכום ובגרף העוגה). הסקאלה לפי הערך המוחלט ({ils(scale)}).</p>}
        </div>
      )}
    </Card>
  );
}

/** `hideEmpty`: no card at all when there is nothing to draw. `onEmpty`: the page lists it by name instead. */
export function Widget({ def, onExplain, className = '', asOf = null, hideEmpty = false, onEmpty, actions }: { def: { id: string; name: string; source_text: string }; onExplain: () => void; className?: string; asOf?: string | null; hideEmpty?: boolean; onEmpty?: (empty: boolean) => void; actions?: ReactNode }) {
  const { m, err } = useMetric(def.source_text, asOf);
  const [pick, setPick] = useState<{ keys: (string | null)[] | null; month: string | null; label: string } | null>(null);
  const empty = !!m && isEmptyMetric(m);
  useEffect(() => { if (m) onEmpty?.(empty); }, [m, empty]);
  if (empty && hideEmpty) return null;
  return (
    <Card className={className} title={def.name} actions={<><HowButton onClick={onExplain} />{actions}</>}>
      {err ? <div className="text-sm" style={{ color: 'var(--critical-ink)' }}>{err}</div> : m ? <FinqlChart m={m} onPick={(_key, month, x) => (x?.keys || month !== null) && setPick({ keys: x?.keys ?? null, month, label: x?.label ?? month ?? '' })} /> : <Skeleton className="h-52" />}
      {pick && <SliceSheet title={`${def.name}${pick.label ? ` · ${pick.label}` : ''}`} source={def.source_text} keys={pick.keys} month={pick.month} asOf={asOf} onClose={() => setPick(null)} />}
    </Card>
  );
}
