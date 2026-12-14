import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStatements, matchFee, matchPrepaidLoad, matchRefund, matchSettlement, matchTransfer, parseInstallments, remainingInstallments, type LinkTxn } from '../src/index.ts';

const policy = { minScore: 0.8, minRunnerUpGap: 0.15, mode: 'auto' as const };
let seq = 0;
const tx = (p: Partial<LinkTxn>): LinkTxn => ({
  id: `t${++seq}`, accountId: 'bank', accountKind: 'checking', institution: null, txnDate: '2026-11-10', postedDate: null,
  amount: -1000, currency: 'ILS', originalCurrency: null, kind: 'purchase', status: 'posted', signature: null, brand: null, text: '', ...p,
});

test('statements group by actual charge date (mid-month charge is its own group)', () => {
  const card = { accountId: 'max1', accountKind: 'credit_card' as const, institution: 'max' };
  const s = buildStatements([
    tx({ ...card, amount: -10000, postedDate: '2026-11-10' }),
    tx({ ...card, amount: -5000, postedDate: '2026-11-10' }),
    tx({ ...card, amount: -2000, postedDate: '2026-11-17' }), // immediate charge mid-month
    tx({ ...card, amount: -3000, postedDate: '2026-12-10' }), // deferred
  ], new Map([['max1', 'bank']]));
  assert.deepEqual(s.map((x) => [x.chargeDate, x.itemsTotal]), [['2026-11-10', -15000], ['2026-11-17', -2000], ['2026-12-10', -3000]]);
});

test('settlement links to the single matching statement', () => {
  const card = { accountId: 'max1', accountKind: 'credit_card' as const, institution: 'max' };
  const st = buildStatements([tx({ ...card, amount: -15000, postedDate: '2026-11-10' })], new Map([['max1', 'bank']]));
  const bank = tx({ amount: -15000, txnDate: '2026-11-10', kind: 'card_settlement', text: 'מקס איט פיננסים' });
  const p = matchSettlement(bank, st, { policy, businessDays: 3, institutionNames: new Map([['max', ['מקס']]]) });
  assert.equal(p.decision, 'auto', p.explanation);
  assert.deepEqual(p.chosen?.statementKeys, ['max1|2026-11-10']);
  assert.ok(p.chosen!.parts.length >= 3);
});

test('one bank debit covering two cards of the same issuer', () => {
  const mk = (id: string, amt: number) => tx({ accountId: id, accountKind: 'credit_card', institution: 'max', amount: amt, postedDate: '2026-11-10' });
  const st = buildStatements([mk('maxA', -10000), mk('maxB', -6000)], new Map([['maxA', 'bank'], ['maxB', 'bank']]));
  const p = matchSettlement(tx({ amount: -16000, kind: 'card_settlement' }), st, { policy, businessDays: 3, institutionNames: new Map() });
  assert.equal(p.decision, 'auto', p.explanation);
  assert.equal(p.chosen?.statementKeys?.length, 2);
});

test('two equal statements → ambiguous, nothing linked', () => {
  const mk = (id: string, inst: string) => tx({ accountId: id, accountKind: 'credit_card', institution: inst, amount: -5000, postedDate: '2026-11-10' });
  const st = buildStatements([mk('c1', 'max'), mk('c2', 'visaCal')], new Map());
  const p = matchSettlement(tx({ amount: -5000, kind: 'card_settlement' }), st, { policy, businessDays: 3, institutionNames: new Map() });
  assert.equal(p.decision, 'ambiguous');
  assert.equal(p.chosen, null);
  assert.equal(p.alternatives.length, 2);
});

test('settlement never links a same-account recurring charge (old bug R1)', () => {
  // Bank debit of a pension 1900 must not match the previous month's 1900 in the same account.
  const st = buildStatements([tx({ accountId: 'bank', accountKind: 'checking', amount: -190000, postedDate: '2026-10-14' })], new Map());
  assert.equal(st.length, 0, 'checking rows never form statements');
});

test('funding-account mismatch is impossible', () => {
  const st = buildStatements([tx({ accountId: 'c1', accountKind: 'credit_card', institution: 'max', amount: -5000, postedDate: '2026-11-10' })], new Map([['c1', 'otherBank']]));
  const p = matchSettlement(tx({ accountId: 'bank', amount: -5000, kind: 'card_settlement' }), st, { policy, businessDays: 3, institutionNames: new Map() });
  assert.equal(p.decision, 'none');
});

test('own transfer pair', () => {
  const a = tx({ accountId: 'b1', amount: -1000000, text: 'העברה מהחשבון' });
  const b = tx({ accountId: 'b2', amount: 1000000, txnDate: '2026-11-11', text: 'העברה לחשבון' });
  const p = matchTransfer(a, [a, b], { policy, days: 2, transferWords: (t) => t.text.includes('העברה') });
  assert.equal(p.decision, 'auto', p.explanation);
  assert.equal(p.chosen?.bId, b.id);
});

test('refund partial + full candidates, full wins clearly', () => {
  const r = tx({ accountId: 'c1', accountKind: 'credit_card', amount: 20000, txnDate: '2026-11-10', brand: 'zara', kind: 'refund' });
  const full = tx({ accountId: 'c1', accountKind: 'credit_card', amount: -20000, txnDate: '2026-11-01', brand: 'zara' });
  const other = tx({ accountId: 'c1', accountKind: 'credit_card', amount: -50000, txnDate: '2026-06-01', brand: 'zara' });
  const p = matchRefund(r, [full, other], { policy, lookbackDays: 120 });
  assert.equal(p.chosen?.bId, full.id, JSON.stringify(p));
});

test('prepaid load with discount', () => {
  const load = tx({ accountId: 'pp', accountKind: 'prepaid', amount: 10000, kind: 'prepaid_load' });
  const charge = tx({ accountId: 'card', accountKind: 'credit_card', amount: -9000, text: 'תו הזהב' });
  const p = matchPrepaidLoad(load, [charge], { policy, rule: { textContains: ['תו הזהב'] }, discountPct: 10 });
  assert.equal(p.chosen?.bId, charge.id, p.explanation);
});

test('fee links to the foreign purchase', () => {
  const buy = tx({ accountId: 'c1', accountKind: 'credit_card', amount: -35000, originalCurrency: 'USD' });
  const fee = tx({ accountId: 'c1', accountKind: 'credit_card', amount: -1050, kind: 'fee' });
  const p = matchFee(fee, [buy, fee], { policy });
  assert.equal(p.chosen?.bId, buy.id, p.explanation);
});

test('installments parse + remaining schedule', () => {
  assert.deepEqual(parseInstallments({ number: 3, total: 12 }), { number: 3, total: 12 });
  assert.deepEqual(parseInstallments('תשלום 2 מתוך 6'), { number: 2, total: 6 });
  assert.equal(parseInstallments({ number: 1, total: 1 }), null);
  const r = remainingInstallments({ postedDate: '2026-11-31'.replace('31', '30'), number: 10 }, { total: 12, amount: -25000 });
  assert.deepEqual(r.map((x) => x.date), ['2026-12-30', '2027-01-30']);
});
