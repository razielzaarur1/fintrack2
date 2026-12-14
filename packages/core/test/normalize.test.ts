import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeLexicon, normalizeMerchant } from '../src/normalize.ts';
import { containsPhrase, cmpForm, trigramSimilarity } from '../src/text.ts';
import { seedData } from '@fintrack/db';

const lex = makeLexicon(
  Object.entries(seedData.SEED_TERMS).flatMap(([list, terms]) => terms.map((term) => ({ list, term }))),
  seedData.SEED_ALIASES.map(([alias, canonical]) => ({ alias, canonical })),
);

test('word matching respects boundaries and hebrew prefixes', () => {
  assert.ok(containsPhrase(cmpForm('קניה בשופרסל דיל'), 'שופרסל'));
  assert.ok(!containsPhrase(cmpForm('medical center'), 'cal'));
  assert.ok(!containsPhrase(cmpForm('max stock'), 'מקס'));
  assert.ok(!containsPhrase(cmpForm('מקסים'), 'מקס'));
  assert.ok(containsPhrase(cmpForm('MAX IT FINANCE'), 'max'));
});

test('noise stripped, signature stable across branches', () => {
  const a = normalizeMerchant({ merchant: 'שופרסל דיל סניף 123 תל אביב' }, lex);
  const b = normalizeMerchant({ merchant: 'שופרסל דיל 4567' }, lex);
  assert.equal(a.signature, b.signature);
  assert.equal(a.brand, 'שופרסל');
});

test('intermediary unwrapped', () => {
  const n = normalizeMerchant({ merchant: 'PAYPAL *SPOTIFY P1A2B3' }, lex);
  assert.equal(n.intermediary, 'paypal');
  assert.ok(n.signature?.startsWith('spotify'));
});

test('generic names fall back to memo, else no signature', () => {
  const n = normalizeMerchant({ merchant: 'העברה', memo: 'משכורת חברת אקמה' }, lex);
  assert.equal(n.source, 'memo');
  assert.ok(n.signature?.includes('אקמה'));
  const g = normalizeMerchant({ merchant: 'הוראת קבע', description: 'תשלום 12345' }, lex);
  assert.equal(g.signature, null);
  assert.equal(g.isGeneric, true);
});

test('check number removed from signature', () => {
  const a = normalizeMerchant({ description: '81234 משיכת שיק' }, lex);
  const b = normalizeMerchant({ description: '81299 משיכת שיק' }, lex);
  assert.equal(a.signature, b.signature);
});

test('trigram similarity', () => {
  assert.ok(trigramSimilarity('שופרסל דיל', 'שופרסל דיל אונליין') > 0.5);
  assert.ok(trigramSimilarity('שופרסל', 'רמי לוי') < 0.2);
});
