import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultSettings, mergeSettings } from '../src/index.ts';

test('defaults are complete', () => {
  const s = defaultSettings();
  assert.equal(s.general.monthStartDay, 1);
  assert.equal(s.scrape.intervalHours.bank, 6);
  assert.equal(s.scrape.intervalHours.credit_card, 4);
  assert.deepEqual(s.scrape.allowedHours, { from: '08:00', to: '00:00' });
  assert.equal(s.stats.separateFeesTo, 'purchase_category');
  assert.equal(s.mcp.readOnly, true);
});

test('patch merges deeply, null resets, invalid rejected', () => {
  const s = mergeSettings(defaultSettings(), { general: { monthStartDay: 10 }, scrape: { intervalHours: { bank: 4 } } });
  assert.equal(s.general.monthStartDay, 10);
  assert.equal(s.scrape.intervalHours.bank, 4);
  assert.equal(s.scrape.intervalHours.credit_card, 4);
  const r = mergeSettings(s, { general: { monthStartDay: null as unknown as number } });
  assert.equal(r.general.monthStartDay, 1);
  assert.throws(() => mergeSettings(s, { general: { monthStartDay: 40 } }));
});
