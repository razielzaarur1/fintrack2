/**
 * FinQL execution (plan §12.4): parse/accept AST → check → compile → run on the read-only
 * connection → label groups → optional independent JS verification ("איך חושב" + אימות).
 */
import { financialMonthKey, financialMonthRange, normalizeMerchant, shiftMonthKey, todayIn } from '@fintrack/core';
import type { Queryable } from '@fintrack/db';
import { checkProgram, compareResults, compile, compileRowsQuery, evalExpr, evaluate, FinqlError, parse, printProgram, unitOf, type Catalog, type CheckIssue, type Program, type ResultRow, type Unit } from '@fintrack/finql';
import { loadCatalogs } from './catalog.ts';
import type { AppContext } from './context.ts';
import { loadSettings } from './settings.ts';

export interface MetricResult {
  name: string;
  show: string;
  by: string | null;
  byMonth: boolean;
  target: number | null;
  unit: Unit;
  /** By month: every month of the axis, from the first one with data. A month without rows is `empty` (0 for a sum, nothing for a ratio). */
  months: string[];
  empty: number | null;
  /** The month still running, when it is part of the period. */
  partialMonth: string | null;
  range: { start: string; end: string } | null;
  rows: { key: string | null; label: string | null; month: string | null; value: number | null }[];
  total: number | null;
  sql: string;
  verified: boolean | null;
  differences: string[];
}

export type FinqlRun =
  | { ok: true; source: string; metrics: MetricResult[] }
  | { ok: false; source: string | null; parseError?: ReturnType<FinqlError['toJSON']>; issues?: CheckIssue[] };

export async function finqlCatalog(ctx: AppContext): Promise<Catalog & { merchantNames: Map<string, string> }> {
  const settings = await loadSettings(ctx.db, ctx.userId);
  const cat = await loadCatalogs(ctx.db, ctx.userId);
  const trips = (await ctx.db.query<{ id: string; name: string }>('SELECT id, name FROM trips WHERE user_id=$1', [ctx.userId])).rows;
  // Display names for merchant grouping (blind index → latest merchant text).
  const merchants = (await ctx.db.query<{ merchant_signature: string; merchant_enc: string }>(
    `SELECT DISTINCT ON (t.merchant_signature) t.merchant_signature, t.merchant_enc FROM transactions t JOIN accounts a ON a.id=t.account_id
     WHERE a.user_id=$1 AND t.merchant_signature IS NOT NULL ORDER BY t.merchant_signature, t.txn_date DESC`, [ctx.userId])).rows;
  const merchantNames = new Map(merchants.map((m) => [m.merchant_signature, ctx.cipher.decrypt(m.merchant_enc) ?? '?']));
  return {
    categories: [...cat.categories.values()].map((c) => ({ id: c.id, name: c.name, parentId: c.parentId })),
    accounts: [...cat.accounts.values()].map((a) => ({ id: a.id, name: a.displayName })),
    trips,
    merchantSignature: (name: string) => ctx.cipher.blindIndex(normalizeMerchant({ merchant: name }, cat.lexicon).signature),
    today: todayIn(settings.general.timezone, ctx.now()),
    monthStartDay: settings.general.monthStartDay,
    merchantNames,
  };
}

/** The name shown for a group key (a category, account, trip or merchant id, a weekday, an enum word). */
export function finqlLabels(catalog: Awaited<ReturnType<typeof finqlCatalog>>): (key: string | null | undefined, by: string | null | undefined) => string | null {
  const labelOf = new Map<string, string>([
    ...catalog.categories.map((c) => [c.id, c.name] as [string, string]),
    ...catalog.accounts.map((a) => [a.id, a.name] as [string, string]),
    ...catalog.trips.map((t) => [t.id, t.name] as [string, string]),
    ...catalog.merchantNames,
  ]);
  const ENUM_HE: Record<string, string> = { expense: 'הוצאה', income: 'הכנסה', essential: 'הכרחי', important: 'חשוב', flexible: 'גמיש', true: 'כן', false: 'לא' };
  const DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
  return (key, by) => {
    if (key === null || key === undefined) return null;
    if (by === 'is_fixed') return key === 'true' ? 'קבוע' : 'משתנה';
    if (by === 'is_savings') return key === 'true' ? 'חיסכון' : 'לא חיסכון';
    if (by === 'weekday') return DAYS[Number(key)] ?? key;
    return labelOf.get(key) ?? ENUM_HE[key] ?? key;
  };
}

/** From the first month with data to the end of the period (never past the running month, unless there is data there). */
function monthAxis(seen: (string | null)[], periodEnd: string | null, running: string): string[] {
  const have = seen.filter((m): m is string => !!m).sort();
  if (!have.length) return [];
  const last = [have.at(-1)!, periodEnd && periodEnd < running ? periodEnd : running].sort().at(-1)!;
  const end = periodEnd && last > periodEnd ? periodEnd : last;
  const out: string[] = [];
  for (let m = have[0]!; m <= end && out.length < 600; m = shiftMonthKey(m, 1)) out.push(m);
  return out;
}

/**
 * @param readonly a connection that can only SELECT the fq_* views (production: the
 *                 fintrack_readonly role with a statement timeout). Tests may pass ctx.db.
 */
export async function runFinql(ctx: AppContext, readonly: Queryable, input: string | Program, opts: { verify?: boolean; maxRows?: number; asOfMonth?: string | null } = {}): Promise<FinqlRun> {
  let program: Program;
  let source: string;
  try {
    program = typeof input === 'string' ? parse(input) : input;
    source = typeof input === 'string' ? input : printProgram(input);
  } catch (e) {
    if (e instanceof FinqlError) return { ok: false, source: typeof input === 'string' ? input : null, parseError: e.toJSON() };
    throw e;
  }
  const catalog = { ...(await finqlCatalog(ctx)), asOfMonth: opts.asOfMonth ?? null };
  const checked = checkProgram(program, catalog);
  if (!checked.ok) return { ok: false, source, issues: checked.issues };
  const name = finqlLabels(catalog);
  const metrics: MetricResult[] = [];
  for (const c of checked.metrics) {
    const comp = compile(c, { userId: ctx.userId, monthStartDay: catalog.monthStartDay, maxRows: opts.maxRows ?? 500 });
    const rows = (await readonly.query<ResultRow>(comp.sql, comp.params)).rows.map((r) => ({ ...r, v: r.v === null ? null : Number(r.v) }));
    let verified: boolean | null = null;
    let differences: string[] = [];
    if (opts.verify) {
      const rq = compileRowsQuery(c, { userId: ctx.userId });
      const raw = (await readonly.query<Record<string, unknown>>(rq.sql, rq.params)).rows;
      const js = evaluate(c, raw, catalog.monthStartDay);
      differences = c.source.limit ? [] : compareResults(rows, js);
      verified = differences.length === 0;
    }
    const label = (g: string | null | undefined) => name(g, c.source.by);
    const out = rows.map((r) => ({ key: r.g ?? null, label: label(r.g), month: r.m ?? null, value: r.v }));
    const start = catalog.monthStartDay;
    const running = financialMonthKey(catalog.today, start);
    const pm = c.period.months;
    const range = pm?.length ? { start: financialMonthRange(pm[0]!, start).start, end: financialMonthRange(pm.at(-1)!, start).end } : c.period.from && c.period.to ? { start: c.period.from, end: c.period.to } : null;
    const months = c.byMonth ? monthAxis(out.map((r) => r.month), range ? financialMonthKey(range.end, start) : null, running) : [];
    metrics.push({
      name: c.source.name, show: c.source.show, by: c.source.by ?? null, byMonth: c.byMonth, target: c.source.target ?? null,
      unit: unitOf(c.source), months, empty: evalExpr(c.value, []), partialMonth: (c.byMonth ? months.includes(running) : !!range && range.start <= catalog.today && range.end >= catalog.today) ? running : null, range,
      rows: out, total: out.length ? out.reduce((s, r) => s + (r.value ?? 0), 0) : null, sql: comp.sql, verified, differences,
    });
  }
  return { ok: true, source, metrics };
}
