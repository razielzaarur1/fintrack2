/**
 * FinQL AST (plan §12.4). The same shape is produced by the text parser and by Gemini
 * (structured output against `astJsonSchema`), so AI output can never have syntax errors.
 */

export type Source = 'ledger' | 'transactions' | 'balances' | 'recurring' | 'installments' | 'budgets';

export type Value = string | number | boolean;

export type Cond =
  | { op: 'cmp'; field: string; cmp: '=' | '!=' | '>' | '>=' | '<' | '<='; value: Value }
  | { op: 'in'; field: string; values: Value[]; negate?: boolean }
  | { op: 'tree'; field: 'category'; root: string; negate?: boolean }  // category in tree("…")
  | { op: 'contains'; field: string; value: string }
  | { op: 'and' | 'or'; items: Cond[] }
  | { op: 'not'; item: Cond };

/** `last` = the latest balance of each account (balances only: adding up the balance of every day means nothing). */
export type Agg = 'sum' | 'avg' | 'median' | 'count' | 'min' | 'max' | 'last';

export type Expr =
  | { kind: 'agg'; fn: Agg; field: string; where?: Cond }
  | { kind: 'num'; value: number }
  | { kind: 'bin'; op: '+' | '-' | '*' | '/'; left: Expr; right: Expr };

export type GroupBy = 'category' | 'parent_category' | 'merchant' | 'account' | 'month' | 'weekday' | 'date' | 'trip' | 'essentiality' | 'bucket' | 'is_fixed' | 'is_savings';

export interface Period {
  type: 'last_months' | 'this_month' | 'last_month' | 'range' | 'all';
  n?: number;
  full?: boolean;               // exclude the current (partial) month
  from?: string;
  to?: string;
  byMonth?: boolean;
}

export type Show = 'number' | 'bar' | 'line' | 'pie' | 'table' | 'heatmap';

export interface Metric {
  name: string;
  from: Source;
  where?: Cond;
  value: Expr;
  by?: GroupBy;
  period: Period;
  show: Show;
  limit?: number;
  sort?: 'asc' | 'desc';
  target?: number;
}

export interface Program {
  metrics: Metric[];
}
