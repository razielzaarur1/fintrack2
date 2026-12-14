/** The pace of a month against the usual, and the picture of a whole year. Both read the ledger, like every other number. */
import { diffDays, financialMonthKey, financialMonthRange, monthPace, shiftMonthKey, toAgorot, todayIn, type Pace } from '@fintrack/core';
import type { Settings } from '@fintrack/contracts';
import type { AppContext } from './context.ts';
import { loadSettings } from './settings.ts';

const shekels = (agorot: number) => Math.round(agorot) / 100;

/** The owner's kind of average (mean or median). */
export function averageOf(s: Settings, values: number[]): number {
  if (!values.length) return 0;
  if (s.stats.averageType !== 'median') return values.reduce((a, b) => a + b, 0) / values.length;
  const v = [...values].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m]! : (v[m - 1]! + v[m]!) / 2;
}

/** The months an average is made of. Months from before there was any data are not months without spending. */
export async function historyMonths(ctx: AppContext, s: Settings, month: string): Promise<string[]> {
  const first = (await ctx.db.query<{ m: string | null }>(`SELECT min(month_key) AS m FROM ledger_entries WHERE user_id=$1 AND bucket <> 'none'`, [ctx.userId])).rows[0]?.m;
  const from = s.stats.averageIncludeCurrent ? 0 : 1;
  return Array.from({ length: s.stats.averageMonths }, (_, i) => shiftMonthKey(month, -(i + from))).filter((m) => first && m >= first);
}

export interface MonthPace extends Pace { month: string; start: string; today: string | null; daysTotal: number; daysElapsed: number }

/** Amounts in agorot. */
export async function paceOf(ctx: AppContext, s: Settings, month: string): Promise<MonthPace> {
  const day1 = s.general.monthStartDay;
  const today = todayIn(s.general.timezone, ctx.now());
  const running = month === financialMonthKey(today, day1);
  const history = (await historyMonths(ctx, s, month)).filter((m) => m !== month);
  const rows = (await ctx.db.query<{ month_key: string; d: string; s: string }>(
    `SELECT month_key, entry_date::text AS d, sum(amount_ils)::text AS s FROM ledger_entries WHERE user_id=$1 AND month_key = ANY($2::text[]) AND bucket='expense' GROUP BY 1,2`, [ctx.userId, [month, ...history]])).rows;
  const of = (m: string) => {
    const { start, end } = financialMonthRange(m, day1);
    const days = diffDays(end, start) + 1;
    const byDay = new Map<number, number>();
    for (const r of rows) if (r.month_key === m) {
      const d = Math.min(days, Math.max(1, diffDays(r.d, start) + 1));
      byDay.set(d, (byDay.get(d) ?? 0) - toAgorot(r.s));
    }
    return { days, byDay, start };
  };
  const cur = of(month);
  const elapsed = running ? diffDays(today, cur.start) + 1 : cur.days;
  return { ...monthPace(cur, history.map(of), elapsed, (v) => averageOf(s, v)), month, start: cur.start, today: running ? today : null, daysTotal: cur.days, daysElapsed: elapsed };
}

export interface YearStats {
  months: { month: string; income: number; expense: number; fixed: number; variable: number; savings: number; left: number; rate: number | null }[];
  totals: { income: number; expense: number; fixed: number; variable: number; savings: number; left: number; rate: number | null };
  /** Main categories, biggest first, with one amount per month. */
  categories: { categoryId: string | null; total: number; byMonth: number[] }[];
  /** An average month of the last three against an average month of the ones before. Empty without six months. */
  changes: { categoryId: string | null; before: number; now: number; diff: number }[];
  merchants: { key: string; name: string; categoryId: string | null; total: number; visits: number; average: number; byMonth: number[] }[];
  sizes: { from: number; to: number | null; count: number; sum: number }[];
}

const SIZES = [0, 50, 150, 400, 1000];

/** Twelve finished months: up to the chosen one, or up to the last one that ended when the chosen month is still running. */
export async function yearStats(ctx: AppContext, month: string | null): Promise<YearStats> {
  const s = await loadSettings(ctx.db, ctx.userId);
  const running = financialMonthKey(todayIn(s.general.timezone, ctx.now()), s.general.monthStartDay);
  const end = month && month < running ? month : shiftMonthKey(running, -1);
  const window = Array.from({ length: 12 }, (_, i) => shiftMonthKey(end, i - 11));
  const rows = (await ctx.db.query<{ month_key: string; bucket: string; is_fixed: boolean; is_savings: boolean; category_id: string | null; root: string | null; s: string }>(
    `SELECT l.month_key, l.bucket, l.is_fixed, l.is_savings, l.category_id, COALESCE(c.parent_id, c.id) AS root, sum(l.amount_ils)::text AS s
     FROM ledger_entries l LEFT JOIN categories c ON c.id=l.category_id
     WHERE l.user_id=$1 AND l.month_key = ANY($2::text[]) AND l.bucket IN ('income','expense') GROUP BY 1,2,3,4,5,6`, [ctx.userId, window])).rows.map((r) => ({ ...r, v: toAgorot(r.s) * (r.bucket === 'expense' ? -1 : 1) }));
  const first = rows.map((r) => r.month_key).sort()[0];
  const keys = window.filter((m) => first && m >= first);
  const sum = (f: (r: (typeof rows)[number]) => boolean) => rows.reduce((a, r) => (f(r) ? a + r.v : a), 0);
  const picture = (inMonth: (m: string) => boolean) => {
    const income = sum((r) => inMonth(r.month_key) && r.bucket === 'income');
    const part = (f: (r: (typeof rows)[number]) => boolean) => sum((r) => inMonth(r.month_key) && r.bucket === 'expense' && f(r));
    const savings = part((r) => r.is_savings), fixed = part((r) => r.is_fixed && !r.is_savings), variable = part((r) => !r.is_fixed && !r.is_savings);
    const expense = savings + fixed + variable;
    return { income: shekels(income), expense: shekels(expense), fixed: shekels(fixed), variable: shekels(variable), savings: shekels(savings), left: shekels(income - expense), rate: income > 0 ? Math.round(((income - expense + savings) / income) * 1000) / 10 : null };
  };

  const perMonth = (by: (r: (typeof rows)[number]) => string | null) => {
    const m = new Map<string | null, number[]>();
    for (const r of rows) if (r.bucket === 'expense') {
      const list = m.get(by(r)) ?? m.set(by(r), keys.map(() => 0)).get(by(r))!;
      list[keys.indexOf(r.month_key)]! += r.v;
    }
    return [...m].map(([categoryId, byMonth]) => ({ categoryId, byMonth, total: byMonth.reduce((a, b) => a + b, 0) })).sort((a, b) => b.total - a.total);
  };
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const changes = keys.length < 6 ? [] : perMonth((r) => r.category_id)
    .map((c) => ({ categoryId: c.categoryId, before: mean(c.byMonth.slice(0, -3)), now: mean(c.byMonth.slice(-3)) }))
    .map((c) => ({ categoryId: c.categoryId, before: shekels(c.before), now: shekels(c.now), diff: shekels(c.now - c.before) }))
    .filter((c) => Math.abs(c.diff) >= 50).sort((a, b) => b.diff - a.diff);

  // Purchases only: fixed charges and savings are not a choice of where to shop.
  const txns = (await ctx.db.query<{ txn_id: string; month_key: string; merchant_signature: string | null; category_id: string | null; s: string }>(
    `SELECT txn_id, min(month_key) AS month_key, min(merchant_signature) AS merchant_signature, min(category_id::text) AS category_id, (-sum(amount_ils))::text AS s FROM ledger_entries
     WHERE user_id=$1 AND month_key = ANY($2::text[]) AND bucket='expense' AND NOT is_fixed AND NOT is_savings GROUP BY txn_id`, [ctx.userId, window])).rows.map((r) => ({ ...r, v: toAgorot(r.s) }));
  const shops = new Map<string, { total: number; visits: number; bought: number; byMonth: number[]; categoryId: string | null }>();
  for (const t of txns) {
    if (!t.merchant_signature) continue;
    const m = shops.get(t.merchant_signature) ?? shops.set(t.merchant_signature, { total: 0, visits: 0, bought: 0, byMonth: keys.map(() => 0), categoryId: t.category_id }).get(t.merchant_signature)!;
    m.total += t.v;
    m.byMonth[keys.indexOf(t.month_key)]! += t.v;
    if (t.v > 0) { m.visits++; m.bought += t.v; }
  }
  const top = [...shops].sort((a, b) => b[1].total - a[1].total).slice(0, 10).filter(([, m]) => m.total > 0);
  const names = new Map((await ctx.db.query<{ merchant_signature: string; merchant_enc: string | null }>(
    `SELECT DISTINCT ON (t.merchant_signature) t.merchant_signature, t.merchant_enc FROM transactions t JOIN accounts a ON a.id=t.account_id
     WHERE a.user_id=$1 AND t.merchant_signature = ANY($2::text[]) ORDER BY t.merchant_signature, t.txn_date DESC`, [ctx.userId, top.map(([k]) => k)])).rows.map((r) => [r.merchant_signature, ctx.cipher.decrypt(r.merchant_enc)]));

  return {
    months: keys.map((month) => ({ month, ...picture((m) => m === month) })),
    totals: picture(() => true),
    categories: perMonth((r) => r.root).map((c) => ({ categoryId: c.categoryId, total: shekels(c.total), byMonth: c.byMonth.map(shekels) })),
    changes,
    merchants: top.map(([key, m]) => ({ key, name: names.get(key) ?? 'תנועה', categoryId: m.categoryId, total: shekels(m.total), visits: m.visits, average: m.visits ? shekels(m.bought / m.visits) : 0, byMonth: m.byMonth.map(shekels) })),
    sizes: txns.some((t) => t.v > 0) ? SIZES.map((from, i) => {
      const to = SIZES[i + 1] ?? null;
      const mine = txns.filter((t) => t.v > 0 && t.v >= from * 100 && (to === null || t.v < to * 100));
      return { from, to, count: mine.length, sum: shekels(mine.reduce((a, t) => a + t.v, 0)) };
    }) : [],
  };
}
