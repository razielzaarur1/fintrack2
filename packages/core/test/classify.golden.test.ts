import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTxn, cmpForm, type AnalyzeInput, type HistoryItem } from '../src/index.ts';
import { lex, makeCtx } from './fixtures.ts';

type Case = Partial<AnalyzeInput> & { name: string; expect: string; review?: boolean; kind?: string };

const card = { accountId: 'card1', accountKind: 'credit_card' as const };
const bank = { accountId: 'bank1', accountKind: 'checking' as const };

const CASES: Case[] = [
  // Bugs proven on the real data in the old system (IMPROVEMENT_PLAN §3.0)
  { name: 'landlord via card sector "שכר דירה"', ...card, merchant: 'בעל הבית', sector: 'שכר דירה', amount: -400000, expect: 'דמי שכירות' },
  { name: 'tuition via sector', ...card, merchant: 'אוניברסיטת תל אביב', sector: 'שכר לימוד', amount: -300000, expect: 'השכלה גבוהה' },
  { name: 'hotels.com is lodging, not telecom', ...card, merchant: 'HOTELS.COM 7234', amount: -120000, expect: 'לינה' },
  { name: 'Tenerife hotel is lodging, not fuel', ...card, merchant: 'TENERIFE HOTEL', amount: -80000, expect: 'לינה' },
  { name: 'FACEBK ADS stays uncategorized', ...card, merchant: 'FACEBK *ADS 99', amount: -5000, expect: 'ללא סיווג', review: true },
  { name: 'Harel insurance with sector', ...card, merchant: 'הראל ביטוח', sector: 'ביטוח', amount: -25000, expect: 'ביטוחי בריאות וחיים' },
  { name: 'card refund with no link is not "fees"', ...card, merchant: 'ביטול עסקה זארה', amount: 15000, expect: 'בגדים והנעלה' },
  { name: 'bit transfer is not fees', ...bank, description: 'bit העברה לדני', amount: -10000, expect: 'ללא סיווג', review: true },
  { name: 'person name "מיקה כהן" is not fuel', ...bank, description: 'מיקה כהן', amount: -20000, expect: 'ללא סיווג', review: true },
  { name: 'פזגז is gas, not fuel', ...card, merchant: 'פזגז בע"מ', amount: -18000, expect: 'גז והסקה' },
  { name: 'מי אביבים is water', ...bank, description: 'מי אביבים 2010 בע"מ', amount: -15000, expect: 'מים' },
  { name: 'payment ref is uncategorized', ...card, merchant: 'payment ref 012345', amount: -9000, expect: 'ללא סיווג', review: true },
  { name: '10BIS is delivery', ...card, merchant: '10BIS', amount: -4500, expect: 'מזון מהיר ומשלוחים' },
  { name: 'Wolt is delivery', ...card, merchant: 'WOLT', amount: -9000, expect: 'מזון מהיר ומשלוחים' },
  // Structural kinds
  { name: 'card settlement in checking', ...bank, description: 'חיוב כרטיס ויזה כאל', amount: -350000, expect: 'חיוב כרטיס אשראי', kind: 'card_settlement' },
  { name: 'MAX STOCK on a card is a purchase', ...card, merchant: 'MAX STOCK ראשון', amount: -12000, expect: 'ללא סיווג', kind: 'purchase', review: true },
  { name: 'cash withdrawal', ...bank, description: 'משיכת מזומן כספומט', amount: -50000, expect: 'משיכת מזומן', kind: 'cash_withdrawal' },
  { name: 'credit line increase is not income', ...bank, description: 'הגדלת מסגרת אשראי', amount: 1000000, expect: 'הגדלת מסגרת', kind: 'credit_line' },
  { name: 'pension deposit = savings (fixed expense)', ...bank, description: 'הראל פנסיה וגמל', amount: -190000, expect: 'פנסיה וגמל', kind: 'savings_deposit' },
  { name: 'the bank\'s short form for buying securities', ...bank, description: '**** נע-קניה', amount: -214600, expect: 'חיסכון והשקעות', kind: 'savings_deposit', review: false },
  { name: 'a request to buy securities', ...bank, description: 'בקשה לקנית ני"ע', amount: -217260, expect: 'חיסכון והשקעות', kind: 'savings_deposit', review: false },
  { name: 'stored earlier as a purchase: still securities', ...bank, description: 'נע-קניה', kindOverride: 'purchase', amount: -214600, expect: 'חיסכון והשקעות' },
  { name: 'a commission on securities is not an investment', ...bank, description: 'עמלה נע-קניה', amount: -2500, expect: 'ללא סיווג', kind: 'fee' },
  { name: 'the same words on a card are a shop', ...card, merchant: 'נע קניה', amount: -9000, expect: 'ללא סיווג', kind: 'purchase' },
  // Income
  { name: 'salary by explicit word', ...bank, description: 'משכורת אקמה בע"מ', amount: 1200000, expect: 'משכורת' },
  { name: 'unknown credit is never salary', ...bank, description: 'העברה מפלוני אלמוני', amount: 50000, expect: 'הכנסה לא מסווגת', review: true },
  { name: 'credit with sector "משכורת" but no salary pattern', ...bank, description: 'חברה כלשהי', sector: 'משכורת', amount: 400000, expect: 'הכנסה לא מסווגת', review: true },
];

for (const c of CASES) {
  test(`golden: ${c.name}`, () => {
    const a = analyzeTxn({ txnDate: '2026-11-10', amount: 0, accountId: 'x', accountKind: 'checking', ...c } as AnalyzeInput, lex, makeCtx());
    assert.equal(a.result.categoryId, c.expect, JSON.stringify({ kind: a.kind, decided: a.result.trace.decidedBy, ev: a.result.trace.evidence, rej: a.result.trace.rejected, combined: a.result.trace.combined }, null, 1));
    if (c.kind) assert.equal(a.kind.kind, c.kind);
    if (c.review !== undefined) assert.equal(a.result.needsReview, c.review, 'needsReview');
    assert.ok(a.result.trace.decidedBy.length > 0, 'every decision explained');
  });
}

const H = (categoryId: string, date: string, amount: number, source: HistoryItem['source'] = 'manual'): HistoryItem => ({ categoryId, date, amount, source, reviewed: false });

test('history of manual classifications wins over the directory', () => {
  const ctx = makeCtx({ history: { [cmpForm('סופר פארם')]: [H('טיפולי יופי וקוסמטיקה', '2026-10-01', -30000), H('טיפולי יופי וקוסמטיקה', '2026-09-01', -25000), H('טיפולי יופי וקוסמטיקה', '2026-08-01', -28000)] } });
  const a = analyzeTxn({ ...card, merchant: 'סופר פארם', amount: -27000, txnDate: '2026-11-10' }, lex, ctx);
  assert.equal(a.result.categoryId, 'טיפולי יופי וקוסמטיקה');
  assert.equal(a.result.stage, 'evidence');
});

test('amount bands split an ambiguous merchant', () => {
  const hist = [H('בתי מרקחת', '2026-10-01', -3000), H('בתי מרקחת', '2026-09-01', -4500), H('טיפולי יופי וקוסמטיקה', '2026-10-05', -40000), H('טיפולי יופי וקוסמטיקה', '2026-09-05', -35000)];
  const ctx = makeCtx({ history: { [cmpForm('סופר פארם')]: hist } });
  const small = analyzeTxn({ ...card, merchant: 'סופר פארם', amount: -3500, txnDate: '2026-11-10' }, lex, ctx);
  const big = analyzeTxn({ ...card, merchant: 'סופר פארם', amount: -38000, txnDate: '2026-11-10' }, lex, ctx);
  assert.equal(small.result.categoryId, 'בתי מרקחת');
  assert.equal(big.result.categoryId, 'טיפולי יופי וקוסמטיקה');
});

test('salary detected from 2 months of the same payer', () => {
  const ctx = makeCtx({ history: { 'משהבט': [{ categoryId: null, date: '2026-10-06', amount: 900000, source: 'default', reviewed: false }] } });
  const a = analyzeTxn({ ...bank, description: 'משהב"ט', amount: 910000, txnDate: '2026-11-06' }, lex, ctx);
  assert.equal(a.result.categoryId, 'משכורת', JSON.stringify(a.result.trace));
});

test('manual is never overridden', () => {
  const a = analyzeTxn({ ...card, merchant: 'WOLT', amount: -5000, txnDate: '2026-11-10', current: { categoryId: 'מסעדות ופאבים', source: 'manual' } }, lex, makeCtx());
  assert.equal(a.result.categoryId, 'מסעדות ופאבים');
  assert.equal(a.result.stage, 'manual');
});

test('refund inherits the purchase category through the link', () => {
  const a = analyzeTxn({ ...card, merchant: 'זיכוי כלשהו', amount: 5000, txnDate: '2026-11-10', inherited: { categoryId: 'אלקטרוניקה', via: 'refund_of', fromTxnId: 't1' } }, lex, makeCtx());
  assert.equal(a.result.categoryId, 'אלקטרוניקה');
  assert.equal(a.result.stage, 'link');
});

const rule = (id: string, value: string, categoryId: string, op: 'exact' | 'contains' = 'exact', extra = {}) => ({ id, conditions: { signature: { op, value }, ...extra }, categoryId, priority: 0, updatedAt: '2026-01-01', isActive: true });

test('exact rule beats directory', () => {
  const a = analyzeTxn({ ...card, merchant: 'WOLT', amount: -5000, txnDate: '2026-11-10' }, lex, makeCtx({ rules: [rule('r1', 'wolt', 'מסעדות ופאבים')] }));
  assert.equal(a.result.categoryId, 'מסעדות ופאבים');
  assert.equal(a.result.stage, 'rule');
});

test('expense rule does not apply to income in checking', () => {
  const a = analyzeTxn({ ...bank, description: 'העברה מדני לוי', amount: 30000, txnDate: '2026-11-10' }, lex, makeCtx({ rules: [rule('r1', 'דני לוי', 'מסעדות ופאבים', 'contains')] }));
  assert.equal(a.result.categoryId, 'הכנסה לא מסווגת');
  assert.ok(a.result.trace.rejected.some((r) => r.source === 'rule:r1'));
});

test('conflicting rules do not decide and are reported', () => {
  const a = analyzeTxn({ ...card, merchant: 'חנות כלשהי', amount: -5000, txnDate: '2026-11-10' }, lex, makeCtx({ rules: [rule('r1', 'חנות כלשהי', 'מסעדות ופאבים'), rule('r2', 'חנות כלשהי', 'בתי קפה')] }));
  assert.notEqual(a.result.stage, 'rule');
  assert.ok(a.result.trace.notes.some((n) => n.includes('מתנגשים')));
});

const drugstore = { ...card, merchant: 'בי דראגסטורס', sector: 'מזון וצריכה', amount: -9600, txnDate: '2026-11-01' };
const opinion = (...c: [string, number][]) => ({ candidates: c.map(([categoryId, p]) => ({ categoryId, p })), reason: null });

test('a broad card sector never overrules a more precise source inside it (drugstore under "food")', () => {
  const r = analyzeTxn({ ...drugstore, aiOpinion: opinion(['בתי מרקחת', 0.7], ['סופר ומכולת', 0.2], ['טיפולי יופי וקוסמטיקה', 0.1]) }, lex, makeCtx()).result;
  assert.equal(r.categoryId, 'בתי מרקחת', JSON.stringify(r.trace.combined));
});

test('a broad card sector alone still only suggests its default', () => {
  const r = analyzeTxn({ ...drugstore, merchant: 'עסק לא מוכר' }, lex, makeCtx()).result;
  assert.equal(r.categoryId, 'סופר ומכולת');
  assert.equal(r.needsReview, true);
});

test('a broad card sector gives no extra points to a category outside it', () => {
  const r = analyzeTxn({ ...drugstore, merchant: 'עסק לא מוכר', aiOpinion: opinion(['אלקטרוניקה', 0.9]) }, lex, makeCtx()).result;
  assert.equal(r.categoryId, 'אלקטרוניקה');
  assert.equal(r.needsReview, true, 'Gemini alone never decides by itself');
});
