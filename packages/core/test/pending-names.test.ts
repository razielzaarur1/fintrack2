import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBalanceContinuity, matchPending, monitorRecurring, type RecurringItem } from '../src/index.ts';

const row = { accountId: 'c', txnDate: '2026-12-03', amount: -300000, signature: 'כספומט', text: 'כספומט', originalCurrency: null, currency: 'ILS' };

test('a pending charge listed under the start of the name is the posted one', () => {
  const m = matchPending({ ...row, signature: 'כספומט בינלאומי אריאל', text: 'כספומט בינלאומי אריאל' }, [{ id: 'p', ...row }], { days: 5, amountPct: 2 });
  assert.equal(m.pendingId, 'p');
});

test('a pending foreign charge matches the posted shekel one by its original amount', () => {
  const p = { id: 'p', ...row, amount: -968, signature: 'spaceship', text: 'spaceship', currency: 'USD' };
  const m = matchPending({ ...p, amount: -3550, currency: 'ILS', originalAmount: -968, originalCurrency: 'USD' }, [p], { days: 5, amountPct: 2 });
  assert.equal(m.pendingId, 'p');
});

test('no "missing charge" when it arrived under the short name', () => {
  const item: RecurringItem = { id: 'r', accountId: 'c', signature: 'כספומט בינלאומי אריאל', direction: 'debit', frequency: 'monthly', dayOfMonth: 1, amountTypical: 300000, amountMin: 300000, amountMax: 300000,
    status: 'active', lastSeenDate: '2026-11-01', lastSeenAmount: 300000, viaCardAccountId: 'c', endDate: null, kind: 'subscription', name: 'כספומט בינלאומי אריאל' };
  const alerts = monitorRecurring([item], [{ id: 't', accountId: 'c', txnDate: '2026-12-03', amount: -300000, signature: 'כספומט', merchant: 'כספומט', categoryId: null }], '2026-12-06', { dayTolerance: 3, amountTolerancePct: 15, maybeEndedMonths: 2 });
  assert.deepEqual(alerts, []);
});

test('movements dated before the balance included them are not a gap', () => {
  const snaps = [{ asOf: '2026-12-05T22:00:00Z', balance: 1000000 }, { asOf: '2026-12-06T16:00:00Z', balance: 1000000 }, { asOf: '2026-12-07T06:00:00Z', balance: 681798 }];
  const txns = [-18202, -300000].map((amount) => ({ postedDate: '2026-12-06', txnDate: '2026-12-06', amount, arrivedAt: '2026-12-07T05:59:00Z' }));
  assert.deepEqual(checkBalanceContinuity('a', snaps, txns), []);
});
