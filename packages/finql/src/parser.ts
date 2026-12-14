/**
 * FinQL text parser. Small closed grammar; every error has line, column and a Hebrew hint.
 *
 *   metric "שם"
 *     [from ledger|transactions|balances|recurring|installments|budgets]
 *     [where <cond>]
 *     value <expr>
 *     [by category|parent_category|merchant|account|month|weekday|trip|essentiality|bucket]
 *     [period last N [full] months [by month] | this month | last month | range "YYYY-MM-DD" "YYYY-MM-DD" [by month] | all [by month]]
 *     [show number|bar|line|pie|table|heatmap] [limit N] [sort asc|desc] [target N]
 *
 *   cond := cond or cond | cond and cond | not cond | ( cond )
 *         | field (= != > >= < <=) literal | field [not] in (lit, …) | category [not] in tree("…")
 *         | field contains "…"
 *   expr := expr (+ - * /) expr | number | ( expr ) | sum|avg|median|count|min|max|last ( field [where cond] )
 */
import type { Agg, Cond, Expr, GroupBy, Metric, Period, Program, Show, Source, Value } from './ast.ts';

export class FinqlError extends Error {
  readonly line: number;
  readonly col: number;
  readonly hint: string | undefined;
  constructor(message: string, line: number, col: number, hint?: string) {
    super(message);
    this.line = line;
    this.col = col;
    this.hint = hint;
  }
  toJSON() {
    return { message: this.message, line: this.line, col: this.col, hint: this.hint };
  }
}

type TokType = 'ident' | 'string' | 'number' | 'op' | 'punct' | 'eof';
interface Tok { type: TokType; value: string; line: number; col: number }

const SOURCES: Source[] = ['ledger', 'transactions', 'balances', 'recurring', 'installments', 'budgets'];
const GROUPS: GroupBy[] = ['category', 'parent_category', 'merchant', 'account', 'month', 'weekday', 'date', 'trip', 'essentiality', 'bucket', 'is_fixed', 'is_savings'];
const SHOWS: Show[] = ['number', 'bar', 'line', 'pie', 'table', 'heatmap'];
const AGGS: Agg[] = ['sum', 'avg', 'median', 'count', 'min', 'max', 'last'];

export function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0, line = 1, col = 1;
  const adv = (n = 1) => { for (let k = 0; k < n; k++) { if (src[i] === '\n') { line++; col = 1; } else col++; i++; } };
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { adv(); continue; }
    if (c === '#') { while (i < src.length && src[i] !== '\n') adv(); continue; }
    const start = { line, col };
    if (c === '"' || c === '“' || c === '”') {
      adv();
      let s = '';
      while (i < src.length && !['"', '“', '”'].includes(src[i]!)) {
        if (src[i] === '\n') throw new FinqlError('מחרוזת לא נסגרה', start.line, start.col, 'הוסף " בסוף הטקסט');
        s += src[i];
        adv();
      }
      if (i >= src.length) throw new FinqlError('מחרוזת לא נסגרה', start.line, start.col, 'הוסף " בסוף הטקסט');
      adv();
      toks.push({ type: 'string', value: s, ...start });
      continue;
    }
    if (/[0-9]/.test(c) || (c === '-' && /[0-9]/.test(src[i + 1] ?? '') && (toks.length === 0 || ['op', 'punct'].includes(toks[toks.length - 1]!.type)))) {
      let s = c;
      adv();
      while (i < src.length && /[0-9._]/.test(src[i]!)) { if (src[i] !== '_') s += src[i]; adv(); }
      toks.push({ type: 'number', value: s, ...start });
      continue;
    }
    if (/[A-Za-z_֐-׿]/.test(c)) {
      let s = '';
      while (i < src.length && /[A-Za-z0-9_֐-׿]/.test(src[i]!)) { s += src[i]; adv(); }
      toks.push({ type: 'ident', value: s.toLowerCase(), ...start });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['!=', '>=', '<='].includes(two)) { toks.push({ type: 'op', value: two, ...start }); adv(2); continue; }
    if ('=<>+-*/'.includes(c)) { toks.push({ type: 'op', value: c, ...start }); adv(); continue; }
    if ('(),'.includes(c)) { toks.push({ type: 'punct', value: c, ...start }); adv(); continue; }
    throw new FinqlError(`תו לא מוכר "${c}"`, line, col);
  }
  toks.push({ type: 'eof', value: '', line, col });
  return toks;
}

class P {
  private i = 0;
  private readonly t: Tok[];
  constructor(t: Tok[]) { this.t = t; }
  peek(o = 0) { return this.t[Math.min(this.i + o, this.t.length - 1)]!; }
  next() { return this.t[this.i++]!; }
  is(type: TokType, value?: string, o = 0) { const k = this.peek(o); return k.type === type && (value === undefined || k.value === value); }
  isKw(v: string, o = 0) { return this.is('ident', v, o); }
  err(msg: string, hint?: string, tok = this.peek()): never { throw new FinqlError(msg, tok.line, tok.col, hint); }
  expectKw(v: string, hint?: string) { if (!this.isKw(v)) this.err(`ציפיתי ל-"${v}" ומצאתי "${this.peek().value || 'סוף'}"`, hint); return this.next(); }
  expectPunct(v: string) { if (!this.is('punct', v)) this.err(`ציפיתי ל-"${v}"`); return this.next(); }
  oneOf<T extends string>(list: readonly T[], what: string): T {
    const k = this.peek();
    if (k.type !== 'ident' || !list.includes(k.value as T)) this.err(`${what} לא מוכר: "${k.value}"`, `אפשרויות: ${list.join(', ')}`);
    this.next();
    return k.value as T;
  }
  number(): number {
    const k = this.peek();
    if (k.type !== 'number') this.err('ציפיתי למספר');
    this.next();
    const n = Number(k.value);
    if (!Number.isFinite(n)) this.err(`מספר לא תקין "${k.value}"`, undefined, k);
    return n;
  }
  string(): string {
    const k = this.peek();
    if (k.type !== 'string') this.err('ציפיתי לטקסט בגרשיים', 'למשל "מסעדות ופאבים"');
    this.next();
    return k.value;
  }

  program(): Program {
    const metrics: Metric[] = [];
    while (!this.is('eof')) metrics.push(this.metric());
    if (!metrics.length) this.err('ההגדרה ריקה', 'התחל ב-metric "שם"');
    return { metrics };
  }

  metric(): Metric {
    this.expectKw('metric', 'כל הגדרה מתחילה ב-metric "שם"');
    const name = this.string();
    const m: Partial<Metric> & { name: string } = { name };
    const seen = new Set<string>();
    const clauses = ['from', 'where', 'value', 'by', 'period', 'show', 'limit', 'sort', 'target'];
    while (this.is('ident') && clauses.includes(this.peek().value)) {
      const kw = this.next();
      if (seen.has(kw.value)) this.err(`"${kw.value}" מופיע פעמיים`, undefined, kw);
      seen.add(kw.value);
      switch (kw.value) {
        case 'from': m.from = this.oneOf(SOURCES, 'מקור'); break;
        case 'where': m.where = this.cond(); break;
        case 'value': m.value = this.expr(); break;
        case 'by': m.by = this.oneOf(GROUPS, 'קיבוץ'); break;
        case 'period': m.period = this.period(); break;
        case 'show': m.show = this.oneOf(SHOWS, 'תצוגה'); break;
        case 'limit': m.limit = this.number(); break;
        case 'sort': m.sort = this.oneOf(['asc', 'desc'] as const, 'מיון'); break;
        case 'target': m.target = this.number(); break;
      }
    }
    if (!this.isKw('metric') && !this.is('eof')) this.err(`מילה לא צפויה "${this.peek().value}"`, `אחרי ההגדרה אפשר: ${clauses.join(', ')}`);
    if (!m.value) this.err('חסר value', 'למשל: value sum(spend)');
    return {
      name: m.name,
      from: m.from ?? 'ledger',
      where: m.where,
      value: m.value,
      by: m.by,
      period: m.period ?? { type: 'this_month' },
      show: m.show ?? (m.by ? 'bar' : m.period?.byMonth ? 'line' : 'number'),
      limit: m.limit,
      sort: m.sort,
      target: m.target,
    };
  }

  period(): Period {
    let p: Period;
    if (this.isKw('last') && this.is('number', undefined, 1)) {
      this.next();
      const n = this.number();
      if (!Number.isInteger(n) || n < 1 || n > 120) this.err('מספר חודשים חייב להיות בין 1 ל-120');
      const full = this.isKw('full');
      if (full) this.next();
      if (!this.isKw('months') && !this.isKw('month')) this.err('ציפיתי ל-months');
      this.next();
      p = { type: 'last_months', n, full };
    } else if (this.isKw('this')) { this.next(); this.expectKw('month'); return { type: 'this_month' }; }
    else if (this.isKw('last')) { this.next(); this.expectKw('month'); return { type: 'last_month' }; }
    else if (this.isKw('range')) { this.next(); p = { type: 'range', from: this.string(), to: this.string() }; }
    else if (this.isKw('all')) { this.next(); p = { type: 'all' }; }
    else this.err('תקופה לא מוכרת', 'last 6 months | this month | last month | range "2026-01-01" "2026-06-30" | all');
    if (this.isKw('by') && this.isKw('month', 1)) { this.next(); this.next(); p.byMonth = true; }
    return p;
  }

  cond(): Cond {
    let left = this.condAnd();
    while (this.isKw('or')) { this.next(); left = { op: 'or', items: [left, this.condAnd()] }; }
    return left;
  }
  condAnd(): Cond {
    let left = this.condUnary();
    while (this.isKw('and')) { this.next(); left = { op: 'and', items: [left, this.condUnary()] }; }
    return left;
  }
  condUnary(): Cond {
    if (this.isKw('not')) { this.next(); return { op: 'not', item: this.condUnary() }; }
    if (this.is('punct', '(')) { this.next(); const c = this.cond(); this.expectPunct(')'); return c; }
    return this.predicate();
  }
  literal(): Value {
    const k = this.peek();
    if (k.type === 'string') { this.next(); return k.value; }
    if (k.type === 'number') return this.number();
    if (k.type === 'ident' && (k.value === 'true' || k.value === 'false')) { this.next(); return k.value === 'true'; }
    if (k.type === 'ident') { this.next(); return k.value; } // bare enum words: expense, income …
    return this.err('ציפיתי לערך');
  }
  predicate(): Cond {
    const f = this.peek();
    if (f.type !== 'ident') this.err('ציפיתי לשם שדה');
    this.next();
    const field = f.value;
    const negate = this.isKw('not') && this.isKw('in', 1);
    if (negate) this.next();
    if (this.isKw('in')) {
      this.next();
      if (this.isKw('tree')) {
        this.next();
        if (field !== 'category') this.err('tree() מותר רק עם category', undefined, f);
        this.expectPunct('(');
        const root = this.string();
        this.expectPunct(')');
        return { op: 'tree', field: 'category', root, negate };
      }
      this.expectPunct('(');
      const values: Value[] = [this.literal()];
      while (this.is('punct', ',')) { this.next(); values.push(this.literal()); }
      this.expectPunct(')');
      return { op: 'in', field, values, negate };
    }
    if (this.isKw('contains')) { this.next(); return { op: 'contains', field, value: this.string() }; }
    const op = this.peek();
    if (op.type !== 'op' || !['=', '!=', '>', '>=', '<', '<='].includes(op.value)) this.err(`ציפיתי להשוואה אחרי "${field}"`, '= != > >= < <= in contains');
    this.next();
    return { op: 'cmp', field, cmp: op.value as '=', value: this.literal() };
  }

  expr(): Expr {
    let left = this.term();
    while (this.is('op', '+') || this.is('op', '-')) { const op = this.next().value as '+'; left = { kind: 'bin', op, left, right: this.term() }; }
    return left;
  }
  term(): Expr {
    let left = this.factor();
    while (this.is('op', '*') || this.is('op', '/')) { const op = this.next().value as '*'; left = { kind: 'bin', op, left, right: this.factor() }; }
    return left;
  }
  factor(): Expr {
    if (this.is('number')) return { kind: 'num', value: this.number() };
    if (this.is('punct', '(')) { this.next(); const e = this.expr(); this.expectPunct(')'); return e; }
    const k = this.peek();
    if (k.type === 'ident' && AGGS.includes(k.value as Agg)) {
      this.next();
      this.expectPunct('(');
      const fTok = this.peek();
      if (fTok.type !== 'ident') this.err('ציפיתי לשם שדה בתוך הפונקציה', 'למשל sum(spend) או count(id)');
      this.next();
      let where: Cond | undefined;
      if (this.isKw('where')) { this.next(); where = this.cond(); }
      this.expectPunct(')');
      return { kind: 'agg', fn: k.value as Agg, field: fTok.value, where };
    }
    return this.err(`ציפיתי לפונקציה (${AGGS.join(', ')}) או מספר`);
  }
}

export function parse(src: string): Program {
  return new P(tokenize(src)).program();
}
