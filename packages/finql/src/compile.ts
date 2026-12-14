/**
 * Compile a checked metric to ONE parameterized read-only SQL statement over the fq_* views.
 * Column names come only from the schema table; every user value is a bind parameter.
 */
import { CMP_OPS, type CheckedMetric, type RCond, type RExpr } from './check.ts';

export interface Compiled {
  sql: string;
  params: unknown[];
  hasGroup: boolean;
  byMonth: boolean;
}

function likeEscape(s: string): string {
  return s.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function compile(c: CheckedMetric, opts: { userId: string; monthStartDay: number; maxRows?: number }): Compiled {
  const params: unknown[] = [];
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const user = p(opts.userId);

  const cond = (x: RCond): string => {
    switch (x.op) {
      case 'and': case 'or': return `(${x.items.map(cond).join(` ${x.op.toUpperCase()} `)})`;
      case 'not': return `(NOT COALESCE(${cond(x.item)}, false))`;
      case 'cmp':
        if (!CMP_OPS.includes(x.cmp)) throw new Error(`invalid comparison operator`);
        return `(${x.col} ${x.cmp} ${p(x.value)})`;
      case 'contains': return `(${x.col} ILIKE ${p(`%${likeEscape(String(x.value))}%`)})`;
      case 'in': {
        const numeric = x.values.every((v) => typeof v === 'number');
        const arr = numeric ? `${p(x.values)}::numeric[]` : `${p(x.values.map(String))}::text[]`;
        const lhs = numeric ? x.col : `${x.col}::text`;
        return x.negate ? `(${x.col} IS NULL OR NOT (${lhs} = ANY(${arr})))` : `(${lhs} = ANY(${arr}))`;
      }
    }
  };

  const expr = (e: RExpr): string => {
    if (e.kind === 'num') return `${p(e.value)}::numeric`;
    if (e.kind === 'bin') return e.op === '/' ? `(${expr(e.left)} / NULLIF(${expr(e.right)}, 0))` : `(${expr(e.left)} ${e.op} ${expr(e.right)})`;
    const filter = e.where ? ` FILTER (WHERE ${cond(e.where)})` : '';
    switch (e.fn) {
      case 'sum': return `COALESCE(SUM(${e.col})${filter}, 0)`;
      case 'avg': return `AVG(${e.col})${filter}`;
      case 'min': return `MIN(${e.col})${filter}`;
      case 'max': return `MAX(${e.col})${filter}`;
      case 'count': return `COUNT(DISTINCT ${e.col})${filter}`;
      case 'median': return `percentile_cont(0.5) WITHIN GROUP (ORDER BY ${e.col})${filter}`;
      case 'last': return `(array_agg(${e.col} ORDER BY ${e.dateCol} DESC)${filter})[1]`;
      default: throw new Error(`unknown aggregate ${e.fn}`);
    }
  };

  const where: string[] = [`user_id = ${user}`];
  if (c.period.months && c.monthCol) where.push(`${c.monthCol} = ANY(${p(c.period.months)}::text[])`);
  if (c.period.from && c.dateCol) where.push(`${c.dateCol} >= ${p(c.period.from)}::date`);
  if (c.period.to && c.dateCol) where.push(`${c.dateCol} <= ${p(c.period.to)}::date`);
  if (c.where) where.push(cond(c.where));

  // Only bind the start-day parameter when it is actually used (unused binds make Postgres reject the statement).
  const monthExpr = c.byMonth ? (c.monthCol ?? (c.dateCol ? `fq_month_key(${c.dateCol}, ${p(opts.monthStartDay)}::int)` : null)) : null;
  const cols: string[] = [];
  const groups: string[] = [];
  if (c.groupCol) { cols.push(`${c.groupCol}::text AS g`); groups.push('g'); }
  if (c.byMonth && monthExpr) { cols.push(`${monthExpr} AS m`); groups.push('m'); }
  cols.push(`${expr(c.value)}::float8 AS v`);
  const sort = c.source.sort === 'asc' ? 'ASC' : 'DESC';
  const order = c.byMonth ? `ORDER BY m ASC${c.groupCol ? ', v DESC' : ''}` : c.groupCol ? `ORDER BY v ${sort} NULLS LAST` : '';
  // By month every group has a row per month, and the rows are in month order: a small limit would cut off the latest months.
  const max = c.byMonth ? Math.max(opts.maxRows ?? 500, 20_000) : opts.maxRows ?? 500;
  const limit = c.byMonth ? max : Math.min(c.source.limit ?? max, max);
  const sql = [
    `SELECT ${cols.join(', ')}`,
    `FROM ${c.view}`,
    `WHERE ${where.join(' AND ')}`,
    groups.length ? `GROUP BY ${groups.join(', ')}` : '',
    order,
    groups.length ? `LIMIT ${limit}` : '',
  ].filter(Boolean).join('\n');
  return { sql, params, hasGroup: !!c.groupCol, byMonth: c.byMonth };
}

/** Rows for the independent JS evaluation: same view and period, no other filter. */
export function compileRowsQuery(c: CheckedMetric, opts: { userId: string }): { sql: string; params: unknown[] } {
  const params: unknown[] = [opts.userId];
  const where = ['user_id = $1'];
  if (c.period.months && c.monthCol) { params.push(c.period.months); where.push(`${c.monthCol} = ANY($${params.length}::text[])`); }
  if (c.period.from && c.dateCol) { params.push(c.period.from); where.push(`${c.dateCol} >= $${params.length}::date`); }
  if (c.period.to && c.dateCol) { params.push(c.period.to); where.push(`${c.dateCol} <= $${params.length}::date`); }
  return { sql: `SELECT * FROM ${c.view} WHERE ${where.join(' AND ')} LIMIT 200000`, params };
}
