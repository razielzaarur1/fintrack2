/** What a metric's value is measured in, worked out from its formula: money ÷ money × 100 is a percentage, not shekels. */
import type { Expr, Metric } from './ast.ts';
import { SOURCES } from './schema.ts';

export type Unit = 'money' | 'percent' | 'number';

/** Powers of money and of plain quantities, and whether a ratio was multiplied by 100. */
interface Dim { money: number; count: number; hundred: boolean; constant: number | null }

function dim(e: Expr, fields: (typeof SOURCES)['ledger']['fields']): Dim {
  if (e.kind === 'num') return { money: 0, count: 0, hundred: false, constant: e.value };
  if (e.kind === 'agg') {
    if (e.fn !== 'count' && fields[e.field]?.type.t === 'money') return { money: 1, count: 0, hundred: false, constant: null };
    return { money: 0, count: e.field.endsWith('_pct') && e.fn !== 'count' ? 0 : 1, hundred: e.field.endsWith('_pct') && e.fn !== 'count', constant: null };
  }
  const l = dim(e.left, fields), r = dim(e.right, fields);
  if (e.op === '+' || e.op === '-') return l.constant !== null ? { ...r, constant: r.constant !== null ? (e.op === '+' ? l.constant + r.constant : l.constant - r.constant) : null } : l;
  const sign = e.op === '*' ? 1 : -1;
  const constant = l.constant !== null && r.constant !== null ? (e.op === '*' ? l.constant * r.constant : l.constant / r.constant) : null;
  return { money: l.money + sign * r.money, count: l.count + sign * r.count, constant, hundred: constant === null && (l.hundred || r.hundred || (e.op === '*' && (l.constant === 100 || r.constant === 100)) || l.constant === 100) };
}

export function unitOf(m: Metric): Unit {
  const d = dim(m.value, SOURCES[m.from].fields);
  if (d.money === 1) return 'money';
  return d.money === 0 && d.count === 0 && d.hundred ? 'percent' : 'number';
}
