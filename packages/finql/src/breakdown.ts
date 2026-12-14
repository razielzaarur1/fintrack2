/**
 * "איך חושב" with the real numbers: every aggregate of the formula on its own (what it summed, how much came in
 * and how much reduced it, from which groups), the formula with those values put in, and one line per month or
 * group. It uses the same evaluator that verifies the SQL result, over the same rows.
 */
import type { Cond, Expr, Metric } from './ast.ts';
import type { CheckedMetric, RExpr } from './check.ts';
import { aggregateRows, evalCond, evalExpr, type Row } from './evaljs.ts';
import { SOURCES } from './schema.ts';
import { unitOf, type Unit } from './unit.ts';

export interface CalcStep {
  letter: string;
  title: string;
  condition: string | null;
  fn: string;
  money: boolean;
  value: number | null;
  rows: number;
  /** For sums: the rows that add, and the rows that take away (refunds, credits). */
  plus: { sum: number; count: number };
  minus: { sum: number; count: number };
  /** For sums and counts: where the value comes from, biggest first. */
  parts: { key: string | null; value: number; count: number }[];
  /** For an average: total ÷ count. */
  average: { sum: number; count: number } | null;
}

export type FormulaToken = { t: 'step'; i: number } | { t: 'num'; v: number } | { t: 'op'; v: string };

export interface Calc {
  filter: string | null;
  rowsInPeriod: number;
  rowsMatched: number;
  steps: CalcStep[];
  formula: FormulaToken[];
  result: number | null;
  /** What the result is measured in. */
  unit: Unit;
  partsBy: string | null;
  groups: { g: string | null | undefined; m: string | null | undefined; values: (number | null)[]; result: number | null }[];
}

const FIELD_HE: Record<string, string> = {
  amount: 'סכום', spend: 'הוצאה', earn: 'הכנסה', bucket: 'סוג', category: 'קטגוריה', parent_category: 'קטגוריה ראשית', merchant: 'בית עסק', account: 'חשבון', month: 'חודש', date: 'תאריך', trip: 'טיול',
  essentiality: 'הכרחיות', is_fixed: 'הוצאה קבועה', is_savings: 'חיסכון', is_pending: 'זמנית', weekday: 'יום בשבוע', id: 'תנועות', original_amount: 'סכום במטבע מקורי', original_currency: 'מטבע מקורי',
  fx_cost: 'עלות המרה', fx_spread_pct: 'מרווח המרה', kind: 'סוג תנועה', status: 'סטטוס', posted_date: 'תאריך חיוב', is_excluded: 'לא נספרת', installment_total: 'מספר תשלומים', balance: 'יתרה',
  direction: 'כיוון', remaining: 'נותר לשלם', installment_amount: 'סכום לתשלום', installments_total: 'מספר תשלומים', period: 'תקופה',
};
const VALUE_HE: Record<string, string> = { expense: 'הוצאה', income: 'הכנסה', essential: 'הכרחי', important: 'חשוב', flexible: 'גמיש', true: 'כן', false: 'לא' };
const FN_HE: Record<string, string> = { sum: 'סכום', count: 'מספר', avg: 'ממוצע', median: 'חציון', min: 'הערך הנמוך ביותר', max: 'הערך הגבוה ביותר', last: 'האחרון בתקופה:' };
const OP_HE: Record<string, string> = { '=': 'הוא', '!=': 'אינו', '>': 'גדול מ-', '>=': 'לפחות', '<': 'קטן מ-', '<=': 'לכל היותר' };

const field = (f: string) => FIELD_HE[f] ?? f;
const val = (v: unknown) => VALUE_HE[String(v)] ?? (typeof v === 'string' ? `"${v}"` : String(v));

export function describeCond(c: Cond): string {
  switch (c.op) {
    case 'and': return c.items.map(describeCond).join(' וגם ');
    case 'or': return `(${c.items.map(describeCond).join(' או ')})`;
    case 'not': return `לא (${describeCond(c.item)})`;
    case 'cmp': return `${field(c.field)} ${OP_HE[c.cmp] ?? c.cmp} ${val(c.value)}`;
    case 'in': return `${field(c.field)} ${c.negate ? 'לא מתוך' : 'מתוך'}: ${c.values.map(val).join(', ')}`;
    case 'tree': return `קטגוריה ${c.negate ? 'לא ' : ''}בתוך "${c.root}" (כולל תתי-קטגוריות)`;
    case 'contains': return `${field(c.field)} מכיל "${c.value}"`;
  }
}

const round = (v: number) => Math.round(v * 10_000) / 10_000;
const PRECEDENCE: Record<string, number> = { '+': 1, '-': 1, '*': 2, '/': 2 };

export function breakdown(metric: Metric, c: CheckedMetric, rowsInPeriod: number, matched: Row[], monthOf: (r: Row) => string | null, grouped: boolean): Calc {
  const fields = SOURCES[metric.from].fields;
  // Show what a value is made of by the dimension that is not already the grouping.
  const partsBy = c.source.by === 'category' || c.source.by === 'parent_category'
    ? (matched.some((r) => 'merchant_signature' in r) ? 'merchant' : null)
    : matched.some((r) => 'category_id' in r) ? 'category' : matched.some((r) => 'account_id' in r) ? 'account' : null;
  const partsCol = partsBy === 'merchant' ? 'merchant_signature' : partsBy === 'category' ? 'category_id' : 'account_id';

  const steps: CalcStep[] = [];
  const exprs: RExpr[] = [];
  const formula: FormulaToken[] = [];

  const walk = (e: Expr, r: RExpr, parent: number, rightSide: boolean): void => {
    if (e.kind === 'num') { formula.push({ t: 'num', v: e.value }); return; }
    if (e.kind === 'bin' && r.kind === 'bin') {
      const mine = PRECEDENCE[e.op]!;
      const wrap = mine < parent || (rightSide && mine === parent);
      if (wrap) formula.push({ t: 'op', v: '(' });
      walk(e.left, r.left, mine, false);
      formula.push({ t: 'op', v: e.op });
      walk(e.right, r.right, mine, true);
      if (wrap) formula.push({ t: 'op', v: ')' });
      return;
    }
    if (e.kind !== 'agg' || r.kind !== 'agg') return;
    const rows = r.where ? matched.filter((x) => evalCond(r.where!, x)) : matched;
    const isMoney = e.fn !== 'count' && fields[e.field]?.type.t === 'money';
    const numbers = rows.map((x) => Number(x[r.col])).filter((n, i) => rows[i]![r.col] !== null && Number.isFinite(n));
    const parts = new Map<string | null, Row[]>();
    if (partsBy && (e.fn === 'sum' || e.fn === 'count')) {
      for (const x of rows) { const k = (x[partsCol] as string | null) ?? null; (parts.get(k) ?? parts.set(k, []).get(k)!).push(x); }
    }
    const letter = String.fromCharCode('A'.charCodeAt(0) + steps.length);
    const sum = (list: number[]) => round(list.reduce((a, b) => a + b, 0));
    formula.push({ t: 'step', i: steps.length });
    exprs.push(r);
    steps.push({
      letter, title: `${FN_HE[e.fn] ?? e.fn} ${field(e.field)}`, condition: e.where ? describeCond(e.where) : null, fn: e.fn, money: isMoney,
      value: evalExpr(r, matched), rows: rows.length,
      plus: { sum: sum(numbers.filter((n) => n > 0)), count: numbers.filter((n) => n > 0).length },
      minus: { sum: sum(numbers.filter((n) => n < 0)), count: numbers.filter((n) => n < 0).length },
      parts: [...parts].map(([key, list]) => ({ key, value: round(aggregateRows(r, list) ?? 0), count: list.length })).filter((p) => p.value !== 0).sort((a, b) => Math.abs(b.value) - Math.abs(a.value)),
      average: e.fn === 'avg' ? { sum: sum(numbers), count: numbers.length } : null,
    });
  };
  walk(metric.value, c.value, 0, false);

  const groups: Calc['groups'] = [];
  if (grouped && (c.groupCol || c.byMonth)) {
    const buckets = new Map<string, { g: string | null | undefined; m: string | null | undefined; rows: Row[] }>();
    for (const x of matched) {
      const raw = c.groupCol ? x[c.groupCol] : undefined;
      const g = c.groupCol ? (raw === null || raw === undefined ? null : String(raw)) : undefined;
      const m = c.byMonth ? monthOf(x) : undefined;
      const k = `${g ?? ''}|${m ?? ''}`;
      (buckets.get(k) ?? buckets.set(k, { g, m, rows: [] }).get(k)!).rows.push(x);
    }
    for (const b of buckets.values()) groups.push({ g: b.g, m: b.m, values: exprs.map((e) => evalExpr(e, b.rows)), result: evalExpr(c.value, b.rows) });
    groups.sort((a, b) => String(a.m ?? '').localeCompare(String(b.m ?? '')) || Math.abs(b.result ?? 0) - Math.abs(a.result ?? 0));
  }
  return { filter: metric.where ? describeCond(metric.where) : null, rowsInPeriod, rowsMatched: matched.length, steps, formula, result: evalExpr(c.value, matched), unit: unitOf(metric), partsBy, groups };
}
