import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { cmpForm } from '@fintrack/core';
import { checkMetric, checkProgram, compareResults, compile, compileRowsQuery, evaluate, FinqlError, unitOf, parse, printProgram, type Catalog, type ResultRow } from '../src/index.ts';

let db: Db;
let userId: string;
let catalog: Catalog;
let cats: Map<string, string>;

before(async () => {
  db = await createTestDb();
  userId = await db.tx((q) => bootstrap(q));
  const rows = (await db.query<{ id: string; name: string; parent_id: string | null }>('SELECT id, name, parent_id FROM categories')).rows;
  cats = new Map(rows.map((r) => [r.name, r.id]));
  const acc = (await db.query<{ id: string }>(`INSERT INTO accounts(user_id, kind, display_name) VALUES ($1,'credit_card','מקס') RETURNING id`, [userId])).rows[0]!.id;
  const trip = (await db.query<{ id: string }>(`INSERT INTO trips(user_id, name, start_date, end_date) VALUES ($1,'יוון 2026','2026-08-01','2026-08-10') RETURNING id`, [userId])).rows[0]!.id;
  // A few transactions + ledger rows (amounts in shekels)
  const ins = async (date: string, month: string, amount: number, cat: string, bucket: string, opts: { trip?: string; sig?: string; savings?: boolean } = {}) => {
    const t = (await db.query<{ id: string }>(`INSERT INTO transactions(account_id, external_id, txn_date, amount) VALUES ($1, gen_random_uuid()::text, $2, $3) RETURNING id`, [acc, date, amount])).rows[0]!.id;
    await db.query(`INSERT INTO ledger_entries(user_id, txn_id, entry_date, month_key, amount_ils, bucket, category_id, account_id, merchant_signature, trip_id, is_savings, reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'test')`,
      [userId, t, date, month, amount, bucket, cats.get(cat), acc, opts.sig ?? null, opts.trip ?? null, opts.savings ?? false]);
  };
  await ins('2026-08-03', '2026-07', -200, 'מסעדות ופאבים', 'expense', { trip, sig: 'taverna' });
  await ins('2026-08-04', '2026-07', -80, 'בתי קפה', 'expense', { trip });
  await ins('2026-08-05', '2026-07', -500, 'לינה', 'expense', { trip });
  await ins('2026-10-12', '2026-10', -1500, 'מסעדות ופאבים', 'expense', { sig: 'taverna' });
  await ins('2026-10-15', '2026-10', 300, 'מסעדות ופאבים', 'expense'); // refund reduces spend
  await ins('2026-10-20', '2026-10', 12000, 'משכורת', 'income');
  await ins('2026-11-12', '2026-11', -900, 'מסעדות ופאבים', 'expense');
  await ins('2026-11-14', '2026-11', 12000, 'משכורת', 'income');
  await ins('2026-11-14', '2026-11', -1900, 'פנסיה וגמל', 'expense', { savings: true });
  catalog = {
    categories: rows.map((r) => ({ id: r.id, name: r.name, parentId: r.parent_id })),
    accounts: [{ id: acc, name: 'מקס' }],
    trips: [{ id: trip, name: 'יוון 2026' }],
    merchantSignature: (n) => cmpForm(n),
    today: '2026-11-23',
    monthStartDay: 10,
  };
});

after(async () => { await db.close(); });

async function runBoth(src: string): Promise<{ sql: ResultRow[]; js: ResultRow[]; diffs: string[] }> {
  const prog = parse(src);
  const r = checkMetric(prog.metrics[0]!, catalog);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  const c = compile(r.checked, { userId, monthStartDay: 10 });
  const sqlRows = (await db.query<ResultRow>(c.sql, c.params)).rows;
  const rq = compileRowsQuery(r.checked, { userId });
  const raw = (await db.query<Record<string, unknown>>(rq.sql, rq.params)).rows;
  const js = evaluate(r.checked, raw, 10);
  return { sql: sqlRows, js, diffs: compareResults(sqlRows, js) };
}

test('food on vacation, by category – SQL and JS agree', async () => {
  const r = await runBoth(`
    metric "אוכל בחופשה ביוון"
      where bucket = expense and category in tree("אוכלים בחוץ") and trip = "יוון 2026"
      value sum(spend)
      by category
      period all
  `);
  assert.deepEqual(r.diffs, []);
  const total = r.sql.reduce((s, x) => s + Number(x.v), 0);
  assert.equal(total, 280);
});

test('net spend with refund, this month vs last N months by month', async () => {
  const r = await runBoth(`metric "מסעדות" where category = "מסעדות ופאבים" value sum(spend) period last 2 months by month`);
  assert.deepEqual(r.diffs, []);
  assert.deepEqual(r.sql.map((x) => [x.m, Number(x.v)]), [['2026-10', 1200], ['2026-11', 900]]);
});

test('ratio expression with per-aggregate filters', async () => {
  const r = await runBoth(`metric "שיעור יציאות" value sum(spend where category in tree("אוכלים בחוץ")) / sum(earn) period last 2 months`);
  assert.deepEqual(r.diffs, []);
  assert.equal(Number(r.sql[0]!.v).toFixed(4), (2100 / 24000).toFixed(4));
});

test('savings flag + median + count', async () => {
  for (const src of [
    `metric "חיסכון" where is_savings = true value sum(spend) period this month`,
    `metric "חציון" where bucket = expense value median(spend) period all`,
    `metric "מספר עסקאות" value count(id) by bucket period all`,
    `metric "עסק" where merchant = "taverna" value sum(spend) period all`,
  ]) assert.deepEqual((await runBoth(src)).diffs, [], src);
});

test('errors: unknown category with suggestion, wrong types, merchant contains', () => {
  const bad = checkMetric(parse(`metric "x" where category = "מסעדה" value sum(spend)`).metrics[0]!, catalog);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.issues[0]!.hint ?? '', /מסעדות ופאבים/);
  const t = checkMetric(parse(`metric "x" value sum(category)`).metrics[0]!, catalog);
  assert.equal(t.ok, false);
  const m = checkMetric(parse(`metric "x" where merchant contains "tav" value sum(spend)`).metrics[0]!, catalog);
  assert.equal(m.ok, false);
});

test('parse errors carry line/column and hint', () => {
  try {
    parse('metric "x"\n  value sum(spend\n');
    assert.fail('should throw');
  } catch (e) {
    assert.ok(e instanceof FinqlError);
    assert.equal(e.line, 3);
  }
  assert.throws(() => parse('metric "x" value sum(spend) period yesterday'), /תקופה/);
});

test('injection attempts stay data', async () => {
  const r = checkMetric(parse(`metric "x" where category = "'; DROP TABLE transactions; --" value sum(spend)`).metrics[0]!, catalog);
  assert.equal(r.ok, false);
  const ok = checkProgram(parse(`metric "x" where trip = "יוון 2026" value count(id) period all`), catalog);
  assert.equal(ok.ok, true);
  const n = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM transactions');
  assert.ok(Number(n.rows[0]!.n) > 0);
});

test('AST printer round-trips', () => {
  const src = `metric "אוכל" where bucket = expense and category in tree("אוכלים בחוץ") value sum(spend) by month period last 3 full months show line`;
  const p = parse(src);
  assert.deepEqual(parse(printProgram(p)), p);
});

test('comparison operator outside the closed list is rejected (AST not from the parser)', async () => {
  const { CMP_OPS } = await import('../src/index.ts');
  assert.ok(!CMP_OPS.includes('> 0) OR (1=1'));
  assert.throws(() => compile({ view: 'fq_ledger', period: {}, source: {}, where: { op: 'cmp', col: 'amount', cmp: '> 0) OR (1=1', value: 1 } } as never, { userId: 'u', monthStartDay: 1 }), /invalid comparison operator/);
});

test('the unit comes from the formula', () => {
  const unit = (value: string, from = 'ledger') => unitOf(parse(`metric "x" from ${from} value ${value}`).metrics[0]!);
  assert.equal(unit('(sum(earn) - sum(spend) + sum(spend where is_savings = true)) / sum(earn) * 100'), 'percent');
  assert.equal(unit('100 * sum(spend) / sum(earn)'), 'percent');
  assert.equal(unit('100 - sum(spend) / sum(earn) * 100'), 'percent');
  assert.equal(unit('sum(spend) / 6'), 'money');
  assert.equal(unit('sum(spend) / count(date)'), 'money');
  assert.equal(unit('sum(spend) / sum(earn)'), 'number');
  assert.equal(unit('count(date)'), 'number');
  assert.equal(unit('avg(fx_spread_pct)', 'transactions'), 'percent');
  assert.equal(unit('sum(spend) * 100'), 'money');
});

test('"full months" leaves out only the month still running', () => {
  const months = (asOfMonth: string | null) => { const r = checkMetric(parse('metric "x" value sum(spend) period last 2 full months').metrics[0]!, { ...catalog, asOfMonth }); assert.ok(r.ok); return r.checked.period.months; };
  assert.deepEqual(months(null), ['2026-09', '2026-10']);
  assert.deepEqual(months('2026-08'), ['2026-07', '2026-08']);
});

test('last(balance) is the latest balance of a month, not the sum of its days', async () => {
  const acc = catalog.accounts[0]!.id;
  for (const [d, b] of [['2026-10-12', 100], ['2026-10-20', 900], ['2026-11-09', 250], ['2026-11-15', 700]] as const) await db.query('INSERT INTO balances(account_id, as_of, balance_raw, balance_actual) VALUES ($1,$2,$3,$3)', [acc, `${d}T10:00:00Z`, b]);
  const r = await runBoth('metric "x" from balances value last(balance) by account period last 3 months by month');
  assert.deepEqual(r.diffs, []);
  assert.deepEqual(r.sql.map((x) => [x.m, Number(x.v)]), [['2026-10', 250], ['2026-11', 700]]);
  assert.equal(checkMetric(parse('metric "x" value last(spend)').metrics[0]!, catalog).ok, false);
  assert.equal(checkMetric(parse('metric "x" from balances value last(balance)').metrics[0]!, catalog).ok, false);
});
