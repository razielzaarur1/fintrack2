import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, businessDaysBetween, financialMonthKey, financialMonthRange, nextBusinessDay, shiftMonthKey, todayIn } from '../src/dates.ts';
import { splitEven, median } from '../src/money.ts';

test('financial month 10..9', () => {
  assert.equal(financialMonthKey('2026-11-10', 10), '2026-11');
  assert.equal(financialMonthKey('2026-11-09', 10), '2026-10');
  assert.deepEqual(financialMonthRange('2026-11', 10), { start: '2026-11-10', end: '2026-12-09' });
});

test('start day 31 clamps in short months', () => {
  assert.deepEqual(financialMonthRange('2026-02', 31), { start: '2026-02-28', end: '2026-03-30' });
  assert.equal(financialMonthKey('2026-02-28', 31), '2026-02');
  assert.equal(financialMonthKey('2026-03-30', 31), '2026-02');
  assert.equal(financialMonthKey('2026-03-31', 31), '2026-03');
  assert.equal(shiftMonthKey('2026-01', -1), '2025-12');
});

test('business days skip Friday/Saturday', () => {
  assert.equal(nextBusinessDay('2026-11-20'), '2026-11-22'); // Fri → Sun
  assert.equal(businessDaysBetween('2026-11-19', '2026-11-23'), 2); // Thu→Mon: Sun, Mon
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('today in Jerusalem near midnight UTC', () => {
  assert.equal(todayIn('Asia/Jerusalem', new Date('2026-11-22T23:30:00Z')), '2026-11-23');
});

test('money helpers', () => {
  assert.deepEqual(splitEven(-1000, 3), [-334, -333, -333]);
  assert.equal(splitEven(1001, 4).reduce((a, b) => a + b, 0), 1001);
  assert.equal(median([3, 1, 2]), 2);
});
