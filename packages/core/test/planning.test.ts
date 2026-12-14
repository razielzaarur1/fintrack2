import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBalanceContinuity, checkBudgetPlan, detectRecurring, incomeEvents, monitorRecurring, recurringEvents, runTxnChecks, simulate, buildBudgetPlan, categoryStats, type CheckTxn, type RecTxn, type RecurringItem , nextRegularBill, usualChargeDay } from '../src/index.ts';

const P = { minOccurrences: 3, windowMonths: 4, dayTolerance: 3, amountTolerancePct: 15 };
const r = (date: string, amount: number, signature = 'netflix'): RecTxn => ({ id: date + signature, accountId: 'bank', txnDate: date, amount, signature, categoryId: 'subs' });

test('detects monthly recurring incl. month-end wraparound', () => {
  const c = detectRecurring([r('2026-08-30', -5500), r('2026-09-01', -5500), r('2026-10-31', -5500), r('2026-11-02', -5500)], '2026-11-23', P);
  assert.equal(c.length, 1);
  assert.equal(c[0]!.amountTypical, 5500);
  assert.equal(c[0]!.variable, false);
});

test('irregular days are not recurring', () => {
  assert.equal(detectRecurring([r('2026-08-03', -5000), r('2026-09-20', -5000), r('2026-10-11', -5000)], '2026-11-23', P).length, 0);
});

const item = (over: Partial<RecurringItem> = {}): RecurringItem => ({ id: 'i1', accountId: 'bank', signature: 'netflix', direction: 'debit', frequency: 'monthly', dayOfMonth: 5, amountTypical: 5500, amountMin: 5500, amountMax: 5500, status: 'active', lastSeenDate: '2026-10-05', lastSeenAmount: 5500, viaCardAccountId: null, endDate: null, kind: 'subscription', name: 'נטפליקס', ...over });
const M = { dayTolerance: 3, amountTolerancePct: 15, maybeEndedMonths: 2 };

test('price increase alert', () => {
  const a = monitorRecurring([item()], [r('2026-11-05', -6000)], '2026-11-23', M);
  assert.equal(a[0]?.type, 'recurring_price_up');
  assert.match(a[0]!.message, /55.*60/);
});

test('missing charge alert after tolerance', () => {
  assert.equal(monitorRecurring([item()], [], '2026-11-06', M).length, 0);
  assert.equal(monitorRecurring([item()], [], '2026-11-10', M)[0]?.type, 'recurring_missing');
});

test('salary missing alert', () => {
  const a = monitorRecurring([item({ id: 's', direction: 'credit', dayOfMonth: 6, amountTypical: 1200000, name: 'משכורת', signature: 'acme' })], [], '2026-11-12', M);
  assert.equal(a[0]?.type, 'salary_missing');
});

test('card charge > balance, salary arrives AFTER the charge → alert with details', () => {
  const events = [
    { date: '2026-12-02', amount: -800000, label: 'מקס', source: 'card' as const, confidence: 1, ref: 'max' },
    ...incomeEvents([{ id: 'sal', accountId: 'b', name: 'משכורת', dayFrom: 5, dayTo: 7, amountTypical: 1200000, confidence: 0.9, lastSeenDate: '2026-11-06' }], '2026-11-23', 30),
  ];
  const f = simulate({ id: 'b', name: 'עו"ש', realBalance: 500000, balanceAsOf: '2026-11-23', overdraftLimit: 1000000, lowThreshold: null }, events, '2026-11-23', 30);
  const a = f.alerts.find((x) => x.type === 'card_over_balance');
  assert.ok(a, JSON.stringify(f.alerts));
  assert.equal((a!.details.incomeAfterCharge as unknown[]).length, 1);
  assert.equal(f.lowest.balance, -300000);
  assert.ok(f.alerts.some((x) => x.type === 'forecast_negative'));
});

test('salary BEFORE the card charge → no card alert', () => {
  const events = [
    { date: '2026-12-10', amount: -800000, label: 'מקס', source: 'card' as const, confidence: 1 },
    ...incomeEvents([{ id: 'sal', accountId: 'b', name: 'משכורת', dayFrom: 5, dayTo: 7, amountTypical: 1200000, confidence: 0.9, lastSeenDate: '2026-11-06' }], '2026-11-23', 30),
  ];
  const f = simulate({ id: 'b', name: 'עו"ש', realBalance: 500000, balanceAsOf: '2026-11-23', overdraftLimit: 0, lowThreshold: null }, events, '2026-11-23', 30);
  assert.equal(f.alerts.length, 0, JSON.stringify(f.alerts));
});

test('recurring events skip what already happened this month', () => {
  const e = recurringEvents([{ id: 'r', name: 'ביטוח', dayOfMonth: 25, amountTypical: 20000, amountMax: 22000, lastSeenDate: '2026-10-25' }], '2026-11-23', 30);
  assert.deepEqual(e.map((x) => [x.date, x.amount]), [['2026-11-25', -22000]]);
});

const ct = (p: Partial<CheckTxn>): CheckTxn => ({ id: 'x', accountId: 'a', accountKind: 'credit_card', txnDate: '2026-11-01', postedDate: null, amount: -1000, status: 'posted', pendingSince: null, kind: 'purchase', signature: 's', categoryId: null, categorySource: 'rule', categoryBehavior: 'expense', originalCurrency: null, fxSpreadPct: null, isSplit: false, rawChargedAmount: null, installment: null, linkedPurchaseAmount: null, ...p });

test('checks: old pending, raw mismatch, fx spread, duplicates', () => {
  const f = runTxnChecks([
    ct({ id: 'p', status: 'pending', pendingSince: '2026-10-01' }),
    ct({ id: 'raw', signature: 'r1', rawChargedAmount: -1500 }),
    ct({ id: 'fx', signature: 'f1', fxSpreadPct: 6.2 }),
    ct({ id: 'd1', signature: 'dup' }), ct({ id: 'd2', signature: 'dup' }),
  ], '2026-11-23', { pendingFindingDays: 30, fxSpreadPctWarn: 4 });
  const keys = f.map((x) => x.checkKey).sort();
  assert.deepEqual(keys, ['amount_vs_raw', 'duplicate', 'fx_spread', 'pending_old']);
});

test('balance continuity detects missing transactions', () => {
  const f = checkBalanceContinuity('a', [{ asOf: '2026-11-01', balance: 100000 }, { asOf: '2026-11-10', balance: 50000 }], [{ postedDate: '2026-11-05', txnDate: '2026-11-05', amount: -20000 }]);
  assert.equal(f.length, 1);
  assert.equal(f[0]!.data.gap, -30000);
});

test('a waiting movement, or one of today, is not a missing one', () => {
  const buy = { postedDate: null, txnDate: '2026-12-10', amount: -217260 };
  const snaps = (...b: number[]) => b.map((balance, i) => ({ asOf: `2026-12-${String(9 + i).padStart(2, '0')}T13:00:00.000Z`, balance }));
  const gaps = (balances: number[], t: Parameters<typeof checkBalanceContinuity>[2][number]) => checkBalanceContinuity('a', snaps(...balances), [t]).map((f) => f.data.gap);
  const waiting = { ...buy, status: 'pending' as const, pendingSince: '2026-12-10T12:59:00.000Z' };
  assert.deepEqual(gaps([500000, 282740], waiting), [], 'the bank already took it off the balance');
  assert.deepEqual(gaps([500000, 500000], waiting), [], 'or not yet');
  assert.deepEqual(gaps([500000, 500000, 282740], { ...buy, arrivedAt: '2026-12-10T12:59:00.000Z' }), [], 'final today, off the balance tomorrow');
  assert.deepEqual(gaps([500000, 282740, 282740], { ...waiting, status: 'posted', postedDate: '2026-12-11', arrivedAt: '2026-12-11T12:59:00.000Z' }), [], 'taken off while waiting, final a day later');
  assert.deepEqual(gaps([500000, 282740, 500000], { ...waiting, status: 'voided', cancelledAt: '2026-12-11T12:59:00.000Z' }), [], 'the request was cancelled and the money came back');
  assert.deepEqual(gaps([500000, 282740 - 9900], waiting), [-227160], 'something else is missing as well');
});

test('budget suggestion and plan checker', () => {
  const rows = [
    { categoryId: 'rent', name: 'שכירות', essentiality: 'essential' as const, isFixed: true, months: { '2026-08': 400000, '2026-09': 400000, '2026-10': 400000 } },
    { categoryId: 'out', name: 'יציאות', essentiality: 'flexible' as const, isFixed: false, months: { '2026-08': 150000, '2026-09': 140000, '2026-10': 160000 } },
  ];
  const months = ['2026-08', '2026-09', '2026-10'];
  const s = buildBudgetPlan(rows, months, 600000).items;
  assert.equal(s.find((x) => x.categoryId === 'rent')!.suggested, 400000);
  assert.ok(s.find((x) => x.categoryId === 'out')!.suggested < 150000);
  const w = checkBudgetPlan([{ categoryId: 'rent', amount: 300000 }, { categoryId: 'out', amount: 400000 }], rows, months, 600000);
  assert.ok(w.some((x) => x.categoryId === 'rent' && x.level === 'warning'));
  assert.ok(w.some((x) => x.categoryId === 'out' && /לחיסכון/.test(x.message)));
  assert.ok(w.some((x) => x.categoryId === null));
});

test('next card bill: a credit paid out today is not the bill on the 10th', () => {
  const day = usualChargeDay(null, ['2026-09-10', '2026-10-11', '2026-11-10']);
  assert.equal(day, 10);
  assert.equal(nextRegularBill([{ date: '2026-11-25', count: 1 }, { date: '2026-12-10', count: 7 }], day), '2026-12-10');
  assert.equal(nextRegularBill([{ date: '2026-12-12', count: 4 }], day), '2026-12-12', 'moved by a weekend');
  assert.equal(nextRegularBill([{ date: '2026-11-25', count: 1 }], day), null, 'nothing listed for the bill yet');
  assert.equal(nextRegularBill([{ date: '2026-11-25', count: 1 }, { date: '2026-12-10', count: 7 }], null), '2026-12-10', 'unknown day: the date with most rows');
});

test('budget plan: fits the income, protects essentials, and says so when it cannot', () => {
  const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];
  const row = (categoryId: string, essentiality: 'essential' | 'important' | 'flexible', values: number[], isFixed = false) =>
    ({ categoryId, name: categoryId, essentiality, isFixed, months: Object.fromEntries(months.map((m, i) => [m, values[i] ?? 0])) });
  // The reported case: a health fund with a refund month and one expensive month must not get a budget far above normal.
  const health = row('health', 'essential', [22000, 23000, -55887, 22600, 79731, 26000]);
  const st = categoryStats(health.months, months);
  assert.ok(st.min >= 0, 'no negative range');
  assert.equal(st.typical, 22800);
  const rows = [health, row('rent', 'essential', Array(6).fill(400000), true), row('food', 'essential', Array(6).fill(170000)),
    row('car', 'important', Array(6).fill(100000)), row('fun', 'flexible', Array(6).fill(300000)), row('gift', 'flexible', [0, 60000, 0, 0, 0, 0])];
  // 9,000 income: even the deepest cuts cannot save 10% – the plan still fits the income and says what it does save.
  const short = buildBudgetPlan(rows, months, 900000, 10);
  assert.ok(short.total <= 900000 && short.left > 0 && short.left < 90000, `${short.total}`);
  assert.ok(short.notes.some((n) => /לחיסכון/.test(n.message)));
  const plan = buildBudgetPlan(rows, months, 1000000, 10);
  assert.equal(plan.items.find((x) => x.categoryId === 'health')!.suggested, 23000);
  assert.ok(plan.total <= 900000, `fits income minus the savings target: ${plan.total}`);
  assert.equal(plan.items.find((x) => x.categoryId === 'rent')!.suggested, 400000);
  assert.ok(plan.items.find((x) => x.categoryId === 'fun')!.suggested >= 180000, 'never cut deeper than 40%');
  assert.equal(plan.items.find((x) => x.categoryId === 'gift')!.irregular, true);
  for (const x of plan.items) assert.ok(x.suggested <= Math.ceil(x.typical / 1000) * 1000, `${x.categoryId} above a normal month`);
  assert.deepEqual(checkBudgetPlan(plan.items.map((x) => ({ categoryId: x.categoryId, amount: x.suggested })), rows, months, 1000000).filter((w) => w.level === 'warning'), [], 'the suggested plan passes its own checker');
  const tight = buildBudgetPlan(rows, months, 500000, 10);
  assert.ok(tight.left < 0);
  assert.ok(tight.notes.some((n) => n.level === 'warning' && /גבוהה מההכנסה/.test(n.message)));
});

test('budget pins: a new daycare fee is kept as set, and everything else is fitted around it', () => {
  const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];
  const row = (categoryId: string, essentiality: 'essential' | 'important' | 'flexible', values: number[]) =>
    ({ categoryId, name: categoryId, essentiality, isFixed: false, months: Object.fromEntries(months.map((m, i) => [m, values[i] ?? 0])) });
  const rows = [row('daycare', 'flexible', [0, 0, 0, 0, 330000, 330000]), row('rent', 'essential', Array(6).fill(400000)), row('fun', 'flexible', Array(6).fill(300000)), row('car', 'important', Array(6).fill(100000)), row('newthing', 'flexible', [])];
  const without = buildBudgetPlan(rows, months, 1100000, 0);
  assert.ok(without.items.find((x) => x.categoryId === 'daycare')!.suggested < 150000, 'history alone averages the new fee down');
  const plan = buildBudgetPlan(rows, months, 1100000, 0, { daycare: 330000, newthing: 25000 });
  const get = (id: string) => plan.items.find((x) => x.categoryId === id)!;
  assert.equal(get('daycare').suggested, 330000, 'never cut, although the category is flexible');
  assert.equal(get('daycare').pinned, true);
  assert.equal(get('newthing').suggested, 25000, 'a pin without any history still gets a line');
  assert.equal(get('rent').suggested, 400000);
  assert.ok(get('fun').suggested < without.items.find((x) => x.categoryId === 'fun')!.suggested, 'the rest absorbs it');
  assert.ok(plan.total <= 1100000, `${plan.total}`);
  const checked = checkBudgetPlan([{ categoryId: 'daycare', amount: 330000 }], rows, months, 1100000, new Set(['daycare']));
  assert.deepEqual(checked, [], 'no "higher than usual" warning on an amount you fixed');
});

test('budget: whenever it is arithmetically possible, the new plan fits the income – with deep cuts marked', () => {
  const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];
  const row = (categoryId: string, essentiality: 'essential' | 'important' | 'flexible', v: number, extra: { isFixed?: boolean; isSavings?: boolean } = {}) =>
    ({ categoryId, name: categoryId, essentiality, isFixed: !!extra.isFixed, isSavings: !!extra.isSavings, months: Object.fromEntries(months.map((m) => [m, v])) });
  const rows = [row('rent', 'essential', 400000, { isFixed: true }), row('food', 'essential', 170000), row('car', 'important', 100000), row('fun', 'flexible', 300000), row('daycare', 'essential', 60000)];
  // The reported case: pinning the new daycare fee pushes the plan far above the income.
  const plan = buildBudgetPlan(rows, months, 1000000, 10, { daycare: 330000 });
  const get = (id: string) => plan.items.find((x) => x.categoryId === id)!;
  assert.ok(plan.total <= 1000000 && plan.left >= 0, `a new plan that fits, not a warning: ${plan.total}`);
  assert.equal(get('daycare').suggested, 330000);
  assert.equal(get('rent').suggested, 400000);
  assert.ok(get('food').suggested >= Math.ceil(170000 * 0.85), 'essential spending is cut by 15% at the most');
  assert.ok(get('fun').deep && get('car').deep && get('food').deep);
  assert.ok(!get('rent').deep && !get('daycare').deep);
  assert.ok(plan.notes.some((n) => n.level === 'warning' && /קיצוצים עמוקים/.test(n.message)));
  // Only as deep as needed: with more income nothing is deep.
  assert.ok(buildBudgetPlan(rows, months, 1300000, 0, { daycare: 330000 }).items.every((x) => !x.deep));
  // Impossible: pinned amounts and fixed bills alone are above the income. Then the others are not gutted for nothing.
  const impossible = buildBudgetPlan(rows, months, 700000, 10, { daycare: 330000 });
  assert.ok(impossible.left < 0);
  assert.equal(impossible.items.find((x) => x.categoryId === 'fun')!.suggested, 180000);
  assert.ok(impossible.notes.some((n) => /אי אפשר לבנות תוכנית/.test(n.message)));
  // Every plan either fits, or says it cannot – for any income. Never deep cuts that still do not fit.
  for (let income = 600000; income <= 1500000; income += 7000) {
    const p = buildBudgetPlan(rows, months, income, 10, { daycare: 330000 });
    if (p.left < 0) assert.ok(p.items.every((x) => !x.deep), `deep cuts that did not help at ${income}`);
    else assert.ok(p.total <= income, `${income}: ${p.total}`);
  }
  // Savings deposits are the last thing to give way.
  const saving = buildBudgetPlan([...rows.slice(0, 1), row('pension', 'essential', 200000, { isSavings: true, isFixed: true }), row('fun', 'flexible', 300000)], months, 650000, 0);
  assert.equal(saving.items.find((x) => x.categoryId === 'fun')!.suggested, 50000);
  assert.equal(saving.items.find((x) => x.categoryId === 'pension')!.suggested, 200000);
});
