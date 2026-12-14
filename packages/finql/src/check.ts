/**
 * Type checker + name resolver. Runs on every AST (from text or from Gemini) before anything
 * touches the DB. Collects ALL errors, each with a Hebrew hint ("did you mean …?").
 */
import { financialMonthKey, financialMonthRange, shiftMonthKey, trigramSimilarity, cmpForm } from '@fintrack/core';

export const CMP_OPS: readonly string[] = ['=', '!=', '>', '>=', '<', '<='];
import type { Cond, Expr, Metric, Program, Value } from './ast.ts';
import { GROUP_FIELDS, SOURCES, type FieldDef } from './schema.ts';

export interface Catalog {
  categories: { id: string; name: string; parentId: string | null }[];
  accounts: { id: string; name: string }[];
  trips: { id: string; name: string }[];
  merchantSignature: (name: string) => string | null;
  today: string;
  monthStartDay: number;
  /** View the data "as of" another financial month: `this month` / `last N months` are relative to it. */
  asOfMonth?: string | null;
}

export interface CheckIssue {
  path: string;
  message: string;
  hint?: string;
}

export type RCond =
  | { op: 'cmp'; col: string; cmp: string; value: Value }
  | { op: 'in'; col: string; values: Value[]; negate: boolean }
  | { op: 'contains'; col: string; value: string }
  | { op: 'and' | 'or'; items: RCond[] }
  | { op: 'not'; item: RCond };

export type RExpr =
  | { kind: 'agg'; fn: string; col: string; where?: RCond; dateCol?: string }
  | { kind: 'num'; value: number }
  | { kind: 'bin'; op: string; left: RExpr; right: RExpr };

export interface CheckedMetric {
  source: Metric;
  view: string;
  where?: RCond;
  value: RExpr;
  groupCol: string | null;
  groupType: string | null;
  byMonth: boolean;
  monthCol: string | null;
  dateCol: string | null;
  period: { months?: string[]; from?: string; to?: string };
}

function suggest(name: string, options: string[]): string | undefined {
  const n = cmpForm(name);
  const score = (o: string) => {
    const c = cmpForm(o);
    let sc = trigramSimilarity(c, n);
    if (c.includes(n) || n.includes(c)) sc = Math.max(sc, 0.6);
    const stem = n.slice(0, Math.max(3, n.length - 1));
    if (c.split(' ').some((tok) => tok.startsWith(stem))) sc = Math.max(sc, 0.5);
    return sc;
  };
  const best = options.map((o) => ({ o, s: score(o) })).sort((a, b) => b.s - a.s)[0];
  return best && best.s > 0.3 ? `התכוונת ל"${best.o}"?` : undefined;
}

export function checkMetric(m: Metric, cat: Catalog, idx = 0): { ok: true; checked: CheckedMetric } | { ok: false; issues: CheckIssue[] } {
  const issues: CheckIssue[] = [];
  const src = SOURCES[m.from];
  const base = `metric ${idx + 1} ("${m.name}")`;
  if (!src) return { ok: false, issues: [{ path: base, message: `מקור לא מוכר "${m.from}"` }] };
  const fieldNames = Object.keys(src.fields);

  const field = (name: string, path: string): FieldDef | null => {
    const f = src.fields[name];
    if (!f) issues.push({ path, message: `אין שדה "${name}" במקור ${m.from}`, hint: suggest(name, fieldNames) ?? `שדות: ${fieldNames.join(', ')}` });
    return f ?? null;
  };

  const categoryIds = (name: string, path: string): string | null => {
    const c = cat.categories.find((x) => x.name === name) ?? cat.categories.find((x) => cmpForm(x.name) === cmpForm(name));
    if (!c) issues.push({ path, message: `לא מצאתי קטגוריה "${name}"`, hint: suggest(name, cat.categories.map((x) => x.name)) });
    return c?.id ?? null;
  };

  const resolveValue = (f: FieldDef, v: Value, path: string): Value | null => {
    switch (f.type.t) {
      case 'money': case 'number':
        if (typeof v !== 'number') { issues.push({ path, message: `ציפיתי למספר ומצאתי "${v}"` }); return null; }
        return v;
      case 'bool':
        if (typeof v !== 'boolean') { issues.push({ path, message: 'ציפיתי ל-true או false' }); return null; }
        return v;
      case 'date':
        if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) { issues.push({ path, message: `תאריך לא תקין "${v}"`, hint: 'פורמט: "2026-11-30"' }); return null; }
        return v;
      case 'month':
        if (typeof v !== 'string' || !/^\d{4}-\d{2}$/.test(v)) { issues.push({ path, message: `חודש לא תקין "${v}"`, hint: 'פורמט: "2026-11"' }); return null; }
        return v;
      case 'enum':
        if (!f.type.values.includes(String(v))) { issues.push({ path, message: `ערך לא מוכר "${v}"`, hint: `אפשרויות: ${f.type.values.join(', ')}` }); return null; }
        return String(v);
      case 'category': return categoryIds(String(v), path);
      case 'account': {
        const a = cat.accounts.find((x) => x.name === String(v));
        if (!a) issues.push({ path, message: `לא מצאתי חשבון "${v}"`, hint: suggest(String(v), cat.accounts.map((x) => x.name)) });
        return a?.id ?? null;
      }
      case 'trip': {
        const t = cat.trips.find((x) => x.name === String(v));
        if (!t) issues.push({ path, message: `לא מצאתי טיול "${v}"`, hint: suggest(String(v), cat.trips.map((x) => x.name)) });
        return t?.id ?? null;
      }
      case 'merchant': {
        const s = cat.merchantSignature(String(v));
        if (!s) issues.push({ path, message: `שם עסק לא תקין "${v}"` });
        return s;
      }
      default: return String(v);
    }
  };

  const descendants = (rootId: string): string[] => {
    const out = [rootId];
    for (let i = 0; i < out.length; i++) for (const c of cat.categories) if (c.parentId === out[i]) out.push(c.id);
    return out;
  };

  const cond = (c: Cond, path: string): RCond | null => {
    switch (c.op) {
      case 'and': case 'or': {
        const items = c.items.map((x, i) => cond(x, `${path} → ${c.op}[${i}]`)).filter(Boolean) as RCond[];
        return items.length === c.items.length ? { op: c.op, items } : null;
      }
      case 'not': { const it = cond(c.item, `${path} → not`); return it ? { op: 'not', item: it } : null; }
      case 'tree': {
        const f = field('category', path);
        const id = categoryIds(c.root, `${path} → tree`);
        return f && id ? { op: 'in', col: f.col, values: descendants(id), negate: !!c.negate } : null;
      }
      case 'in': {
        const f = field(c.field, path);
        if (!f) return null;
        const vals = c.values.map((v) => resolveValue(f, v, `${path} → ${c.field}`));
        return vals.every((v) => v !== null) ? { op: 'in', col: f.col, values: vals as Value[], negate: !!c.negate } : null;
      }
      case 'contains': {
        const f = field(c.field, path);
        if (!f) return null;
        if (f.type.t === 'merchant') { issues.push({ path, message: 'חיפוש חלקי בשם עסק לא נתמך (השמות מוצפנים)', hint: 'השתמש ב-merchant = "שם מלא" או בקטגוריה' }); return null; }
        if (f.type.t !== 'text') { issues.push({ path, message: `contains מותר רק על טקסט, לא על "${c.field}"` }); return null; }
        return { op: 'contains', col: f.col, value: c.value };
      }
      case 'cmp': {
        const f = field(c.field, path);
        if (!f) return null;
        // Closed list: the operator is inserted into SQL text, so anything else (e.g. from an AST that
        // did not come through the parser) is rejected here.
        if (!CMP_OPS.includes(c.cmp)) { issues.push({ path, message: `אופרטור השוואה לא מוכר: "${String(c.cmp).slice(0, 20)}"`, hint: 'מותר: = != > >= < <=' }); return null; }
        const ordered = ['money', 'number', 'date', 'month'].includes(f.type.t);
        if (!['=', '!='].includes(c.cmp) && !ordered) { issues.push({ path, message: `ההשוואה "${c.cmp}" לא מתאימה לשדה "${c.field}"`, hint: 'השתמש ב-= או !=' }); return null; }
        const v = resolveValue(f, c.value, `${path} → ${c.field}`);
        return v === null ? null : { op: 'cmp', col: f.col, cmp: c.cmp, value: v };
      }
    }
  };

  const expr = (e: Expr, path: string): RExpr | null => {
    if (e.kind === 'num') return e;
    if (e.kind === 'bin') {
      const l = expr(e.left, `${path} ${e.op}`);
      const r = expr(e.right, `${path} ${e.op}`);
      return l && r ? { kind: 'bin', op: e.op, left: l, right: r } : null;
    }
    const f = field(e.field, `${path} → ${e.fn}`);
    if (!f) return null;
    if (e.fn !== 'count' && !['money', 'number'].includes(f.type.t)) {
      issues.push({ path: `${path} → ${e.fn}`, message: `${e.fn} דורש שדה מספרי, "${e.field}" אינו מספרי`, hint: e.field === 'id' ? 'לספירה השתמש ב-count(id)' : 'למשל spend, amount' });
      return null;
    }
    if (e.fn === 'last' && (m.from !== 'balances' || m.by !== 'account')) {
      issues.push({ path: `${path} → last`, message: 'last מחזיר את היתרה האחרונה של כל חשבון', hint: 'from balances value last(balance) by account' });
      return null;
    }
    const w = e.where ? cond(e.where, `${path} → ${e.fn} where`) : undefined;
    if (e.where && !w) return null;
    return { kind: 'agg', fn: e.fn, col: f.col, where: w ?? undefined, ...(e.fn === 'last' && src.dateCol ? { dateCol: src.dateCol } : {}) };
  };

  const where = m.where ? cond(m.where, `${base} → where`) : undefined;
  const value = expr(m.value, `${base} → value`);

  let groupCol: string | null = null;
  let groupType: string | null = null;
  if (m.by) {
    const gf = GROUP_FIELDS[m.by];
    const f = gf ? field(gf, `${base} → by`) : null;
    if (f) { groupCol = f.col; groupType = f.type.t; }
  }

  // Period → concrete month keys / date range.
  const period: CheckedMetric['period'] = {};
  const running = financialMonthKey(cat.today, cat.monthStartDay);
  const cur = cat.asOfMonth && /^\d{4}-\d{2}$/.test(cat.asOfMonth) ? cat.asOfMonth : running;
  const p = m.period;
  if (p.type !== 'all' && !src.monthCol && !src.dateCol) {
    if (p.type !== 'this_month') issues.push({ path: `${base} → period`, message: `למקור ${m.from} אין תאריך – אין משמעות לתקופה`, hint: 'השמט את period' });
  } else if (p.type === 'this_month' || p.type === 'last_month' || p.type === 'last_months') {
    const n = p.type === 'last_months' ? p.n ?? 1 : 1;
    // A month that already ended is itself a full month; only the one still running is left out.
    const endKey = p.type === 'last_month' || (p.type === 'last_months' && p.full && cur >= running) ? shiftMonthKey(cur, -1) : cur;
    const months = Array.from({ length: n }, (_, i) => shiftMonthKey(endKey, i - n + 1));
    if (src.monthCol) period.months = months;
    else { period.from = financialMonthRange(months[0]!, cat.monthStartDay).start; period.to = financialMonthRange(months[months.length - 1]!, cat.monthStartDay).end; }
  } else if (p.type === 'range') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(p.to ?? '') || p.from! > p.to!) issues.push({ path: `${base} → period`, message: 'טווח תאריכים לא תקין', hint: 'range "2026-01-01" "2026-06-30"' });
    else { period.from = p.from; period.to = p.to; }
  }
  if (p.byMonth && !src.monthCol && !src.dateCol) issues.push({ path: `${base} → period`, message: 'by month דורש מקור עם תאריך' });

  if (issues.length || !value) return { ok: false, issues: issues.length ? issues : [{ path: base, message: 'value לא תקין' }] };
  return {
    ok: true,
    checked: { source: m, view: src.view, where: where ?? undefined, value, groupCol, groupType, byMonth: !!p.byMonth, monthCol: src.monthCol, dateCol: src.dateCol, period },
  };
}

export function checkProgram(p: Program, cat: Catalog): { ok: true; metrics: CheckedMetric[] } | { ok: false; issues: CheckIssue[] } {
  const all: CheckIssue[] = [];
  const out: CheckedMetric[] = [];
  p.metrics.forEach((m, i) => {
    const r = checkMetric(m, cat, i);
    if (r.ok) out.push(r.checked);
    else all.push(...r.issues);
  });
  return all.length ? { ok: false, issues: all } : { ok: true, metrics: out };
}
