import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '../src/testing.ts';
import { bootstrap, migrate } from '../src/index.ts';

test('migrations apply, are idempotent, and bootstrap seeds everything', async () => {
  const db = await createTestDb();
  assert.deepEqual(await migrate(db), [], 'second run applies nothing');
  const userId = await db.tx((q) => bootstrap(q));
  const again = await db.tx((q) => bootstrap(q));
  assert.equal(userId, again);
  const cats = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM categories');
  assert.ok(Number(cats.rows[0]!.n) > 80);
  const keys = await db.query<{ system_key: string }>(`SELECT system_key FROM categories WHERE system_key IS NOT NULL`);
  for (const k of ['uncategorized', 'income_unclassified', 'card_settlement', 'own_transfer', 'salary', 'savings', 'fees', 'cash']) {
    assert.ok(keys.rows.some((r) => r.system_key === k), `system key ${k}`);
  }
  const dir = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM merchant_directory');
  assert.ok(Number(dir.rows[0]!.n) > 150);
  const s = await db.query<{ value: { monthStartDay: number } }>(`SELECT value FROM settings WHERE grp='general'`);
  assert.equal(s.rows[0]!.value.monthStartDay, 1);
  // DATE comes back as plain text (no timezone shift)
  const d = await db.query<{ d: string }>(`SELECT '2026-11-05'::date AS d`);
  assert.equal(d.rows[0]!.d, '2026-11-05');
  // self-parent category is rejected
  await assert.rejects(db.query(`UPDATE categories SET parent_id = id WHERE system_key='fees'`));
  await db.close();
});
