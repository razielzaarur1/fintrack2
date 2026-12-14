/**
 * JSON Schema of the FinQL AST for Gemini structured output, plus a printer that turns an AST
 * back into FinQL text so the user always sees readable code for whatever the AI produced.
 */
import type { Cond, Expr, Metric, Program, Value } from './ast.ts';

const value = { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] };

// Gemini schemas cannot be recursive, so conditions are limited to 3 levels of nesting.
function condSchema(depth: number): Record<string, unknown> {
  const leaf = {
    type: 'object',
    properties: {
      op: { type: 'string', enum: depth > 0 ? ['cmp', 'in', 'tree', 'contains', 'and', 'or', 'not'] : ['cmp', 'in', 'tree', 'contains'] },
      field: { type: 'string' },
      cmp: { type: 'string', enum: ['=', '!=', '>', '>=', '<', '<='] },
      value,
      values: { type: 'array', items: value },
      root: { type: 'string' },
      negate: { type: 'boolean' },
      ...(depth > 0 ? { items: { type: 'array', items: condSchema(depth - 1) }, item: condSchema(depth - 1) } : {}),
    },
    required: ['op'],
  };
  return leaf;
}

function exprSchema(depth: number): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: depth > 0 ? ['agg', 'num', 'bin'] : ['agg', 'num'] },
      fn: { type: 'string', enum: ['sum', 'avg', 'median', 'count', 'min', 'max', 'last'] },
      field: { type: 'string' },
      where: condSchema(2),
      value: { type: 'number' },
      op: { type: 'string', enum: ['+', '-', '*', '/'] },
      ...(depth > 0 ? { left: exprSchema(depth - 1), right: exprSchema(depth - 1) } : {}),
    },
    required: ['kind'],
  };
}

export const astJsonSchema = {
  type: 'object',
  properties: {
    metrics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          from: { type: 'string', enum: ['ledger', 'transactions', 'balances', 'recurring', 'installments', 'budgets'] },
          where: condSchema(3),
          value: exprSchema(2),
          by: { type: 'string', enum: ['category', 'parent_category', 'merchant', 'account', 'month', 'weekday', 'date', 'trip', 'essentiality', 'bucket', 'is_fixed', 'is_savings'] },
          period: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['last_months', 'this_month', 'last_month', 'range', 'all'] },
              n: { type: 'integer' }, full: { type: 'boolean' }, from: { type: 'string' }, to: { type: 'string' }, byMonth: { type: 'boolean' },
            },
            required: ['type'],
          },
          show: { type: 'string', enum: ['number', 'bar', 'line', 'pie', 'table', 'heatmap'] },
          limit: { type: 'integer' },
          sort: { type: 'string', enum: ['asc', 'desc'] },
          target: { type: 'number' },
        },
        required: ['name', 'from', 'value', 'period', 'show'],
      },
    },
  },
  required: ['metrics'],
} as const;

const lit = (v: Value) => (typeof v === 'string' ? (/^[a-z_]+$/.test(v) ? v : `"${v}"`) : String(v));

export function printCond(c: Cond): string {
  switch (c.op) {
    case 'and': case 'or': return c.items.map((i) => (i.op === 'and' || i.op === 'or' ? `(${printCond(i)})` : printCond(i))).join(` ${c.op} `);
    case 'not': return `not (${printCond(c.item)})`;
    case 'tree': return `category ${c.negate ? 'not ' : ''}in tree("${c.root}")`;
    case 'in': return `${c.field} ${c.negate ? 'not ' : ''}in (${c.values.map(lit).join(', ')})`;
    case 'contains': return `${c.field} contains "${c.value}"`;
    case 'cmp': return `${c.field} ${c.cmp} ${lit(c.value)}`;
  }
}

export function printExpr(e: Expr): string {
  if (e.kind === 'num') return String(e.value);
  if (e.kind === 'bin') return `(${printExpr(e.left)} ${e.op} ${printExpr(e.right)})`;
  return `${e.fn}(${e.field}${e.where ? ` where ${printCond(e.where)}` : ''})`;
}

export function printMetric(m: Metric): string {
  const lines = [`metric "${m.name}"`, `  from ${m.from}`];
  if (m.where) lines.push(`  where ${printCond(m.where)}`);
  lines.push(`  value ${printExpr(m.value)}`);
  if (m.by) lines.push(`  by ${m.by}`);
  const p = m.period;
  const per = p.type === 'last_months' ? `last ${p.n}${p.full ? ' full' : ''} months` : p.type === 'this_month' ? 'this month' : p.type === 'last_month' ? 'last month' : p.type === 'range' ? `range "${p.from}" "${p.to}"` : 'all';
  lines.push(`  period ${per}${p.byMonth ? ' by month' : ''}`);
  lines.push(`  show ${m.show}`);
  if (m.limit) lines.push(`  limit ${m.limit}`);
  if (m.sort) lines.push(`  sort ${m.sort}`);
  if (m.target !== undefined) lines.push(`  target ${m.target}`);
  return lines.join('\n');
}

export function printProgram(p: Program): string {
  return p.metrics.map(printMetric).join('\n\n');
}
