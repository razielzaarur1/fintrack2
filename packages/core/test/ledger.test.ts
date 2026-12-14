import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultSettings } from '@fintrack/contracts';
import { buildLedger, ledgerInvariant, matchPending, realBalance, detectIncludesLimit, type LedgerAccount, type LedgerCategory, type LedgerTxn } from '../src/index.ts';

const cat = (id: string, behavior: 'expense' | 'income' | 'exclude' = 'expense', extra: Partial<LedgerCategory> = {}): LedgerCategory =>
  ({ id, name: id, parentId: null, behavior, systemKey: null, archived: false, defaultFixed: false, isSavings: false, essentiality: 'flexible', ...extra });
const categories = new Map([
  ['food', cat('food')], ['salary', cat('salary', 'income')], ['pension', cat('pension', 'expense', { isSavings: true, defaultFixed: true, essentiality: 'essential' })],
  ['cash', cat('cash')], ['clothes', cat('clothes')], ['xfer', cat('xfer', 'exclude')],
]);
const acc = (id: string, kind: LedgerAccount['kind'], extra: Partial<LedgerAccount> = {}): [string, LedgerAccount] => [id, { id, kind, currency: 'ILS', includeInStats: true, closed: false, ...extra }];
const accounts = new Map([acc('bank', 'checking'), acc('card', 'credit_card'), acc('wallet', 'wallet'), acc('tav', 'prepaid', { prepaid: { countMode: 'purchase', discountPct: 10 } })]);
let n = 0;
const t = (p: Partial<LedgerTxn>): LedgerTxn => ({
  id: `t${++n}`, accountId: 'card', amount: -1000, currency: 'ILS', txnDate: '2026-11-12', effectiveDate: null, status: 'posted', kind: 'purchase',
  isExcluded: false, categoryId: 'food', signature: null, tripId: null, recurringActive: false, installment: null, splits: [], amortization: null,
  refundOfDate: null, fundsPrepaidAccountId: null, fxEstimated: false, ...p,
});
const opts = (stats = {}) => ({ stats: { ...defaultSettings().stats, ...stats }, monthStartDay: 10, accounts, categories, toIls: (a: number) => a });

test('card settlement + card purchases are counted once', () => {
  const txns = [t({ amount: -5000 }), t({ amount: -3000 }), t({ accountId: 'bank', amount: -8000, kind: 'card_settlement', categoryId: 'xfer' })];
  const r = buildLedger(txns, opts());
  assert.equal(r.entries.reduce((s, e) => s + e.amountIls, 0), -8000);
  assert.equal(r.entries.length, 2);
  assert.deepEqual(ledgerInvariant(txns, r), []);
});

test('cash withdrawal vs wallet – never both', () => {
  const txns = [t({ accountId: 'bank', amount: -50000, kind: 'cash_withdrawal', categoryId: 'cash' }), t({ accountId: 'wallet', amount: -20000 })];
  const asExpense = buildLedger(txns, opts({ cashWithdrawal: 'expense' }));
  assert.equal(asExpense.entries.reduce((s, e) => s + e.amountIls, 0), -50000);
  const asWallet = buildLedger(txns, opts({ cashWithdrawal: 'transfer_to_wallet' }));
  assert.equal(asWallet.entries.reduce((s, e) => s + e.amountIls, 0), -20000);
});

test('prepaid: purchase at effective cost, funding charge not counted', () => {
  const txns = [t({ accountId: 'card', amount: -9000, fundsPrepaidAccountId: 'tav' }), t({ accountId: 'tav', amount: 10000, kind: 'prepaid_load' }), t({ accountId: 'tav', amount: -10000 })];
  const r = buildLedger(txns, opts());
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0]!.amountIls, -9000);
  assert.match(r.entries[0]!.reason, /הנחה/);
});

test('refund reduces expense in its category', () => {
  const r = buildLedger([t({ amount: -20000, categoryId: 'clothes' }), t({ amount: 5000, kind: 'refund', categoryId: 'clothes' })], opts());
  assert.equal(r.entries.filter((e) => e.categoryId === 'clothes').reduce((s, e) => s + e.amountIls, 0), -15000);
  assert.ok(r.entries.every((e) => e.bucket === 'expense'));
});

test('pension is a fixed expense flagged as savings', () => {
  const r = buildLedger([t({ accountId: 'bank', amount: -190000, kind: 'savings_deposit', categoryId: 'pension' })], opts());
  assert.equal(r.entries[0]!.bucket, 'expense');
  assert.equal(r.entries[0]!.isSavings, true);
  assert.equal(r.entries[0]!.isFixed, true);
});

test('installments by charge vs by deal', () => {
  const txns = [
    t({ amount: -25000, txnDate: '2026-09-01', installment: { number: 3, total: 12, firstSeen: true } }),
    t({ amount: -25000, txnDate: '2026-09-01', installment: { number: 4, total: 12, firstSeen: false } }),
  ];
  assert.equal(buildLedger(txns, opts()).entries.reduce((s, e) => s + e.amountIls, 0), -50000);
  const deal = buildLedger(txns, opts({ installmentMode: 'by_deal' }));
  assert.equal(deal.entries.length, 1);
  assert.equal(deal.entries[0]!.amountIls, -25000 * 10);
});

test('custom amortization with uneven months', () => {
  const r = buildLedger([t({ amount: -120000, amortization: [{ month: '2026-11', amount: -60000 }, { month: '2026-12', amount: -30000 }, { month: '2027-02', amount: -30000 }] })], opts());
  assert.deepEqual(r.entries.map((e) => [e.monthKey, e.amountIls]), [['2026-11', -60000], ['2026-12', -30000], ['2027-02', -30000]]);
});

test('splits + residual', () => {
  const r = buildLedger([t({ amount: -10000, splits: [{ id: 's1', amount: -6000, categoryId: 'clothes' }] })], opts());
  assert.deepEqual(r.entries.map((e) => [e.categoryId, e.amountIls]), [['clothes', -6000], ['food', -4000]]);
});

test('financial month uses chosen start day (10..9)', () => {
  const r = buildLedger([t({ txnDate: '2026-11-09' }), t({ txnDate: '2026-11-10' })], opts());
  assert.deepEqual(r.entries.map((e) => e.monthKey), ['2026-10', '2026-11']);
});

test('pending matched to the posted row; two candidates → ambiguous', () => {
  const base = { accountId: 'card', txnDate: '2026-11-10', amount: -10000, signature: 'wolt', text: 'wolt', originalCurrency: null };
  assert.equal(matchPending({ ...base, amount: -10300 }, [{ id: 'p1', ...base }], { days: 5, amountPct: 5 }).pendingId, 'p1');
  assert.equal(matchPending(base, [{ id: 'p1', ...base }, { id: 'p2', ...base }], { days: 5, amountPct: 5 }).decision, 'ambiguous');
});

test('real balance removes the overdraft limit', () => {
  assert.deepEqual(realBalance(2500000, 1000000, true), { actual: 1500000, availableCredit: 2500000 });
  assert.deepEqual(realBalance(1500000, 1000000, false), { actual: 1500000, availableCredit: 2500000 });
  assert.equal(detectIncludesLimit(2500000, 1500000, 1000000).proposal, true);
});
