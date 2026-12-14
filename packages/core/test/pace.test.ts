import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monthPace } from '../src/index.ts';

const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
const m = (days: number, e: Record<number, number>) => ({ days, byDay: new Map(Object.entries(e).map(([d, v]) => [Number(d), v])) });

test('the projection waits for charges that always come later, and does not multiply a big purchase', () => {
  // Usually: 100 a day for two days, and rent of 4000 on the 28th.
  const past = [m(30, { 1: 100, 2: 100, 28: 4000 }), m(31, { 1: 100, 2: 100, 28: 4000, 31: 60 })];
  const p = monthPace(m(30, { 1: 100, 3: 900 }), past, 5, mean);
  assert.equal(p.spent, 1000);
  assert.equal(p.usualByNow, 200);
  assert.equal(p.end, 1000 + 4030);
  assert.equal(p.actual[4], 1000);
  assert.equal(p.actual[5], null);
  assert.equal(p.projected[3], null);
  assert.equal(p.projected[4], 1000, 'the projection starts where the actual line ends');
  assert.equal(p.usual.at(-1), 4230, 'the extra day of a longer month is not lost');
});

test('what is already booked for later this month is the least that will come', () => {
  const p = monthPace(m(30, { 2: 50, 20: 800 }), [m(30, { 2: 50, 20: 100 })], 10, mean);
  assert.equal(p.spent, 50);
  assert.equal(p.end, 850);
});

test('a finished month, and a first month without history', () => {
  const done = monthPace(m(30, { 1: 10, 30: 5 }), [m(30, { 1: 20 })], 30, mean);
  assert.equal(done.end, 15);
  assert.ok(done.projected.every((x) => x === null));
  const first = monthPace(m(30, { 1: 10 }), [], 4, mean);
  assert.equal(first.end, null);
  assert.equal(first.usualByNow, null);
});
