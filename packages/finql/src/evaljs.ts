/**
 * Independent JavaScript evaluator (plan §12.4 point 5). Re-computes a metric over raw view rows
 * without SQL, so every saved statistic can be cross-checked against the database result.
 */
import { financialMonthKey } from '@fintrack/core';
import type { CheckedMetric, RCond, RExpr } from './check.ts';

export type Row = Record<string, unknown>;
export interface ResultRow { g?: string | null; m?: string | null; v: number | null }

const NUMERIC = /^-?\d+(\.\d+)?$/;

function norm(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' && NUMERIC.test(v)) return Number(v);
  return v;
}

function cmp(a: unknown, op: string, b: unknown): boolean {
  const x = norm(a);
  const y = norm(b);
  if (x === null) return false;
  switch (op) {
    case '=': return String(x) === String(y);
    case '!=': return String(x) !== String(y);
    case '>': return (x as number) > (y as number);
    case '>=': return (x as number) >= (y as number);
    case '<': return (x as number) < (y as number);
    case '<=': return (x as number) <= (y as number);
    default: return false;
  }
}

export function evalCond(c: RCond, r: Row): boolean {
  switch (c.op) {
    case 'and': return c.items.every((i) => evalCond(i, r));
    case 'or': return c.items.some((i) => evalCond(i, r));
    case 'not': return !evalCond(c.item, r);
    case 'cmp': return cmp(r[c.col], c.cmp, c.value);
    case 'contains': return String(r[c.col] ?? '').toLowerCase().includes(String(c.value).toLowerCase());
    case 'in': {
      const v = r[c.col];
      if (v === null || v === undefined) return !!c.negate;
      const hit = c.values.some((x) => (typeof x === 'number' ? Number(v) === x : String(v) === String(x)));
      return c.negate ? !hit : hit;
    }
  }
}

function agg(fn: string, vals: number[], distinct: unknown[]): number | null {
  if (fn === 'count') return new Set(distinct.filter((d) => d !== null && d !== undefined).map(String)).size;
  if (fn === 'sum') return vals.reduce((a, b) => a + b, 0);
  if (!vals.length) return null;
  if (fn === 'avg') return vals.reduce((a, b) => a + b, 0) / vals.length;
  if (fn === 'min') return Math.min(...vals);
  if (fn === 'max') return Math.max(...vals);
  const s = [...vals].sort((a, b) => a - b);
  const mid = (s.length - 1) / 2;
  return (s[Math.floor(mid)]! + s[Math.ceil(mid)]!) / 2;
}

/** The latest value of each account, added up. */
function lastOf(e: Extract<RExpr, { kind: 'agg' }>, rows: Row[]): number | null {
  const latest = new Map<string, { day: string; v: number }>();
  for (const r of rows) {
    const v = norm(r[e.col]);
    const day = String(r[e.dateCol!] ?? '').slice(0, 10);
    const k = String(r.account_id ?? '');
    if (typeof v === 'number' && day >= (latest.get(k)?.day ?? '')) latest.set(k, { day, v });
  }
  return latest.size ? [...latest.values()].reduce((a, x) => a + x.v, 0) : null;
}

/** One aggregate over exactly these rows (its own condition was already applied by the caller). */
export function aggregateRows(e: Extract<RExpr, { kind: 'agg' }>, rows: Row[]): number | null {
  if (e.fn === 'last') return lastOf(e, rows);
  return agg(e.fn, rows.map((r) => norm(r[e.col])).filter((v): v is number => typeof v === 'number'), rows.map((r) => r[e.col]));
}

export function evalExpr(e: RExpr, rows: Row[]): number | null {
  if (e.kind === 'num') return e.value;
  if (e.kind === 'bin') {
    const l = evalExpr(e.left, rows);
    const r = evalExpr(e.right, rows);
    if (l === null || r === null) return null;
    if (e.op === '/') return r === 0 ? null : l / r;
    return e.op === '+' ? l + r : e.op === '-' ? l - r : l * r;
  }
  const sel = e.where ? rows.filter((r) => evalCond(e.where!, r)) : rows;
  return aggregateRows(e, sel);
}

export function evaluate(c: CheckedMetric, rows: Row[], monthStartDay: number): ResultRow[] {
  const filtered = c.where ? rows.filter((r) => evalCond(c.where!, r)) : rows;
  const monthOf = (r: Row): string | null => {
    if (c.monthCol) return (r[c.monthCol] as string) ?? null;
    if (c.dateCol && r[c.dateCol]) return financialMonthKey(String(r[c.dateCol]).slice(0, 10), monthStartDay);
    return null;
  };
  if (!c.groupCol && !c.byMonth) return [{ v: evalExpr(c.value, filtered) }];
  const groups = new Map<string, { g?: string | null; m?: string | null; rows: Row[] }>();
  for (const r of filtered) {
    const raw = c.groupCol ? r[c.groupCol] : undefined;
    const g = c.groupCol ? (raw === null || raw === undefined ? null : String(raw)) : undefined;
    const m = c.byMonth ? monthOf(r) : undefined;
    const k = `${g ?? ''}|${m ?? ''}`;
    let bucket = groups.get(k);
    if (!bucket) { bucket = { g, m, rows: [] }; groups.set(k, bucket); }
    bucket.rows.push(r);
  }
  return [...groups.values()].map((x) => ({ ...(c.groupCol ? { g: x.g } : {}), ...(c.byMonth ? { m: x.m } : {}), v: evalExpr(c.value, x.rows) }));
}

/** Compare SQL and JS results; returns human-readable differences (empty = verified). */
export function compareResults(sql: ResultRow[], js: ResultRow[], tol = 0.01): string[] {
  const key = (r: ResultRow) => `${r.g ?? ''}|${r.m ?? ''}`;
  const jm = new Map(js.map((r) => [key(r), r.v]));
  const diffs: string[] = [];
  for (const r of sql) {
    const a = r.v === null ? null : Number(r.v);
    const b = jm.get(key(r));
    jm.delete(key(r));
    const bothEmpty = (a === null || a === 0) && (b === null || b === undefined || b === 0);
    if (bothEmpty) continue;
    if (a === null || b === null || b === undefined || Math.abs(a - b) > tol) diffs.push(`${key(r)}: SQL=${a} JS=${b}`);
  }
  for (const [k, v] of jm) if (v !== null && v !== 0) diffs.push(`${k}: חסר ב-SQL (JS=${v})`);
  return diffs;
}
