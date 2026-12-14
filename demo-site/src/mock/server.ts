/**
 * The demo "server": answers the web app's API calls in the browser, over the invented data in data.ts.
 * Numbers are computed the same way the real API does (FinQL runs through the real @fintrack/finql engine).
 */
import { checkMetric, checkProgram, evalCond, evalExpr, evaluate, FinqlError, parse, unitOf, breakdown, SOURCES, GROUP_FIELDS, type Row } from '../../../packages/finql/src/index.ts';
import { cmpForm, diffDays, financialMonthKey, financialMonthRange, monthPace, shiftMonthKey } from '../../../packages/core/src/index.ts';
import { defaultSettings } from '../../../packages/contracts/src/index.ts';
import { SEED_INSTITUTIONS, SEED_DIRECTORY, SEED_TERMS } from '../../../packages/db/src/seed-data.ts';
import {
  accById, accounts, addDays, addMonths, catById, catByKey, catByName, categories, checkingSeries, newId, plans, recurring, SALARY_NAME, savingsSeries, START, TODAY, trips, tsAgo, txns, ymOf,
  type Txn,
} from './data.ts';

export class HttpError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }

const START_DAY = 1;
const RUNNING = financialMonthKey(TODAY, START_DAY);
const round2 = (v: number) => Math.round(v * 100) / 100;
const sig = (name: string | null) => (name ? `m:${cmpForm(name)}` : null);
const TECH = new Set(['card_settlement', 'own_transfer', 'prepaid_load', 'credit_line', 'adjustment']);
const median = (v: number[]) => { if (!v.length) return 0; const s = [...v].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const settings = defaultSettings() as unknown as Record<string, Record<string, unknown>>;

// ── ledger (fq_ledger) ─────────────────────────────────────────────────────────────

let ledgerCache: Row[] | null = null;
export const invalidate = () => { ledgerCache = null; };
function ledger(): Row[] {
  if (ledgerCache) return ledgerCache;
  const out: Row[] = [];
  for (const t of txns) {
    if (t.status === 'voided' || t.isExcluded || TECH.has(t.kind)) continue;
    const parts = t.splits.length ? t.splits.map((s) => ({ amount: s.amount, categoryId: s.categoryId })) : [{ amount: t.amount, categoryId: t.categoryId }];
    for (const p of parts) {
      const c = catById(p.categoryId);
      if (c?.stats_behavior === 'exclude') continue;
      const bucket = c ? c.stats_behavior : p.amount < 0 ? 'expense' : 'income';
      const root = c?.parent_id ? catById(c.parent_id) : c;
      out.push({
        user_id: 'demo', txn_id: t.id, entry_date: t.date, month_key: financialMonthKey(t.date, START_DAY), amount: p.amount,
        spend: bucket === 'expense' ? -p.amount : 0, earn: bucket === 'income' ? p.amount : 0, bucket, category_id: p.categoryId, parent_category_id: root?.id ?? null,
        merchant_signature: sig(t.merchant), account_id: t.accountId, trip_id: t.tripId, essentiality: c?.essentiality ?? null, is_fixed: c?.default_fixed ?? false, is_savings: c?.is_savings ?? false,
        is_pending: t.status === 'pending', weekday: new Date(`${t.date}T12:00:00`).getDay(), reason: c ? `קטגוריה "${c.name}" נספרת כ${bucket === 'income' ? 'הכנסה' : 'הוצאה'}` : 'ללא קטגוריה',
      });
    }
  }
  return (ledgerCache = out);
}

function viewRows(view: string): Row[] {
  switch (view) {
    case 'fq_ledger': return ledger();
    case 'fq_transactions': return txns.map((t) => ({
      user_id: 'demo', id: t.id, amount: t.amount, original_amount: t.originalAmount, original_currency: t.originalCurrency, fx_cost: t.fx?.costIls ?? null, fx_spread_pct: t.fx?.spreadPct ?? null,
      tx_kind: t.kind, status: t.status, category_id: t.categoryId, account_id: t.accountId, merchant_signature: sig(t.merchant), trip_id: t.tripId, txn_date: t.date, posted_date: t.postedDate,
      is_excluded: t.isExcluded, installment_total: t.installment?.total ?? null,
    }));
    case 'fq_balances': {
      const rows: Row[] = [];
      for (const [acc, series] of [['acc-chk', checkingSeries], ['acc-sav', savingsSeries]] as const)
        for (const p of series) if (p.date.endsWith('-01') || p.date === TODAY || addDays(p.date, 1).endsWith('-01')) rows.push({ user_id: 'demo', account_id: acc, as_of_date: p.date, balance_actual: p.balance });
      return rows;
    }
    case 'fq_recurring': return recurring.map((r) => ({ user_id: 'demo', id: r.id, amount_typical: -r.amount, status: 'active', direction: r.direction, kind: r.kind, account_id: r.account }));
    case 'fq_installments': return planRows().map((p) => ({ user_id: 'demo', id: p.id, remaining: p.remaining, installment_amount: Number(p.installment_amount), installments_total: p.installments_total, status: p.status, account_id: plans.find((x) => x.id === p.id)!.account, category_id: p.category_id, deal_date: p.deal_date }));
    case 'fq_budgets': return budgets.map((b) => ({ user_id: 'demo', id: b.id, amount: b.amount, period: 'month' }));
    default: return [];
  }
}

// ── FinQL ──────────────────────────────────────────────────────────────────────────

function catalog(asOf: string | null) {
  const merchantNames = new Map<string, string>();
  for (const t of txns) { const s = sig(t.merchant); if (s && !merchantNames.has(s)) merchantNames.set(s, t.merchant!); }
  return {
    categories: categories.map((c) => ({ id: c.id, name: c.name, parentId: c.parent_id })),
    accounts: accounts.map((a) => ({ id: a.id, name: a.displayName })),
    trips: trips.map((t) => ({ id: t.id, name: t.name })),
    merchantSignature: (name: string) => sig(name),
    today: TODAY, monthStartDay: START_DAY, asOfMonth: asOf, merchantNames,
  };
}
type Cat = ReturnType<typeof catalog>;
function labels(c: Cat) {
  const labelOf = new Map<string, string>([...c.categories.map((x) => [x.id, x.name] as [string, string]), ...c.accounts.map((x) => [x.id, x.name] as [string, string]), ...c.trips.map((x) => [x.id, x.name] as [string, string]), ...c.merchantNames]);
  const ENUM_HE: Record<string, string> = { expense: 'הוצאה', income: 'הכנסה', essential: 'הכרחי', important: 'חשוב', flexible: 'גמיש', true: 'כן', false: 'לא' };
  const DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
  return (key: string | null | undefined, by: string | null | undefined): string | null => {
    if (key === null || key === undefined) return null;
    if (by === 'is_fixed') return key === 'true' ? 'קבוע' : 'משתנה';
    if (by === 'is_savings') return key === 'true' ? 'חיסכון' : 'לא חיסכון';
    if (by === 'weekday') return DAYS[Number(key)] ?? key;
    return labelOf.get(key) ?? ENUM_HE[key] ?? key;
  };
}
function monthAxis(seen: (string | null)[], periodEnd: string | null, running: string): string[] {
  const have = seen.filter((m): m is string => !!m).sort();
  if (!have.length) return [];
  const last = [have.at(-1)!, periodEnd && periodEnd < running ? periodEnd : running].sort().at(-1)!;
  const end = periodEnd && last > periodEnd ? periodEnd : last;
  const out: string[] = [];
  for (let m = have[0]!; m <= end && out.length < 600; m = shiftMonthKey(m, 1)) out.push(m);
  return out;
}
type Checked = Extract<ReturnType<typeof checkMetric>, { ok: true }>['checked'];
function periodRows(c: Checked): Row[] {
  return viewRows(c.view).filter((r) => {
    if (c.period.months && c.monthCol && !c.period.months.includes(String(r[c.monthCol]))) return false;
    if (c.period.from && c.dateCol && String(r[c.dateCol]) < c.period.from) return false;
    if (c.period.to && c.dateCol && String(r[c.dateCol]) > c.period.to) return false;
    return true;
  });
}

export function runFinql(source: string, opts: { verify?: boolean; asOf?: string | null } = {}) {
  let program;
  try { program = parse(source); } catch (e) { if (e instanceof FinqlError) return { ok: false, source, parseError: e.toJSON() }; throw e; }
  const cat = catalog(opts.asOf ?? null);
  const checked = checkProgram(program, cat);
  if (!checked.ok) return { ok: false, source, issues: checked.issues };
  const name = labels(cat);
  const metrics = checked.metrics.map((c) => {
    let rows = evaluate(c, periodRows(c), START_DAY).map((r) => ({ ...r, v: r.v === null ? null : Math.round(r.v * 1e6) / 1e6 }));
    const desc = c.source.sort !== 'asc';
    if (c.byMonth) rows.sort((a, b) => String(a.m).localeCompare(String(b.m)) || (c.groupCol ? (b.v ?? -Infinity) - (a.v ?? -Infinity) : 0));
    else if (c.groupCol) { rows.sort((a, b) => (a.v === null ? 1 : b.v === null ? -1 : desc ? b.v - a.v : a.v - b.v)); if (c.source.limit) rows = rows.slice(0, c.source.limit); }
    const out = rows.map((r) => ({ key: r.g ?? null, label: name(r.g, c.source.by), month: r.m ?? null, value: r.v }));
    const pm = c.period.months;
    const range = pm?.length ? { start: financialMonthRange(pm[0]!, START_DAY).start, end: financialMonthRange(pm.at(-1)!, START_DAY).end } : c.period.from && c.period.to ? { start: c.period.from, end: c.period.to } : null;
    const months = c.byMonth ? monthAxis(out.map((r) => r.month), range ? financialMonthKey(range.end, START_DAY) : null, RUNNING) : [];
    return {
      name: c.source.name, show: c.source.show, by: c.source.by ?? null, byMonth: c.byMonth, target: c.source.target ?? null, unit: unitOf(c.source), months, empty: evalExpr(c.value, []),
      partialMonth: (c.byMonth ? months.includes(RUNNING) : !!range && range.start <= TODAY && range.end >= TODAY) ? RUNNING : null, range,
      rows: out, total: out.length ? out.reduce((s, r) => s + (r.value ?? 0), 0) : null, sql: '-- אתר הדגמה: החישוב רץ בדפדפן על נתונים בדויים', verified: opts.verify ? true : null, differences: [],
    };
  });
  return { ok: true, source, metrics };
}

function explain(b: { source: string; metricIndex?: number; key?: string | null; keys?: (string | null)[]; month?: string | null; asOf?: string | null }) {
  let program;
  try { program = parse(b.source); } catch (e) { if (e instanceof FinqlError) throw new HttpError(400, 'finql_parse', e.message); throw e; }
  const m = program.metrics[b.metricIndex ?? 0];
  if (!m) throw new HttpError(400, 'bad_metric', 'מטריקה לא קיימת');
  const cat = catalog(b.asOf ?? null);
  const c = checkMetric(m, cat);
  if (!c.ok) return { ok: false, issues: c.issues };
  let rows = periodRows(c.checked);
  const rowsInPeriod = rows.length;
  if (c.checked.where) rows = rows.filter((r) => evalCond(c.checked.where!, r));
  const g = c.checked.groupCol;
  if (b.key !== undefined && b.key !== null && g) rows = rows.filter((r) => String(r[g]) === b.key);
  if (b.keys && g) { const wanted = new Set(b.keys); rows = rows.filter((r) => wanted.has(r[g] === null || r[g] === undefined ? null : String(r[g]))); }
  const monthOf = (r: Row) => (c.checked.monthCol ? (r[c.checked.monthCol] as string | null) : c.checked.dateCol && r[c.checked.dateCol] ? financialMonthKey(String(r[c.checked.dateCol]).slice(0, 10), START_DAY) : null);
  if (b.month && c.checked.byMonth) rows = rows.filter((r) => monthOf(r) === b.month);
  rows.sort((x, y) => String(y.entry_date ?? y.txn_date ?? y.as_of_date ?? '').localeCompare(String(x.entry_date ?? x.txn_date ?? x.as_of_date ?? '')));
  const sum = (f: (r: Row) => unknown) => round2(rows.reduce((a, r) => a + Number(f(r) ?? 0), 0));
  const totals = { count: rows.length, transactions: new Set(rows.map((r) => String(r.txn_id ?? r.id))).size, spend: sum((r) => r.spend), earn: sum((r) => r.earn), amount: sum((r) => r.amount ?? r.balance_actual ?? r.remaining) };
  const txnOf = (r: Row): string | null => ((c.checked.view === 'fq_ledger' ? r.txn_id : c.checked.view === 'fq_transactions' ? r.id : null) as string | null) ?? null;
  const picked = !!b.keys || !!b.month || (b.key !== undefined && b.key !== null);
  const raw = breakdown(m, c.checked, rowsInPeriod, rows, monthOf, !picked);
  const name = labels(cat);
  const calc = {
    ...raw, selected: picked, months: c.checked.period.months ?? null, from: c.checked.period.from ?? null, to: c.checked.period.to ?? null,
    steps: raw.steps.map((st) => ({ ...st, parts: st.parts.slice(0, 12).map((p) => ({ ...p, label: name(p.key, raw.partsBy) })), otherParts: st.parts.length > 12 ? { count: st.parts.length - 12, value: round2(st.parts.slice(12).reduce((a, p) => a + p.value, 0)) } : null })),
    groups: raw.groups.slice(0, 200).map((x) => ({ label: name(x.g, c.checked.source.by), month: x.m ?? null, values: x.values, result: x.result })),
    groupBy: c.checked.source.by ?? null,
  };
  const byId = new Map(txns.map((t) => [t.id, t]));
  return {
    ok: true, calc, formula: m, view: c.checked.view, period: c.checked.period, count: rows.length, totals,
    rows: rows.slice(0, 500).map((r) => ({ txnId: txnOf(r), date: r.entry_date ?? r.txn_date ?? r.as_of_date, amount: Number(r.amount ?? r.balance_actual ?? r.remaining ?? 0), spend: r.spend === undefined ? undefined : Number(r.spend), earn: r.earn === undefined ? undefined : Number(r.earn), category: r.category_id, merchant: byId.get(txnOf(r) ?? '')?.merchant ?? null, reason: r.reason })),
  };
}

// The app's built-in widgets (same list as the real server).
const SYSTEM_WIDGETS: [string, string, string][] = [
  ['trend', 'הכנסות מול הוצאות – 12 חודשים', 'metric "הכנסות מול הוצאות" value sum(earn) + sum(spend) by bucket period last 12 months by month show bar'],
  ['expense_trend', 'ממה מורכבות ההוצאות בכל חודש', 'metric "הוצאות לפי חודש וקטגוריה" where bucket = expense value sum(spend) by parent_category period last 12 months by month show bar'],
  ['by_parent', 'הוצאות לפי קטגוריה (החודש)', 'metric "הוצאות לפי קטגוריה" where bucket = expense value sum(spend) by parent_category period this month show pie'],
  ['by_category', 'תתי-קטגוריות (החודש)', 'metric "תתי-קטגוריות" where bucket = expense value sum(spend) by category period this month show bar limit 15'],
  ['top_merchants', 'בתי עסק מובילים (החודש)', 'metric "בתי עסק מובילים" where bucket = expense value sum(spend) by merchant period this month show table limit 15'],
  ['daily', 'הוצאה יומית', 'metric "הוצאה יומית" where bucket = expense value sum(spend) by date period this month show heatmap'],
  ['weekday', 'יום ממוצע בשבוע – הוצאות משתנות (6 חודשים מלאים)', 'metric "הוצאה ביום ממוצע" where bucket = expense and is_fixed = false value sum(spend) / 26 by weekday period last 6 full months show bar'],
  ['fixed_variable', 'קבוע מול משתנה', 'metric "קבוע מול משתנה" where bucket = expense value sum(spend) by is_fixed period this month show pie'],
  ['essentiality', 'הכרחי / חשוב / גמיש', 'metric "רמת הכרחיות" where bucket = expense value sum(spend) by essentiality period this month show pie'],
  ['by_account', 'לפי חשבון', 'metric "לפי חשבון" where bucket = expense value sum(spend) by account period this month show bar'],
  ['category_avg', 'ממוצע חודשי לקטגוריה (6 חודשים מלאים)', 'metric "ממוצע חודשי לקטגוריה" where bucket = expense value sum(spend) / 6 by category period last 6 full months show table limit 30'],
  ['savings_rate', 'שיעור חיסכון (% מההכנסה)', 'metric "שיעור חיסכון" value (sum(earn) - sum(spend) + sum(spend where is_savings = true)) / sum(earn) * 100 period last 12 full months by month show line'],
  ['fx_cost', 'עלות המרה במט"ח', 'metric "עלות המרה" from transactions where status != voided value sum(fx_cost) period last 12 months by month show bar'],
  ['balances', 'יתרה אמיתית בסוף כל חודש', 'metric "יתרות" from balances value last(balance) by account period last 6 months by month show line'],
  ['installments', 'נותר לשלם בתשלומים', 'metric "התחייבויות תשלומים" from installments where status = open value sum(remaining) by account period all show bar'],
];
const definitions: { id: string; name: string; source_text: string; version: number; author: string; placement: Record<string, unknown> | null; created_at: string }[] =
  SYSTEM_WIDGETS.map(([key, name, source], i) => ({ id: `def-${key}`, name, source_text: source, version: 1, author: 'system', placement: { key, order: i + 1, visible: true, size: 'm' }, created_at: `${START}T08:00:00Z` }));

// ── statistics ─────────────────────────────────────────────────────────────────────

const firstMonth = () => ledger().map((r) => String(r.month_key)).sort()[0] ?? RUNNING;
function historyMonths(month: string): string[] {
  const n = Number(settings.stats?.averageMonths ?? 6);
  const first = firstMonth();
  return Array.from({ length: n }, (_, i) => shiftMonthKey(month, -(i + 1))).filter((m) => m >= first);
}
const averageOf = (v: number[]) => (settings.stats?.averageType === 'mean' ? (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0) : median(v));

function agg(m: string) {
  const r = ledger().filter((x) => x.month_key === m);
  const sum = (f: (x: Row) => boolean) => r.filter(f).reduce((a, x) => a + Math.round(Number(x.amount) * 100), 0);
  const income = sum((x) => x.bucket === 'income'), expense = -sum((x) => x.bucket === 'expense'), savings = -sum((x) => x.bucket === 'expense' && !!x.is_savings);
  const ess = (k: string) => -sum((x) => x.bucket === 'expense' && x.essentiality === k) / 100;
  return {
    income: income / 100, expense: expense / 100, net: (income - expense) / 100, savings: savings / 100, savingsRate: income ? Math.round(((income - expense + savings) / income) * 1000) / 10 : null,
    fixed: -sum((x) => x.bucket === 'expense' && !!x.is_fixed) / 100, variable: -sum((x) => x.bucket === 'expense' && !x.is_fixed) / 100, pending: -sum((x) => x.bucket === 'expense' && !!x.is_pending) / 100,
    byEssentiality: { essential: ess('essential'), important: ess('important'), flexible: ess('flexible') },
  };
}

function pace(month: string) {
  const { start, end } = financialMonthRange(month, START_DAY);
  const running = month === RUNNING;
  const history = historyMonths(month);
  const of = (m: string) => {
    const r = financialMonthRange(m, START_DAY);
    const days = diffDays(r.end, r.start) + 1;
    const byDay = new Map<number, number>();
    for (const x of ledger()) if (x.month_key === m && x.bucket === 'expense') { const d = Math.min(days, Math.max(1, diffDays(String(x.entry_date), r.start) + 1)); byDay.set(d, (byDay.get(d) ?? 0) - Math.round(Number(x.amount) * 100)); }
    return { days, byDay };
  };
  const cur = of(month);
  const elapsed = running ? diffDays(TODAY, start) + 1 : cur.days;
  return { ...monthPace(cur, history.map(of), elapsed, averageOf), month, start, today: running ? TODAY : null, daysTotal: diffDays(end, start) + 1, daysElapsed: elapsed };
}

function overview(month: string) {
  const now = agg(month), prev = agg(shiftMonthKey(month, -1));
  const hist = historyMonths(month);
  const histAgg = hist.map(agg);
  const avg = (k: 'income' | 'expense') => averageOf(histAgg.map((x) => x[k]));
  const range = financialMonthRange(month, START_DAY);
  const total = diffDays(range.end, range.start) + 1;
  const elapsed = month === RUNNING ? Math.max(1, diffDays(TODAY, range.start) + 1) : total;
  const expected: { label: string; amount: number; date: string | null; basis: string }[] = [];
  if (month === RUNNING) {
    const got = txns.some((t) => t.merchant === SALARY_NAME && t.date >= range.start);
    if (!got) { const last = txns.find((t) => t.merchant === SALARY_NAME)!; const d = `${month}-10`; expected.push({ label: 'משכורת – אלפא מערכות', amount: last.amount, date: d >= TODAY ? d : null, basis: 'הכנסה קבועה מאושרת' }); }
    const avgInc = avg('income');
    const gap = avgInc - now.income - expected.reduce((a, x) => a + x.amount, 0);
    if (gap > Math.max(50, avgInc * 0.05)) expected.push({ label: expected.length ? 'השלמה לפי החודשים הקודמים' : 'הכנסה צפויה (לפי ממוצע החודשים הקודמים)', amount: round2(gap), date: null, basis: `משלים לסך הרגיל בחודש, ${Math.round(avgInc).toLocaleString('en-US')} ₪ (לפי ${hist.length} חודשים)` });
  }
  const projectedIncome = round2(now.income + expected.reduce((a, x) => a + x.amount, 0));
  const p = pace(month);
  const projectedExpense = month !== RUNNING ? now.expense : p.end !== null ? p.end / 100 : round2(now.fixed + (now.variable / elapsed) * total);
  return {
    body: {
      incomeProjection: { actual: now.income, expected, projected: projectedIncome, projectedSavingsRate: projectedIncome ? Math.round(((projectedIncome - projectedExpense + now.savings) / projectedIncome) * 1000) / 10 : null },
      month, range, current: now, previous: prev, average: { income: avg('income'), expense: avg('expense'), type: String(settings.stats?.averageType ?? 'median'), months: hist.length },
      burn: { daysElapsed: elapsed, daysTotal: total, perDay: round2(now.variable / elapsed), projectedExpense, spentByNow: p.spent / 100, usualByNow: p.usualByNow === null ? null : p.usualByNow / 100, paceMonths: p.months },
      howCalculated: 'מתוך ספר החשבונות: כל השפעה כלכלית פעם אחת – חיובי כרטיס בבנק, העברות בין חשבונות וטעינות נטען לא נספרים; זיכויים מקטינים את הקטגוריה; חיסכון/פנסיה נספרים כהוצאה קבועה. (אתר הדגמה – כל הנתונים בדויים)',
    },
    hist,
  };
}

function monthData(month: string) {
  const { body, hist } = overview(month);
  const prevMonth = shiftMonthKey(month, -1);
  const byId = new Map(txns.map((t) => [t.id, t]));
  const rows = ledger().filter((r) => r.month_key === month && (r.bucket === 'income' || r.bucket === 'expense')).sort((a, b) => String(b.entry_date).localeCompare(String(a.entry_date)));
  const groups = new Map<string, { bucket: 'income' | 'expense'; categoryId: string | null; byMonth: Map<string, number> }>();
  for (const r of ledger()) {
    if (!hist.includes(String(r.month_key)) && r.month_key !== prevMonth) continue;
    const root = (r.parent_category_id as string | null) ?? null;
    const k = `${r.bucket}|${root ?? ''}`;
    const g = groups.get(k) ?? { bucket: r.bucket as 'income' | 'expense', categoryId: root, byMonth: new Map<string, number>() };
    g.byMonth.set(String(r.month_key), round2((g.byMonth.get(String(r.month_key)) ?? 0) + Number(r.amount) * (r.bucket === 'expense' ? -1 : 1)));
    groups.set(k, g);
  }
  return {
    ...body, currentMonth: RUNNING,
    entries: rows.map((r) => { const t = byId.get(String(r.txn_id))!; return {
      txnId: t.id, date: r.entry_date, bucket: r.bucket, amount: round2(Number(r.amount) * (r.bucket === 'expense' ? -1 : 1)), categoryId: r.category_id, isFixed: r.is_fixed, isPending: r.is_pending,
      merchantKey: r.merchant_signature, title: t.userDescription ?? t.merchant ?? t.description ?? 'תנועה', installment: t.installment && t.installment.total > 1 ? { number: t.installment.number, total: t.installment.total } : null, accountName: accById(t.accountId).displayName,
    }; }),
    usual: [...groups.values()].map((g) => ({ bucket: g.bucket, categoryId: g.categoryId, previous: g.byMonth.get(prevMonth) ?? 0, average: round2(averageOf(hist.map((m) => g.byMonth.get(m) ?? 0))) })),
  };
}

function yearStats(month: string | null) {
  const end = month && month < RUNNING ? month : shiftMonthKey(RUNNING, -1);
  const window = Array.from({ length: 12 }, (_, i) => shiftMonthKey(end, i - 11));
  const rows = ledger().filter((r) => window.includes(String(r.month_key)) && (r.bucket === 'income' || r.bucket === 'expense')).map((r) => ({ ...r, v: Math.round(Number(r.amount) * 100) * (r.bucket === 'expense' ? -1 : 1) }));
  const first = rows.map((r) => String(r.month_key)).sort()[0];
  const keys = window.filter((m) => first && m >= first);
  const sh = (a: number) => Math.round(a) / 100;
  const picture = (inMonth: (m: string) => boolean) => {
    const s = (f: (r: (typeof rows)[number]) => boolean) => rows.reduce((a, r) => (inMonth(String(r.month_key)) && f(r) ? a + r.v : a), 0);
    const income = s((r) => r.bucket === 'income');
    const savings = s((r) => r.bucket === 'expense' && !!r.is_savings), fixed = s((r) => r.bucket === 'expense' && !!r.is_fixed && !r.is_savings), variable = s((r) => r.bucket === 'expense' && !r.is_fixed && !r.is_savings);
    const expense = savings + fixed + variable;
    return { income: sh(income), expense: sh(expense), fixed: sh(fixed), variable: sh(variable), savings: sh(savings), left: sh(income - expense), rate: income > 0 ? Math.round(((income - expense + savings) / income) * 1000) / 10 : null };
  };
  const perMonth = (by: (r: (typeof rows)[number]) => string | null) => {
    const m = new Map<string | null, number[]>();
    for (const r of rows) if (r.bucket === 'expense') { const k = by(r); const list = m.get(k) ?? m.set(k, keys.map(() => 0)).get(k)!; list[keys.indexOf(String(r.month_key))]! += r.v; }
    return [...m].map(([categoryId, byMonth]) => ({ categoryId, byMonth, total: byMonth.reduce((a, b) => a + b, 0) })).sort((a, b) => b.total - a.total);
  };
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const changes = keys.length < 6 ? [] : perMonth((r) => r.category_id as string | null).map((c) => ({ categoryId: c.categoryId, before: mean(c.byMonth.slice(0, -3)), now: mean(c.byMonth.slice(-3)) }))
    .map((c) => ({ categoryId: c.categoryId, before: sh(c.before), now: sh(c.now), diff: sh(c.now - c.before) })).filter((c) => Math.abs(c.diff) >= 50).sort((a, b) => b.diff - a.diff);
  const shops = new Map<string, { name: string; total: number; visits: number; bought: number; byMonth: number[]; categoryId: string | null }>();
  const names = new Map(txns.map((t) => [t.id, t.merchant]));
  for (const r of rows) {
    if (r.bucket !== 'expense' || r.is_fixed || r.is_savings || !r.merchant_signature) continue;
    const k = String(r.merchant_signature);
    const m = shops.get(k) ?? shops.set(k, { name: names.get(String(r.txn_id)) ?? 'תנועה', total: 0, visits: 0, bought: 0, byMonth: keys.map(() => 0), categoryId: r.category_id as string | null }).get(k)!;
    m.total += r.v; m.byMonth[keys.indexOf(String(r.month_key))]! += r.v; if (r.v > 0) { m.visits++; m.bought += r.v; }
  }
  const top = [...shops].sort((a, b) => b[1].total - a[1].total).slice(0, 10).filter(([, m]) => m.total > 0);
  const purchases = rows.filter((r) => r.bucket === 'expense' && !r.is_fixed && !r.is_savings && r.v > 0);
  const SIZES = [0, 50, 150, 400, 1000];
  return {
    months: keys.map((m) => ({ month: m, ...picture((x) => x === m) })), totals: picture(() => true),
    categories: perMonth((r) => r.parent_category_id as string | null).map((c) => ({ categoryId: c.categoryId, total: sh(c.total), byMonth: c.byMonth.map(sh) })),
    changes,
    merchants: top.map(([key, m]) => ({ key, name: m.name, categoryId: m.categoryId, total: sh(m.total), visits: m.visits, average: m.visits ? sh(m.bought / m.visits) : 0, byMonth: m.byMonth.map(sh) })),
    sizes: SIZES.map((from, i) => { const to = SIZES[i + 1] ?? null; const mine = purchases.filter((t) => t.v >= from * 100 && (to === null || t.v < to * 100)); return { from, to, count: mine.length, sum: sh(mine.reduce((a, t) => a + t.v, 0)) }; }),
  };
}

// ── forecast ───────────────────────────────────────────────────────────────────────

function cardCycle(cardId: string) {
  const card = accById(cardId);
  let charge = `${ymOf(TODAY)}-${String(card.billingDay).padStart(2, '0')}`;
  if (charge <= TODAY) charge = addMonths(charge, 1);
  const from = addMonths(charge, -1);
  const known = txns.filter((t) => t.accountId === cardId && t.date >= from && t.date < charge && t.status !== 'voided').reduce((a, t) => a - t.amount, 0);
  const knownInst = txns.filter((t) => t.accountId === cardId && t.date >= from && t.date < charge && t.installment).reduce((a, t) => a - t.amount, 0);
  const past = txns.filter((t) => t.kind === 'card_settlement' && t.merchant === `חיוב ${card.displayName}`).slice(0, 6).map((t) => -t.amount);
  const average = past.length ? past.reduce((a, b) => a + b, 0) / past.length : known;
  const share = Math.min(1, Math.max(0.05, diffDays(TODAY, from) / Math.max(1, diffDays(charge, from))));
  const projected = Math.max(known, average);
  return { card, charge, known, knownInst, average, share, projected, cycles: past.length };
}

function forecast(horizon: number) {
  const chk = accById('acc-chk');
  let bal = Math.round(Number(chk.balance!.balance_actual) * 100);
  const end = addDays(TODAY, horizon);
  const events: { date: string; amount: number; label: string; source: string }[] = [];
  const monthIdx = (d: string) => (Number(d.slice(0, 4)) - Number(START.slice(0, 4))) * 12 + Number(d.slice(5, 7)) - Number(START.slice(5, 7));
  for (let d = addDays(TODAY, 1); d <= end; d = addDays(d, 1)) {
    const day = Number(d.slice(8, 10));
    for (const r of recurring) if (r.account === 'acc-chk' && r.day === day && monthIdx(d) % r.every === 0) events.push({ date: d, amount: -Math.round(r.amount * 100), label: r.name, source: 'recurring' });
    if (day === 10) events.push({ date: d, amount: Math.round(Number(txns.find((t) => t.merchant === SALARY_NAME)!.amount) * 100), label: 'משכורת', source: 'income' });
    if (day === 20 && monthIdx(d) % 3 === 1) events.push({ date: d, amount: 180000, label: 'הכנסה נוספת (ממוצע)', source: 'avg_income' });
    if (d.endsWith('-25') || d.endsWith('-05') || d.endsWith('-15')) events.push({ date: d, amount: -18000, label: 'הוצאות משתנות מהעו"ש (ממוצע)', source: 'avg_expense' });
  }
  const cards = [];
  for (const cc of accounts.filter((a) => a.kind === 'credit_card')) {
    const c = cardCycle(cc.id);
    for (let charge = c.charge, first = true; charge <= end; charge = addMonths(charge, 1), first = false) {
      if (first) {
        events.push({ date: charge, amount: -Math.round(c.known * 100), label: `חיוב ${cc.displayName} (רשום)`, source: 'card' });
        if (c.projected > c.known) events.push({ date: charge, amount: -Math.round((c.projected - c.known) * 100), label: `חיוב ${cc.displayName} (המשך לפי הקצב)`, source: 'card_estimate' });
      } else events.push({ date: charge, amount: -Math.round(c.average * 100), label: `חיוב ${cc.displayName} (לפי ממוצע)`, source: 'card_estimate' });
    }
    cards.push({ accountId: cc.id, name: cc.displayName, chargeDate: c.charge, known: Math.round(c.known * 100), knownInstallments: Math.round(c.knownInst * 100), average: Math.round(c.average * 100), typicalShareByNow: c.share, paceProjection: Math.round(c.projected * 100), projected: Math.round(c.projected * 100), remaining: Math.round((c.projected - c.known) * 100), cycles: c.cycles, explanation: `ממוצע ${c.cycles} החיובים האחרונים: ${Math.round(c.average).toLocaleString('he-IL')} ₪. עד היום נרשמו ${Math.round(c.known).toLocaleString('he-IL')} ₪, והמשך המחזור מוערך לפי הקצב הרגיל.` });
  }
  const days = [{ date: TODAY, balance: bal, events: [] as typeof events }];
  for (let d = addDays(TODAY, 1); d <= end; d = addDays(d, 1)) {
    const ev = events.filter((e) => e.date === d);
    bal += ev.reduce((a, e) => a + e.amount, 0);
    days.push({ date: d, balance: bal, events: ev });
  }
  const low = days.reduce((m, d) => (d.balance < m.balance ? d : m), days[0]!);
  const causes = events.filter((e) => e.date <= low.date && e.amount < 0).sort((a, b) => a.amount - b.amount).slice(0, 3).map((e) => ({ label: e.label, amount: e.amount }));
  const alerts = low.balance < 0 ? [{ type: 'overdraft', message: 'היתרה צפויה לרדת מתחת לאפס', daysUntil: diffDays(low.date, TODAY) }] : [];
  return [{ accountId: 'acc-chk', cards, days, lowest: { date: low.date, balance: low.balance, causes }, alerts, stale: false }];
}

// ── budgets, goals, plans, review, findings ────────────────────────────────────────

const budgets: { id: string; name: string; category_ids: string[]; period: string; amount: number; rollover: boolean }[] = [
  { id: 'bud-1', name: 'סופר ומכולת', category_ids: [catByName('סופר ומכולת').id], period: 'month', amount: 2600, rollover: false },
  { id: 'bud-2', name: 'אוכלים בחוץ', category_ids: [catByName('אוכלים בחוץ').id], period: 'month', amount: 1100, rollover: false },
  { id: 'bud-3', name: 'דלק', category_ids: [catByName('דלק וטעינה').id], period: 'month', amount: 950, rollover: false },
  { id: 'bud-4', name: 'קניות ובגדים', category_ids: [catByName('בגדים והנעלה').id, catByName('קניות אונליין').id], period: 'month', amount: 700, rollover: true },
];
const descendants = (ids: string[]) => { const out = [...ids]; for (let i = 0; i < out.length; i++) for (const c of categories) if (c.parent_id === out[i]) out.push(c.id); return out; };
function budgetRows() {
  return budgets.map((b) => {
    const ids = new Set(descendants(b.category_ids));
    const spent = round2(ledger().filter((r) => r.month_key === RUNNING && r.bucket === 'expense' && ids.has(String(r.category_id))).reduce((a, r) => a + Number(r.spend), 0));
    return { ...b, amount: String(b.amount), spent, pct: b.amount ? Math.round((spent / b.amount) * 1000) / 10 : null };
  });
}
const goals = [
  { id: 'goal-1', title: 'קרן חירום', target_amount: '50000', target_date: addMonths(TODAY, 14), saved: 31500 },
  { id: 'goal-2', title: 'חופשה משפחתית', target_amount: '12000', target_date: addMonths(TODAY, 7), saved: 7800 },
  { id: 'goal-3', title: 'החלפת רכב', target_amount: '40000', target_date: null as string | null, saved: 9200 },
];
function planRows() {
  return plans.map((p) => {
    const paid = txns.filter((t) => t.installment?.planId === p.id).length;
    const per = p.total / p.payments;
    return { id: p.id, merchant: p.merchant, account_name: accById(p.account).displayName, deal_date: p.dealDate, installments_total: p.payments, installment_amount: per.toFixed(2), paid_count: paid, remaining: round2(per * (p.payments - paid)), status: paid >= p.payments ? 'done' : 'open', category_id: p.categoryId, original_amount: String(p.total) };
  });
}

const dismissed = new Set<string>();
function reviewItems() {
  return txns.filter((t) => !dismissed.has(`rv-${t.id}`) && t.status !== 'voided' && t.categorySource !== 'manual' && !TECH.has(t.kind) && (t.categorySource === 'default' || (t.confidence ?? 1) < 0.6) && t.date >= addDays(TODAY, -40))
    .map((t) => ({ id: `rv-${t.id}`, kind: t.categorySource === 'default' ? (t.amount > 0 ? 'income_unclassified' : 'uncategorized') : 'low_confidence', txnId: t.id, data: { categoryId: t.categoryId, confidence: t.confidence ?? 0 }, date: t.date, amount: t.amount, merchant: t.merchant }));
}

const findings = [
  { id: 'f-1', check_key: 'duplicate_charge', severity: 'warning', title: 'ייתכן חיוב כפול בסופר השכונה', body: 'שתי עסקאות באותו סכום ובאותו יום. כדאי לבדוק מול הקבלה.', txn_ids: txns.filter((t) => t.merchant === 'סופר השכונה').slice(0, 2).map((t) => t.id), data: {}, suggestion: { label: 'בדוק את שתי התנועות' }, source: 'checks', status: 'open', created_at: tsAgo(60 * 30) },
  { id: 'f-2', check_key: 'price_increase', severity: 'info', title: 'המנוי "סטרים+" עלה במחיר לפני כמה חודשים', body: 'החיוב הקבוע השתנה. אם לא התכוונת להמשיך, אפשר לבטל.', txn_ids: txns.filter((t) => t.merchant === 'סטרים+ מנוי חודשי').slice(0, 1).map((t) => t.id), data: {}, suggestion: null, source: 'checks', status: 'open', created_at: tsAgo(60 * 50) },
  { id: 'f-3', check_key: 'unusual_amount', severity: 'warning', title: 'הוצאה גבוהה מהרגיל במוסך הגליל', body: 'הסכום גבוה פי 2 מהממוצע שלך בקטגוריה.', txn_ids: txns.filter((t) => t.merchant === 'מוסך הגליל').slice(0, 1).map((t) => t.id), data: {}, suggestion: null, source: 'ai', status: 'open', created_at: tsAgo(60 * 80) },
  { id: 'f-4', check_key: 'fx_cost', severity: 'info', title: 'עלות המרה בטיול האחרון', body: 'כ-2.5% מעל השער היציג בעסקאות במט"ח.', txn_ids: [], data: {}, suggestion: null, source: 'checks', status: 'resolved', created_at: tsAgo(60 * 24 * 40) },
];

// ── transactions as the app sees them ──────────────────────────────────────────────

function row(t: Txn, open: Set<string>) {
  const a = accById(t.accountId);
  return {
    id: t.id, accountId: t.accountId, accountName: a.displayName, accountKind: a.kind, date: t.date, postedDate: t.postedDate, amount: t.amount, currency: t.currency, originalAmount: t.originalAmount, originalCurrency: t.originalCurrency,
    fxSpreadPct: t.fx?.spreadPct ?? null, status: t.status, kind: t.kind, categoryId: t.categoryId, categorySource: t.categorySource, confidence: t.confidence, isReviewed: t.isReviewed, isFlagged: t.isFlagged, isExcluded: t.isExcluded,
    installment: t.installment ? { number: t.installment.number, total: t.installment.total } : null, tripId: t.tripId, recurringId: t.recurringId, merchant: t.merchant, description: t.description, memo: t.memo, userDescription: t.userDescription,
    notes: t.notes.length, links: 0, splits: t.splits.length, receipts: 0, needsReview: open.has(t.id),
  };
}
function listTxns(q: URLSearchParams) {
  const open = new Set(reviewItems().map((r) => r.txnId));
  const csv = (k: string) => (q.get(k) ?? '').split(',').filter(Boolean);
  let items = txns.filter((t) => t.status !== 'voided');
  const f = (fn: (t: Txn) => boolean) => { items = items.filter(fn); };
  if (q.get('from')) f((t) => t.date >= q.get('from')!);
  if (q.get('to')) f((t) => t.date <= q.get('to')!);
  if (q.get('month')) { const ids = new Set(ledger().filter((r) => r.month_key === q.get('month')).map((r) => r.txn_id)); f((t) => ids.has(t.id)); }
  if (csv('ids').length) { const ids = new Set(csv('ids')); f((t) => ids.has(t.id)); }
  if (csv('accounts').length) { const s = new Set(csv('accounts')); f((t) => s.has(t.accountId)); }
  if (csv('categories').length) { const s = new Set(q.get('categoryTree') === 'false' ? csv('categories') : descendants(csv('categories'))); f((t) => !!t.categoryId && s.has(t.categoryId)); }
  if (q.get('direction')) f((t) => (q.get('direction') === 'debit' ? t.amount < 0 : t.amount > 0));
  if (q.get('unreviewed') === 'true') f((t) => !t.isReviewed);
  if (q.get('needsReview') === 'true') f((t) => open.has(t.id));
  if (q.get('flagged') === 'true') f((t) => t.isFlagged);
  if (q.get('installments') === 'true') f((t) => (t.installment?.total ?? 0) > 1);
  if (q.get('foreign') === 'true') f((t) => !!t.originalCurrency && t.originalCurrency !== 'ILS');
  if (q.get('uncategorized') === 'true') f((t) => !t.categoryId || t.categorySource === 'default');
  if (q.get('trip')) f((t) => t.tripId === q.get('trip'));
  if (q.get('recurring')) f((t) => t.recurringId === q.get('recurring'));
  if (q.get('similarTo')) { const base = txns.find((t) => t.id === q.get('similarTo')); f((t) => !!base && t.id !== base.id && sig(t.merchant) === sig(base.merchant)); }
  if (q.get('q')) { const needle = cmpForm(q.get('q')); const asNum = Number(q.get('q')!.replace(/[,₪\s]/g, '')); f((t) => [t.merchant, t.description, t.memo, t.userDescription].some((s) => s && cmpForm(s).includes(needle)) || (Number.isFinite(asNum) && Math.abs(t.amount) === Math.abs(asNum))); }
  const sort = q.get('sort') ?? 'date_desc';
  items = items.slice().sort((a, b) => sort === 'date_asc' ? a.date.localeCompare(b.date) : sort === 'amount_desc' ? Math.abs(b.amount) - Math.abs(a.amount) : sort === 'amount_asc' ? Math.abs(a.amount) - Math.abs(b.amount) : b.date.localeCompare(a.date));
  const limit = Math.min(5000, Number(q.get('limit') ?? 100));
  const page = Math.max(1, Number(q.get('page') ?? 1));
  return { total: items.length, sum: round2(items.reduce((a, t) => a + t.amount, 0)), page, limit, items: items.slice((page - 1) * limit, page * limit).map((t) => row(t, open)) };
}

function detail(t: Txn) {
  const c = catById(t.categoryId);
  const led = ledger().filter((r) => r.txn_id === t.id).map((r) => ({ entryDate: r.entry_date, monthKey: r.month_key, amount: r.amount, bucket: r.bucket, categoryId: r.category_id, isFixed: r.is_fixed, isSavings: r.is_savings, reason: r.reason }));
  const similar = txns.filter((x) => x.id !== t.id && x.merchant === t.merchant && x.categoryId === t.categoryId).length;
  const settlement = t.kind === 'card_settlement';
  return {
    id: t.id, accountName: accById(t.accountId).displayName, txnDate: t.date, postedDate: t.postedDate, effectiveDate: t.date, amount: t.amount, currency: t.currency, originalAmount: t.originalAmount, originalCurrency: t.originalCurrency,
    fx: t.fx, status: t.status, kind: t.kind, kindSource: settlement ? 'structural' : 'default', merchant: t.merchant, description: t.description, memo: t.memo, sector: t.sector, userDescription: t.userDescription,
    categoryId: t.categoryId, categorySource: t.categorySource, confidence: t.confidence, isReviewed: t.isReviewed, isFlagged: t.isFlagged, isExcluded: t.isExcluded, excludedReason: null,
    installment: t.installment, tripId: t.tripId,
    classification: c ? {
      decidedBy: t.categorySource, stage: t.categorySource === 'manual' ? 'manual' : settlement ? 'structural' : t.categorySource === 'default' ? 'default' : 'evidence', engine: 'demo', at: `${t.date}T06:00:00Z`,
      normalized: { clean: cmpForm(t.merchant), signature: sig(t.merchant), brand: null, removed: [], isGeneric: false },
      evidence: t.categorySource === 'evidence' ? [{ source: similar ? 'history' : 'directory', categoryId: c.id, score: Math.round((t.confidence ?? 0.9) * 100) / 100, detail: similar ? `${similar} תנועות קודמות באותו עסק סווגו ל"${c.name}"` : `נמצא במאגר העסקים: "${c.name}"` }] : [],
      thresholds: { auto: 0.75, suggest: 0.45, margin: 0.15 }, combined: [{ categoryId: c.id, score: t.confidence ?? 0 }], runnerUp: null, rejected: [], notes: ['אתר הדגמה – הסבר הסיווג מומחש על נתונים בדויים'],
    } : null,
    aiOpinion: null, today: null, chargedIn: null, links: [], ledger: led, splits: t.splits, amortization: null, notes: t.notes, receipts: [], history: t.history,
    raw: { demo: true, note: 'נתונים בדויים – אין חיבור לבנק' },
  };
}

// ── accounts screen bits ───────────────────────────────────────────────────────────

const logins = [
  { id: 'login-bank', institution_kind: 'bank', institution_code: 'demo-bank', name_he: 'בנק הדגמה', display_name: 'בנק הדגמה', is_active: true, otp_status: 'none', otp_pending_since: null, consecutive_failures: 0, stopped_reason: null, last_success_at: tsAgo(95), last_error_class: null, next_run_at: new Date(Date.now() + 3.4 * 3600_000).toISOString(),
    runs: [0, 1, 2].map((i) => ({ started: tsAgo(95 + i * 480), finished: tsAgo(94 + i * 480), result: 'ok', new: [3, 1, 4][i]!, updated: [1, 0, 2][i]!, error: null, screen: null, steps: null })) },
  { id: 'login-card', institution_kind: 'credit_card', institution_code: 'demo-cards', name_he: 'כרטיסי הדגמה', display_name: 'כרטיסי הדגמה', is_active: true, otp_status: 'none', otp_pending_since: null, consecutive_failures: 0, stopped_reason: null, last_success_at: tsAgo(97), last_error_class: null, next_run_at: new Date(Date.now() + 3.5 * 3600_000).toISOString(),
    runs: [0, 1, 2].map((i) => ({ started: tsAgo(97 + i * 480), finished: tsAgo(96 + i * 480), result: 'ok', new: [6, 2, 5][i]!, updated: [2, 1, 0][i]!, error: null, screen: null, steps: null })) },
];

const rules = [
  { id: 'rule-1', name: 'מאפייה → סופר ומכולת', conditions: { signature: { op: 'contains', value: 'מאפיית' }, direction: 'debit' }, category_id: catByName('סופר ומכולת').id, priority: 10, is_active: true, hits_count: 41, last_hit_at: tsAgo(60 * 30), conflict: false, dead: false },
  { id: 'rule-2', name: 'פרילנס → הכנסה מעסק', conditions: { signature: { op: 'contains', value: 'פרילנס' }, direction: 'credit' }, category_id: catByName('הכנסה מעסק').id, priority: 10, is_active: true, hits_count: 8, last_hit_at: tsAgo(60 * 24 * 20), conflict: false, dead: false },
  { id: 'rule-3', name: 'חניון → חנייה', conditions: { signature: { op: 'contains', value: 'חניון' } }, category_id: catByName('חנייה').id, priority: 20, is_active: true, hits_count: 37, last_hit_at: tsAgo(60 * 50), conflict: false, dead: false },
];

const audit = txns.slice(0, 25).map((t, i) => ({ id: 1000 - i, ts: tsAgo(i * 170 + 30), actor: i % 4 === 0 ? 'web' : 'system', action: i % 4 === 0 ? 'set_category' : 'ingest', entity: 'transaction', entity_id: t.id, before: null, after: { categoryId: t.categoryId }, batch_id: null, undone_at: null }));

// ── the router ─────────────────────────────────────────────────────────────────────

type Handler = (m: RegExpMatchArray, q: URLSearchParams, body: Record<string, unknown>) => unknown;
const routes: [string, RegExp, Handler][] = [];
const on = (method: string, pattern: string, h: Handler) => routes.push([method, new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, '([^/]+)')}$`), h]);
const ok = { ok: true };

on('GET', '/api/setup/status', () => ({ setupRequired: false, telegramToken: true, telegramOwner: true }));
on('GET', '/api/auth/status', () => ({ paired: true }));
on('POST', '/api/seen', () => ok);
on('GET', '/api/categories', () => categories.map((c) => ({ ...c, txn_count: txns.filter((t) => t.categoryId === c.id).length })));
on('GET', '/api/accounts', () => accounts.map((a) => (a.kind === 'credit_card' ? { ...a, nextBill: cardCycle(a.id).charge, upcoming: [{ date: cardCycle(a.id).charge, amount: -round2(cardCycle(a.id).known), count: txns.filter((t) => t.accountId === a.id && t.date >= addMonths(cardCycle(a.id).charge, -1)).length, installments: txns.filter((t) => t.accountId === a.id && t.installment && t.date >= addMonths(cardCycle(a.id).charge, -1)).length, pending: txns.filter((t) => t.accountId === a.id && t.status === 'pending').length }] } : a)));
on('PATCH', '/api/accounts/:id', (m, _q, b) => { const a = accById(m[1]!); Object.assign(a, b); return a; });
on('GET', '/api/institutions', () => [{ code: 'demo-bank', name_he: 'בנק הדגמה', kind: 'bank', login_fields: ['username', 'password'] }, ...SEED_INSTITUTIONS.map((i) => ({ code: i.code, name_he: i.name, kind: i.kind, login_fields: i.fields }))]);
on('GET', '/api/logins', () => logins);
on('GET', '/api/handoffs', () => []);
on('GET', '/api/stats/overview', (_m, q) => overview(q.get('month') ?? RUNNING).body);
on('GET', '/api/stats/month', (_m, q) => monthData(q.get('month') ?? RUNNING));
on('GET', '/api/stats/pace', (_m, q) => { const p = pace(q.get('month') ?? RUNNING); const s = (v: number | null) => (v === null ? null : v / 100); return { ...p, actual: p.actual.map(s), usual: p.usual.map(s), projected: p.projected.map(s), usualByNow: s(p.usualByNow), end: s(p.end), spent: p.spent / 100 }; });
on('GET', '/api/stats/year', (_m, q) => yearStats(q.get('month')));
on('GET', '/api/forecast', (_m, q) => forecast(Math.min(365, Number(q.get('days') ?? 30))));
on('GET', '/api/review', (_m, q) => {
  const items = reviewItems();
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
  const kind = q.get('kind');
  return { counts, items: kind === '__count__' ? [] : kind ? items.filter((i) => i.kind === kind) : items };
});
on('POST', '/api/review/:id/dismiss', (m) => { dismissed.add(m[1]!); return ok; });
on('GET', '/api/findings', (_m, q) => findings.filter((f) => (q.get('status') ?? 'open') === 'all' || f.status === (q.get('status') ?? 'open')));
on('POST', '/api/findings/:id/reopen', (m) => { const f = findings.find((x) => x.id === m[1]); if (f) f.status = 'open'; return ok; });
on('POST', '/api/findings/:id/:d', (m) => { const f = findings.find((x) => x.id === m[1]); if (f) f.status = m[2] === 'dismiss' ? 'dismissed' : 'resolved'; return ok; });
on('GET', '/api/budgets', () => budgetRows());
on('POST', '/api/budgets', (_m, _q, b) => { budgets.push({ id: newId('bud'), name: String(b.name), category_ids: (b.categoryIds as string[]) ?? [], period: 'month', amount: Number(b.amount), rollover: !!b.rollover }); return ok; });
on('PUT', '/api/budgets/pins/:id', () => ok);
on('DELETE', '/api/budgets/pins/:id', () => ok);
on('PUT', '/api/budgets/:id', (m, _q, b) => { const x = budgets.find((y) => y.id === m[1]); if (x) Object.assign(x, { name: b.name ?? x.name, category_ids: b.categoryIds ?? x.category_ids, amount: Number(b.amount ?? x.amount), rollover: b.rollover ?? x.rollover }); return ok; });
on('DELETE', '/api/budgets/:id', (m) => { const i = budgets.findIndex((y) => y.id === m[1]); if (i >= 0) budgets.splice(i, 1); return ok; });
on('POST', '/api/budgets/check', () => ({ ok: true, warnings: [] }));
on('GET', '/api/budgets/suggestions', (_m, q) => {
  const ms = Array.from({ length: 6 }, (_, i) => shiftMonthKey(RUNNING, -(i + 1))).reverse();
  const savingsPct = Number(q.get('savings') ?? 10);
  const detected = averageOf(ms.map((m) => agg(m).income));
  const income = q.get('income') ? Number(q.get('income')) : detected;
  const by = new Map<string, number[]>();
  for (const r of ledger()) if (r.bucket === 'expense' && ms.includes(String(r.month_key)) && r.category_id) { const l = by.get(String(r.category_id)) ?? ms.map(() => 0); l[ms.indexOf(String(r.month_key))]! += Number(r.spend); by.set(String(r.category_id), l); }
  const typicalTotal = [...by.values()].reduce((a, l) => a + median(l), 0);
  const room = income * (1 - savingsPct / 100);
  const scale = typicalTotal > room ? room / typicalTotal : 1;
  const items = [...by].map(([categoryId, l]) => {
    const c = catById(categoryId)!;
    const typical = median(l);
    const prot = c.default_fixed || c.essentiality === 'essential';
    const suggested = Math.round((prot ? typical : typical * scale) / 10) * 10;
    return { categoryId, suggested, median: round2(typical), min: round2(Math.min(...l)), max: round2(Math.max(...l)), explanation: prot ? 'הוצאה קבועה או הכרחית – נשארת כמו שהיא' : scale < 1 ? `חציון 6 חודשים, מוקטן ב-${Math.round((1 - scale) * 100)}% כדי להגיע ליעד החיסכון` : 'חציון 6 החודשים האחרונים', typical: round2(typical), activeMonths: l.filter((v) => v > 0).length, irregular: l.filter((v) => v > 0).length < 4, isProtected: prot, pinned: false, deep: false, monthly: ms.map((month, i) => ({ month, amount: round2(l[i]!) })) };
  }).filter((x) => x.typical > 0).sort((a, b) => b.typical - a.typical);
  return { months: ms, income: round2(income), detectedIncome: round2(detected), savingsPct, typicalTotal: round2(typicalTotal), items, notes: scale < 1 ? [{ level: 'info', message: 'ההוצאות הרגילות גבוהות מהיעד – ההצעות לקטגוריות הגמישות הוקטנו.' }] : [] };
});
on('GET', '/api/goals', () => goals.map((g) => ({ ...g, pct: Math.round((g.saved / Number(g.target_amount)) * 1000) / 10 })));
on('POST', '/api/goals', (_m, _q, b) => { goals.push({ id: newId('goal'), title: String(b.title ?? 'יעד'), target_amount: String(b.targetAmount ?? b.target_amount ?? 0), target_date: (b.targetDate as string) ?? null, saved: 0 }); return ok; });
on('DELETE', '/api/goals/:id', (m) => { const i = goals.findIndex((g) => g.id === m[1]); if (i >= 0) goals.splice(i, 1); return ok; });
on('GET', '/api/coach', () => ({ value: { advice: { summary: 'ההוצאה על אוכלים בחוץ ועל קניות אונליין עלתה ב-3 החודשים האחרונים. צמצום קטן שם מחזיר אותך ליעד החיסכון.', recommendations: [{ category: 'אוכלים בחוץ', suggested: 1000, monthlySaving: 180, why: 'עלייה של כ-15% מול החציון' }, { category: 'קניות אונליין', suggested: 250, monthlySaving: 90, why: 'רכישות קטנות ותכופות' }, { category: 'בתי קפה', suggested: 180, monthlySaving: 40, why: 'כמעט כל יום עבודה' }] } } }));
on('POST', '/api/coach/run', () => ok);
on('POST', '/api/essentiality/suggest', () => ({ suggestions: [] }));
on('GET', '/api/installments', () => planRows());
on('GET', '/api/recurring', () => recurring.map((r) => {
  const hist = txns.filter((t) => t.recurringId === r.id).slice(0, 8);
  const paid = hist.find((t) => t.date >= `${RUNNING}-01`);
  return { id: r.id, name: r.name, kind: r.kind, direction: r.direction, day_of_month: r.day, amount_typical: String(r.amount), amount_min: String(r.min), amount_max: String(r.max), status: 'active', source: 'detected', account_name: accById(r.account).displayName, includedInCard: accById(r.account).kind === 'credit_card', paidThisMonth: paid ? { date: paid.date, amount: String(-paid.amount) } : null, history: hist.map((t) => ({ date: t.date, amount: String(-t.amount) })), alert_days_before: null, category_id: r.categoryId };
}));
on('GET', '/api/expected-income', () => { const s = txns.filter((t) => t.merchant === SALARY_NAME); return [{ id: 'inc-1', name: 'משכורת – אלפא מערכות', day_from: 9, day_to: 10, amount_typical: String(s[0]!.amount), confidence: '0.95', status: 'active', last_seen_date: s[0]!.date }, { id: 'inc-2', name: 'עבודות פרילנס – עיצוב', day_from: 15, day_to: 22, amount_typical: '2400', confidence: '0.55', status: 'pending', last_seen_date: txns.find((t) => t.merchant?.startsWith('עבודות פרילנס'))?.date ?? null }]; });
on('GET', '/api/trips', () => trips.map((t) => {
  const mine = txns.filter((x) => x.tripId === t.id);
  const foreign = mine.filter((x) => x.originalCurrency && x.originalCurrency !== 'ILS');
  return { ...t, count: mine.length, spent: round2(-mine.reduce((a, x) => a + x.amount, 0)), fx_cost: foreign.length ? round2(foreign.reduce((a, x) => a + (x.fx?.costIls ?? 0), 0)) : null, fx_foreign: foreign.length, fx_rated: foreign.filter((x) => x.fx).length, fx_missing: null };
}));
on('POST', '/api/trips', (_m, _q, b) => { const id = newId('trip'); trips.push({ id, name: String(b.name ?? 'טיול'), destination: (b.destination as string) ?? null, start_date: String(b.startDate ?? b.start_date ?? TODAY), end_date: String(b.endDate ?? b.end_date ?? TODAY), auto_tag_foreign: true, currency: 'EUR', rate: 3.9 }); return { id }; });
on('GET', '/api/trips/:id/transactions', (m, q) => {
  const t = trips.find((x) => x.id === m[1])!;
  const look = Number(q.get('lookback') ?? 60);
  const from = addDays(t.start_date, -look), to = addDays(t.end_date, 7);
  const near = txns.filter((x) => (x.date >= from && x.date <= to && (x.tripId === t.id || (x.originalCurrency && x.originalCurrency !== 'ILS'))) || x.tripId === t.id);
  const sel = near.filter((x) => x.tripId === t.id);
  const byCat = new Map<string | null, number>();
  for (const x of sel) byCat.set(x.categoryId, round2((byCat.get(x.categoryId) ?? 0) - x.amount));
  return {
    trip: { id: t.id, name: t.name }, from, to, days: diffDays(t.end_date, t.start_date) + 1, spent: round2(-sel.reduce((a, x) => a + x.amount, 0)), byCategory: [...byCat].map(([categoryId, amount]) => ({ categoryId, amount })).sort((a, b) => b.amount - a.amount),
    items: near.map((x) => ({ id: x.id, date: x.date, amount: x.amount, currency: x.currency, originalAmount: x.originalAmount, originalCurrency: x.originalCurrency, merchant: x.merchant, categoryId: x.categoryId, accountName: accById(x.accountId).displayName, installment: x.installment ? { number: x.installment.number, total: x.installment.total } : null, selected: x.tripId === t.id, otherTrip: x.tripId && x.tripId !== t.id ? trips.find((y) => y.id === x.tripId)?.name ?? null : null, when: x.date < t.start_date ? 'before' : x.date > t.end_date ? 'after' : 'during', suggestion: x.tripId === t.id ? null : 'likely', reason: x.originalCurrency ? 'עסקה במט"ח בזמן הטיול' : null })),
  };
});
on('PUT', '/api/trips/:id/transactions', (m, _q, b) => { const ids = new Set((b.ids as string[]) ?? []); for (const t of txns) { if (ids.has(t.id)) t.tripId = m[1]!; else if (t.tripId === m[1]) t.tripId = null; } invalidate(); return ok; });
on('PUT', '/api/trips/:id', (m, _q, b) => { const t = trips.find((x) => x.id === m[1]); if (t) Object.assign(t, { name: b.name ?? t.name, destination: b.destination ?? t.destination, start_date: b.startDate ?? t.start_date, end_date: b.endDate ?? t.end_date }); return ok; });
on('DELETE', '/api/trips/:id', (m) => { const i = trips.findIndex((x) => x.id === m[1]); if (i >= 0) trips.splice(i, 1); return ok; });

on('GET', '/api/transactions', (_m, q) => listTxns(q));
on('POST', '/api/transactions', (_m, _q, b) => {
  const t: Txn = { id: newId('t'), accountId: String(b.accountId ?? 'acc-chk'), date: String(b.date ?? TODAY), postedDate: String(b.date ?? TODAY), amount: Number(b.amount ?? 0), currency: 'ILS', originalAmount: null, originalCurrency: null, fx: null, status: 'posted', kind: Number(b.amount) > 0 ? 'income' : 'purchase', categoryId: (b.categoryId as string) ?? null, categorySource: 'manual', confidence: 1, isReviewed: true, isFlagged: false, isExcluded: false, installment: null, tripId: null, merchant: String(b.merchant ?? b.description ?? 'תנועה ידנית'), description: null, memo: null, userDescription: null, sector: null, recurringId: null, notes: [], history: [], splits: [] };
  txns.unshift(t); invalidate(); return { id: t.id };
});
on('POST', '/api/transactions/bulk', (_m, _q, b) => {
  const ids = new Set((b.ids as string[]) ?? []);
  if (!b.token) return { preview: true, count: ids.size, token: 'demo-token' };
  const p = (b.patch ?? {}) as Record<string, unknown>;
  for (const t of txns) if (ids.has(t.id)) {
    if (p.categoryId !== undefined) { t.categoryId = p.categoryId as string; t.categorySource = 'manual'; t.confidence = 1; }
    if (p.isReviewed !== undefined) t.isReviewed = !!p.isReviewed;
    if (p.isFlagged !== undefined) t.isFlagged = !!p.isFlagged;
    if (p.isExcluded !== undefined) t.isExcluded = !!p.isExcluded;
  }
  invalidate(); return { applied: ids.size, batchId: newId('batch'), count: ids.size, token: 'demo-token' };
});
const txn = (id: string) => { const t = txns.find((x) => x.id === id); if (!t) throw new HttpError(404, 'not_found', 'התנועה לא נמצאה'); return t; };
on('GET', '/api/transactions/:id', (m) => detail(txn(m[1]!)));
on('PUT', '/api/transactions/:id/category', (m, _q, b) => {
  const t = txn(m[1]!);
  const same = txns.filter((x) => x.id !== t.id && x.merchant === t.merchant && x.categoryId !== b.categoryId && !TECH.has(x.kind));
  if (b.similar === 'apply') { for (const x of same) { x.categoryId = String(b.categoryId); x.categorySource = 'manual'; x.confidence = 1; } invalidate(); return { similar: null, ruleProposal: null }; }
  t.history.unshift({ ts: new Date().toISOString(), actor: 'web', actorName: 'אני', action: 'set_category', before: { categoryId: t.categoryId }, after: { categoryId: b.categoryId } });
  t.categoryId = String(b.categoryId); t.categorySource = 'manual'; t.confidence = 1; t.isReviewed = true;
  invalidate();
  return { ruleProposal: null, similar: same.length ? { count: same.length, token: 'demo-token' } : null };
});
on('PATCH', '/api/transactions/:id', (m, _q, b) => { const t = txn(m[1]!); for (const k of ['isReviewed', 'isFlagged', 'isExcluded', 'userDescription', 'tripId'] as const) if (k in b) (t as unknown as Record<string, unknown>)[k] = b[k]; invalidate(); return ok; });
on('POST', '/api/transactions/:id/notes', (m, _q, b) => { txn(m[1]!).notes.push({ id: newId('n'), body: String(b.body ?? ''), createdAt: new Date().toISOString() }); return ok; });
on('DELETE', '/api/notes/:id', (m) => { for (const t of txns) t.notes = t.notes.filter((n) => n.id !== m[1]); return ok; });
on('PUT', '/api/transactions/:id/splits', (m, _q, b) => { const t = txn(m[1]!); t.splits = ((b.splits as { amount: number; categoryId: string | null; note: string | null }[]) ?? []).map((s) => ({ id: newId('s'), ...s })); invalidate(); return ok; });
on('POST', '/api/transactions/:id/void', (m) => { txn(m[1]!).status = 'voided'; invalidate(); return ok; });
on('DELETE', '/api/transactions/:id', (m) => { const i = txns.findIndex((x) => x.id === m[1]); if (i >= 0) txns.splice(i, 1); invalidate(); return ok; });

on('POST', '/api/finql/run', (_m, _q, b) => runFinql(String(b.source ?? ''), { verify: !!b.verify, asOf: (b.asOf as string) ?? null }));
on('POST', '/api/finql/explain', (_m, _q, b) => explain(b as Parameters<typeof explain>[0]));
on('POST', '/api/finql/ai', () => ({ ok: false, source: null, attempts: 0, explanation: null, issues: [{ message: 'באתר ההדגמה אין חיבור ל-AI. אפשר לכתוב FinQL ידנית בעורך ולהריץ.' }] }));
on('GET', '/api/finql/definitions', () => definitions.slice().sort((a, b) => Number(a.placement?.order ?? 999) - Number(b.placement?.order ?? 999)));
on('POST', '/api/finql/definitions', (_m, _q, b) => { definitions.push({ id: newId('def'), name: String(b.name), source_text: String(b.source), version: 1, author: 'user', placement: { order: definitions.length + 1, visible: true }, created_at: new Date().toISOString() }); return ok; });
on('PUT', '/api/finql/definitions/:id', (m, _q, b) => { const d = definitions.find((x) => x.id === m[1]); if (d) { if (b.placement) d.placement = b.placement as Record<string, unknown>; if (b.name) d.name = String(b.name); if (b.source) d.source_text = String(b.source); } return ok; });
on('DELETE', '/api/finql/definitions/:id', (m) => { const i = definitions.findIndex((x) => x.id === m[1]); if (i >= 0) definitions.splice(i, 1); return ok; });
on('GET', '/api/finql/catalog', () => ({
  sources: Object.fromEntries(Object.entries(SOURCES).map(([k, s]) => [k, { he: s.he, fields: Object.fromEntries(Object.entries(s.fields).map(([f, d]) => [f, { type: d.type.t, he: d.he, ...('values' in d.type ? { values: d.type.values } : {}) }])) }])),
  categories: categories.map((c) => c.name), accounts: accounts.map((a) => a.displayName), trips: trips.map((t) => t.name), groups: Object.keys(GROUP_FIELDS),
}));

on('GET', '/api/rules', () => rules);
on('GET', '/api/lists/terms', () => Object.entries(SEED_TERMS).flatMap(([list, terms]) => terms.map((term, i) => ({ id: `${list}-${i}`, list, term, is_active: true }))));
on('GET', '/api/lists/directory', () => SEED_DIRECTORY.slice(0, 120).map(([pattern, name, amb], i) => ({ id: `dir-${i}`, pattern, match_type: 'word', category_id: (() => { try { return catByName(name).id; } catch { return catByKey('uncategorized').id; } })(), ambiguous: !!amb, is_active: true, source: 'seed' })));
on('PATCH', '/api/categories/:id', (m, _q, b) => { const c = catById(m[1]!); if (c) { for (const [k, v] of Object.entries(b)) { const key = ({ name: 'name', color: 'color', icon: 'icon', essentiality: 'essentiality', defaultFixed: 'default_fixed', isSavings: 'is_savings', statsBehavior: 'stats_behavior' } as Record<string, string>)[k]; if (key) (c as unknown as Record<string, unknown>)[key] = v; } } invalidate(); return ok; });
on('POST', '/api/categories', (_m, _q, b) => { const parent = catById(b.parentId as string); const id = `cat${categories.length + 1}`; categories.push({ id, parent_id: parent?.id ?? null, name: String(b.name ?? 'קטגוריה'), system_key: null, stats_behavior: parent?.stats_behavior ?? 'expense', essentiality: parent?.essentiality ?? 'flexible', default_fixed: false, is_savings: false, color: parent?.color ?? '#6366f1', icon: parent?.icon ?? 'tag', sort_order: 99, archived_at: null }); return { id }; });

on('GET', '/api/system/status', () => ({
  logins: logins.map((l) => ({ display_name: l.display_name, last_success_at: l.last_success_at, next_run_at: l.next_run_at, last_error_class: null, stopped_reason: null, otp_status: 'none', hours_since_success: '1.6' })),
  jobs: [['scrape', 95], ['classify', 94], ['checks', 90], ['forecast', 89], ['backup', 60 * 7]].map(([job, ago]) => ({ job, started_at: tsAgo(Number(ago)), status: 'ok', details: { demo: true } })),
  openFindings: [{ severity: 'warning', n: 2 }, { severity: 'info', n: 1 }], review: Object.entries(reviewItems().reduce<Record<string, number>>((a, r) => ({ ...a, [r.kind]: (a[r.kind] ?? 0) + 1 }), {})).map(([kind, n]) => ({ kind, n })),
  ledgerInvariant: [], aiCost30d: '0.00', watchdog: [], outboxFailures: [], keyProtection: 'demo (אין מפתחות באתר ההדגמה)',
}));
on('GET', '/api/audit', () => audit);
on('GET', '/api/batches', () => [{ id: 'batch-demo-1', kind: 'reclassify', description: 'סיווג מחדש של 12 תנועות "סופר השכונה"', created_at: tsAgo(60 * 26), undone_at: null }]);
on('GET', '/api/mcp-tokens', () => [{ id: 'tok-1', name: 'Claude Desktop (הדגמה)', created_at: tsAgo(60 * 24 * 30), expires_at: null, revoked_at: null, last_used_at: tsAgo(60 * 5) }]);
on('GET', '/api/mcp-log', () => [0, 1, 2, 3].map((i) => ({ id: 500 - i, ts: tsAgo(i * 90 + 5), tool: ['run_finql', 'list_transactions', 'get_overview', 'explain_metric'][i]!, kind: 'read', params: { demo: true }, scope_summary: 'נתוני הדגמה', viewed_ids: [], viewed_fields: ['amount', 'category'], affected_ids: [], status: 'ok', error: null, duration_ms: 40 + i * 13 })));
on('GET', '/api/devices', () => [{ id: 'dev-1', name: 'הדפדפן הזה', user_agent: navigator.userAgent, created_at: tsAgo(60 * 24 * 60), last_seen_at: new Date().toISOString(), revoked_at: null, current: true }, { id: 'dev-2', name: 'טלפון (הדגמה)', user_agent: null, created_at: tsAgo(60 * 24 * 90), last_seen_at: tsAgo(60 * 3), revoked_at: null, current: false }]);
on('GET', '/api/settings', () => settings);
on('PATCH', '/api/settings', (_m, _q, b) => { for (const [g, v] of Object.entries(b)) settings[g] = { ...(settings[g] ?? {}), ...(v as Record<string, unknown>) }; invalidate(); return settings; });
on('GET', '/api/settings/history', () => []);
on('GET', '/api/secrets', () => ({ telegram_bot_token: { set: true, hint: '••••demo' }, gemini_api_key: { set: false, hint: null } }));
on('GET', '/api/ai/router', () => ({ tasks: [], models: [] }));
on('GET', '/api/ai/models', () => []);
on('GET', '/api/ai/scan', () => ({ status: null, open: {} }));
on('GET', '/api/ai/scan/results', () => []);
on('GET', '/api/members', () => []);
on('GET', '/api/members/alerts', () => ({ types: [], members: [] }));
on('GET', '/api/push', () => ({ on: false, publicKey: null }));
on('GET', '/api/push/key', () => ({ publicKey: '' }));
on('POST', '/api/undo', () => ({ restored: 0, skipped: [] }));
on('POST', '/api/confirm/request', () => ({ confirmId: 'demo', sent: false }));
on('POST', '/api/reclassify/preview', () => ({ token: 'demo-token', count: 0, changes: [] }));
on('POST', '/api/reclassify/apply', () => ({ batchId: 'demo', changed: 0 }));

/** Everything the demo does not do (bank logins, Telegram, AI, uploads) answers plainly. */
const DEMO_ONLY = 'באתר ההדגמה הפעולה הזו לא זמינה (אין שרת, בנק, טלגרם או AI). כל הנתונים בדויים.';

export function handle(method: string, url: string, body: unknown): unknown {
  const u = new URL(url, 'https://demo.local');
  for (const [m, re, h] of routes) {
    if (m !== method) continue;
    const match = u.pathname.match(re);
    if (match) return h(match, u.searchParams, (body ?? {}) as Record<string, unknown>);
  }
  if (method === 'GET') throw new HttpError(404, 'demo_missing', DEMO_ONLY);
  throw new HttpError(400, 'demo_only', DEMO_ONLY);
}
export { catByKey };
