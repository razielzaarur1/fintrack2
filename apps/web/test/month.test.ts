import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byCategory, byMerchant, changes, total, type MonthEntry, type Usual } from '../src/lib/month.ts';

const cats = new Map([['food', null], ['super', 'food'], ['cafe', 'food'], ['car', null], ['fun', null]].map(([id, parent_id]) => [id!, { id: id!, parent_id: parent_id ?? null, name: id! }]));
let n = 0;
const e = (amount: number, categoryId: string | null, merchantKey: string | null, title = 'x'): MonthEntry => ({ txnId: `t${++n}`, date: '2026-11-05', bucket: 'expense', amount, categoryId, isFixed: false, isPending: false, merchantKey, title, installment: null, accountName: 'a' });
const entries = [e(0.1, 'super', 'm1'), e(0.2, 'super', 'm1'), e(500, 'cafe', 'm2'), e(300, 'food', null, 'y'), e(200, 'car', 'm3'), e(-50, 'car', 'm3'), e(40, null, null, 'z')];
const usual: Usual[] = [{ bucket: 'expense', categoryId: 'food', previous: 100, average: 400 }, { bucket: 'expense', categoryId: 'fun', previous: 0, average: 350 }, { bucket: 'income', categoryId: 'car', previous: 1, average: 9999 }];

test('every level adds up to the month, refunds and uncategorized included', () => {
  const roots = byCategory(entries, cats, usual);
  assert.deepEqual(roots.map((g) => [g.categoryId, g.total, g.average]), [['food', 800.3, 400], ['car', 150, 0], [null, 40, 0]]);
  const sum = (xs: { total: number }[]) => Math.round(xs.reduce((a, x) => a + x.total, 0) * 100) / 100;
  assert.equal(sum(roots), total(entries));
  assert.equal(sum(byMerchant(entries)), total(entries));
  for (const g of roots) { assert.equal(sum(g.subs), g.total); for (const s of g.subs) assert.equal(sum(byMerchant(s.entries)), s.total); }
});

test('a running month is never called lower than usual; a category with no spending is a drop', () => {
  const roots = byCategory(entries, cats, usual);
  const done = changes(roots, usual, true);
  assert.equal(done.up?.categoryId, 'food');
  assert.deepEqual([done.down?.categoryId, done.down?.diff], ['fun', -350]);
  assert.equal(changes(roots, usual, false).down, null);
});
