import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pieSlices, pieTotals } from '../src/lib/pie.ts';

const rows = [['family', 3300], ['finance', 2071], ['shopping', 374.34], ['leisure', -360], ['misc', 290], ['car', 265.6], ['health', 220.24], ['food', 100], ['other1', 40], ['other2', 16.65], [null, 0.5]]
  .map(([key, value]) => ({ key: key as string | null, name: String(key ?? 'ללא קטגוריה'), value: value as number }));

test('pie total is net of credits and "other" carries exactly the groups folded into it', () => {
  const slices = pieSlices(rows, () => 'red', 'gray');
  const { net, gross } = pieTotals(slices.map((s) => s.value));
  assert.equal(net, Math.round(rows.reduce((a, r) => a + r.value, 0) * 100) / 100, 'a credit reduces the total');
  assert.equal(gross, Math.round((net + 360) * 100) / 100);
  const other = slices.find((s) => s.label.startsWith('אחר'))!;
  assert.deepEqual(other.keys, ['other1', 'other2', null], 'including the group without a category');
  assert.equal(Math.round(other.value * 100) / 100, 57.15);
  assert.equal(slices.at(-1)!.value, -360);
  // Every group is behind exactly one row.
  assert.equal(slices.flatMap((s) => s.keys).length, rows.length);
});

test('a metric that is negative throughout is shown by size', () => {
  assert.deepEqual(pieSlices([{ key: 'a', name: 'a', value: -5 }, { key: 'b', name: 'b', value: -9 }], () => 'x', 'y').map((s) => s.value), [9, 5]);
});
