import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markedTotals } from '../src/lib/marked.ts';

test('marked transactions: exact, charges and credits apart, each currency on its own', () => {
  const t = markedTotals([{ amount: -0.1, currency: 'ILS' }, { amount: -0.2, currency: 'ILS' }, { amount: 5, currency: 'USD' }, { amount: 100, currency: 'ILS' }]);
  assert.deepEqual(t, [{ currency: 'ILS', net: 99.7, out: -0.3, in: 100 }, { currency: 'USD', net: 5, out: 0, in: 5 }]);
  assert.deepEqual(markedTotals([]), []);
});
