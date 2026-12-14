import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { ensureSystemWidgets, runFinql, silentLogger, SYSTEM_WIDGETS, yearStats, type AppContext } from '../src/index.ts';

test('the year: finished months only, adds up, and agrees with FinQL', async () => {
  const db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  const cipher = new FieldCipher(parseDataKey('b2'.repeat(32)));
  const ctx: AppContext = { db, cipher, userId, log: silentLogger, now: () => new Date('2026-11-23T09:00:00Z') };
  const start = (await db.query<{ d: number }>(`SELECT (value->>'monthStartDay')::int AS d FROM settings WHERE grp='general'`)).rows[0]!.d;
  const cats = new Map((await db.query<{ id: string; name: string }>('SELECT id, name FROM categories')).rows.map((r) => [r.name, r.id]));
  const acc = (await db.query<{ id: string }>(`INSERT INTO accounts(user_id, kind, display_name) VALUES ($1,'checking','בנק') RETURNING id`, [userId])).rows[0]!.id;
  const add = async (month: string, amount: number, cat: string, o: { fixed?: boolean; savings?: boolean; sig?: string } = {}) => {
    const day = `${month}-${String(Math.min(28, start + 5)).padStart(2, '0')}`;
    const t = (await db.query<{ id: string }>(`INSERT INTO transactions(account_id, external_id, txn_date, amount, merchant_signature, merchant_enc) VALUES ($1, gen_random_uuid()::text, $2, $3, $4, $5) RETURNING id`, [acc, day, amount, o.sig ?? null, o.sig ? cipher.encrypt(`חנות ${o.sig}`) : null])).rows[0]!.id;
    await db.query(`INSERT INTO ledger_entries(user_id, txn_id, entry_date, month_key, amount_ils, bucket, category_id, account_id, merchant_signature, is_fixed, is_savings, reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'t')`,
      [userId, t, day, month, amount, cat === 'משכורת' ? 'income' : 'expense', cats.get(cat), acc, o.sig ?? null, !!o.fixed, !!o.savings]);
  };
  const months = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10'];
  for (const [i, m] of months.entries()) {
    if (m !== '2026-06') await add(m, 10000, 'משכורת');
    await add(m, -3000, 'דמי שכירות', { fixed: true });
    await add(m, -1000, 'פנסיה וגמל', { fixed: true, savings: true });
    await add(m, i < 4 ? -100 : -700, 'בתי קפה', { sig: 'a' });
  }
  await add('2026-10', 50, 'בתי קפה', { sig: 'a' });
  await add('2026-11', -9999, 'בתי קפה', { sig: 'a' });

  const y = await yearStats(ctx, null);
  assert.deepEqual(y.months.map((m) => m.month), months, 'from the first month with data, without the running one');
  for (const m of y.months) assert.equal(Math.round(m.income - m.fixed - m.variable - m.savings - m.left), 0);
  assert.equal(y.months[2]!.rate, null, 'no income: no rate, not 0');
  assert.equal(y.totals.expense, y.categories.reduce((a, c) => a + c.total, 0));
  assert.equal(y.totals.income, 60000);
  const cafe = y.changes.find((c) => c.categoryId === cats.get('בתי קפה'))!;
  assert.equal(cafe.before, 100);
  assert.ok(cafe.diff > 500);
  assert.equal(y.changes.length, 1);
  assert.deepEqual(y.merchants.map((m) => [m.name, m.total, m.visits]), [['חנות a', 2450, 7]]);
  assert.equal(y.sizes.reduce((a, s) => a + s.count, 0), 7);
  assert.equal((await yearStats(ctx, '2026-05')).months.length, 2);
  assert.deepEqual((await yearStats(ctx, '2025-01')).months, []);

  const run = async (source: string) => { const r = await runFinql(ctx, db, source, { verify: true }); assert.ok(r.ok); assert.equal(r.metrics[0]!.verified, true); return r.metrics[0]!; };
  const rate = await run(SYSTEM_WIDGETS.find((w) => w.key === 'savings_rate')!.source);
  assert.equal(rate.unit, 'percent');
  assert.equal(rate.empty, null);
  assert.deepEqual(rate.months, months);
  for (const r of rate.rows) assert.equal(r.value === null ? null : Math.round(r.value * 10) / 10, y.months.find((m) => m.month === r.month)!.rate);
  const gap = await run('metric "x" where category = "בתי קפה" and merchant = "אין כזה" value sum(spend) period last 3 months by month');
  assert.deepEqual(gap.months, []);
  const now = await run('metric "x" where bucket = income value sum(earn) period last 8 months by month');
  assert.deepEqual([now.months.at(0), now.months.at(-1), now.partialMonth, now.empty], ['2026-04', '2026-11', '2026-11', 0]);
  await db.close();
});

test('corrected built-in charts replace the old text, but not one you edited, and stay where you put them', async () => {
  const db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  const ctx: AppContext = { db, cipher: new FieldCipher(parseDataKey('b2'.repeat(32))), userId, log: silentLogger, now: () => new Date('2026-11-23T09:00:00Z') };
  await ensureSystemWidgets(ctx);
  await db.query(`UPDATE finql_definitions SET name='שיעור חיסכון', source_text='old', placement = placement || '{"visible":false}' WHERE placement->>'key'='savings_rate'`);
  await db.query(`UPDATE finql_definitions SET source_text='mine', version=2 WHERE placement->>'key'='balances'`);
  await ensureSystemWidgets(ctx);
  const rows = (await db.query<{ key: string; source_text: string; placement: { visible: boolean } }>(`SELECT placement->>'key' AS key, source_text, placement FROM finql_definitions`)).rows;
  assert.equal(rows.length, SYSTEM_WIDGETS.length);
  const of = (k: string) => rows.find((r) => r.key === k)!;
  assert.match(of('savings_rate').source_text, /full months/);
  assert.equal(of('savings_rate').placement.visible, false);
  assert.equal(of('balances').source_text, 'mine');
  await db.close();
});
