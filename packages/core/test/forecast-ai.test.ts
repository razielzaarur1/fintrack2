import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTxn, projectCardCycle, spreadEvents, type HistoryItem } from '../src/index.ts';
import { lex, makeCtx } from './fixtures.ts';

test('card bill projection scales by the usual pace and blends with the average', () => {
  // Past cycles: ₪5,000 each, half of it bought by 10 days before the charge.
  const past = ['2026-08-10', '2026-09-10', '2026-10-10'].map((d) => ({
    chargeDate: d,
    txns: [{ txnDate: new Date(new Date(`${d}T12:00:00Z`).getTime() - 20 * 864e5).toISOString().slice(0, 10), amount: 250000, installment: false },
      { txnDate: new Date(new Date(`${d}T12:00:00Z`).getTime() - 3 * 864e5).toISOString().slice(0, 10), amount: 250000, installment: false }],
  }));
  // This cycle: ₪3,000 already by 10 days before → pace says ₪6,000; average says ₪5,000; plus a ₪400 installment.
  const p = projectCardCycle({ accountId: 'c', name: 'כרטיס', chargeDate: '2026-11-10', today: '2026-10-31', current: [{ txnDate: '2026-10-20', amount: 300000, installment: false }, { txnDate: '2026-05-01', amount: 40000, installment: true }], past });
  assert.equal(p.average, 500000);
  assert.equal(Math.round(p.typicalShareByNow * 100), 50);
  assert.equal(p.paceProjection, 600000);
  assert.ok(p.projected > 500000 + 40000 && p.projected < 600000 + 40000, `blended ${p.projected}`);
  assert.equal(p.known, 340000);
  assert.equal(p.remaining, p.projected - 340000);
  // On the charge day the bill is final.
  const final = projectCardCycle({ accountId: 'c', name: 'כרטיס', chargeDate: '2026-11-10', today: '2026-11-10', current: [{ txnDate: '2026-10-20', amount: 300000, installment: false }], past });
  assert.equal(final.remaining, 0);
});

test('spreadEvents splits a total evenly and never loses money', () => {
  const ev = spreadEvents(-70000, '2026-11-01', '2026-11-30', 'x', 'avg_expense');
  assert.ok(ev.length >= 4);
  assert.ok(Math.abs(ev.reduce((a, e) => a + e.amount, 0) + 70000) < ev.length);
});

test('Gemini distribution is one weighted voice: alone it only suggests (review), with the card sector it decides', () => {
  const ctx = makeCtx();
  const cat = [...ctx.categories.values()].find((c) => c.parentId && c.behavior === 'expense')!;
  const base = { accountId: 'card1', accountKind: 'credit_card' as const, amount: -5000, txnDate: '2026-11-01', merchant: 'שיפודי הכרם', description: null, memo: null, sector: null };
  const alone = analyzeTxn({ ...base, aiOpinion: { candidates: [{ categoryId: cat.id, p: 0.95 }], reason: 'מסעדה' } }, lex, ctx).result;
  assert.equal(alone.categoryId, cat.id);
  assert.equal(alone.source, 'ai');
  assert.equal(alone.needsReview, true);
  const ev = alone.trace.evidence.find((e) => e.source === 'ai')!;
  assert.ok(ev.score <= 0.7, 'AI alone stays below the auto threshold');
  // Low, flat distribution → not enough.
  const flat = analyzeTxn({ ...base, aiOpinion: { candidates: [{ categoryId: cat.id, p: 0.3 }], reason: null } }, lex, ctx).result;
  assert.notEqual(flat.source, 'ai');
});

const cardTxn = { accountId: 'card1', accountKind: 'credit_card' as const, txnDate: '2026-11-01', description: null, memo: null };
const auto = (categoryId: string, n: number, amount = -5000): HistoryItem[] => Array.from({ length: n }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, '0')}`, amount, categoryId, source: 'algorithm' as HistoryItem['source'], reviewed: false }));
const sum = (r: { trace: { combined: { score: number }[]; undecided?: number } }) => r.trace.combined.reduce((a, c) => a + c.score, 0) + (r.trace.undecided ?? 0);

test('automatic history never confirms itself; a two-topic card sector is split; the 100 points add up', () => {
  const base = makeCtx();
  const merchant = 'הראל סיעודי כללית';
  const sig = analyzeTxn({ ...cardTxn, amount: -5000, merchant, sector: null }, lex, base).norm.signature!;
  // The real case: 18 automatic "pharmacy" classifications, card sector "medicine and pharmacies", Gemini says insurance 90%.
  const ctx = makeCtx({ history: { [sig]: auto('בתי מרקחת', 18) } });
  const r = analyzeTxn({ ...cardTxn, amount: -5000, merchant, sector: 'רפואה ובתי מרקחת', aiOpinion: { candidates: [{ categoryId: 'ביטוחי בריאות וחיים', p: 0.9 }], reason: 'ביטוח סיעודי' } }, lex, ctx).result;
  assert.ok(!r.trace.evidence.some((e) => e.source === 'history'), 'automatic classifications are not evidence');
  assert.equal(r.categoryId, 'ביטוחי בריאות וחיים');
  assert.equal(r.needsReview, true);
  assert.ok(Math.abs(sum(r) - 1) < 0.01, `points add up: ${sum(r)}`);
  for (const c of r.trace.combined) {
    const parts = r.trace.evidence.filter((e) => e.categoryId === c.categoryId).reduce((a, e) => a + e.score, 0);
    assert.ok(Math.abs(parts - c.score) < 0.001, 'a category score is exactly the sum of what its sources gave');
  }
  // Your own approvals still count, strongly.
  const mine = makeCtx({ history: { [sig]: auto('בתי מרקחת', 3).map((h) => ({ ...h, source: 'manual' as HistoryItem['source'] })) } });
  assert.equal(analyzeTxn({ ...cardTxn, amount: -5000, merchant, sector: 'רפואה ובתי מרקחת' }, lex, mine).result.categoryId, 'בתי מרקחת');
});

test('a card credit is a refund: never income, it follows the purchases at the same business', () => {
  const input = { ...cardTxn, amount: 7000, merchant: 'ADOBE ADOBE.COM IE', sector: 'פנאי, בידור וספורט', aiOpinion: { candidates: [{ categoryId: 'החזרים והטבות', p: 0.85 }], reason: 'זיכוי' } };
  const alone = analyzeTxn(input, lex, makeCtx()).result;
  assert.notEqual(alone.categoryId, 'החזרים והטבות');
  assert.ok(alone.trace.rejected.some((x) => x.categoryId === 'החזרים והטבות' && /85%/.test(x.reason)), 'the rejected AI answer stays visible');
  const withPurchases = analyzeTxn({ ...input, purchases: auto('מנויים דיגיטליים', 4, -7000) }, lex, makeCtx()).result;
  assert.equal(withPurchases.categoryId, 'מנויים דיגיטליים');
  assert.ok(withPurchases.trace.evidence.some((e) => e.source === 'refund_purchases'));
  // Automatic purchases + the card sector they came from are one piece of information: never approved without you.
  const echo = analyzeTxn({ ...input, aiOpinion: null, purchases: auto('הופעות וקולנוע', 3, -7000) }, lex, makeCtx()).result;
  assert.equal(echo.categoryId, 'הופעות וקולנוע');
  assert.equal(echo.needsReview, true);
  assert.ok(!echo.trace.evidence.some((e) => e.source === 'sector'));
});

test('the gap written in the note is the difference between the two numbers on screen', () => {
  const ctx = makeCtx();
  const [fuel, power, market, food] = [...ctx.categories.values()].filter((c) => c.parentId && c.behavior === 'expense');
  ctx.sectors = [{ sector: 'דלק', categoryId: fuel!.id, direction: 'any' }, { sector: 'חשמל', categoryId: power!.id, direction: 'any' }];
  const r = analyzeTxn({
    accountId: 'card1', accountKind: 'credit_card', amount: -1600, txnDate: '2026-11-26', merchant: 'תחנה לדוגמה', description: null, memo: null, sector: 'דלק, חשמל וגז',
    aiOpinion: { candidates: [{ categoryId: market!.id, p: 0.6 }, { categoryId: fuel!.id, p: 0.3 }, { categoryId: food!.id, p: 0.1 }], reason: null },
  }, lex, ctx).result;
  assert.deepEqual(r.trace.combined.slice(0, 2).map((c) => Math.round(c.score * 100)), [38, 37]);
  assert.equal(r.categoryId, fuel!.id, 'the decision itself is unchanged');
  assert.ok(r.trace.notes.some((n) => n.startsWith('פער של 1 נקודות בלבד')), r.trace.notes.join(' | '));
});
