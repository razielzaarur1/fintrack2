import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visitsOf, type Activity } from '../src/lib/visits.ts';
import { filterText } from '../src/lib/seen.ts';

const a = (id: string, memberId: string, at: string, device: string | null = 'phone'): Activity => ({ id, memberId, member: memberId, kind: 'seen_page', label: '', group: 'views', lines: [], txnId: null, device, at: `2026-12-10T${at}:00.000Z` });

test('half an hour without activity ends a visit, and two users at once are two visits', () => {
  const v = visitsOf([a('6', 'x', '12:00'), a('5', 'y', '11:50'), a('4', 'x', '11:40', 'pc'), a('3', 'x', '11:10'), a('2', 'x', '10:30'), a('1', 'y', '10:00')]);
  assert.deepEqual(v.map((x) => [x.memberId, x.items.map((i) => i.id).join('')]), [['x', '643'], ['y', '5'], ['x', '2'], ['y', '1']]);
  assert.deepEqual([v[0]!.from.slice(11, 16), v[0]!.to.slice(11, 16), v[0]!.devices], ['11:10', '12:00', ['phone', 'pc']]);
});

test('the filters in words', () => {
  const names = { account: (id: string) => (id === 'a1' ? 'בנק' : undefined), category: () => 'סופר' };
  assert.equal(filterText(new URLSearchParams('q=פז&from=2026-11-01&accounts=a1&categories=c&flagged=true&direction=debit&sort=amount_desc'), names), 'חיפוש: פז · מתאריך 01/11/2026 · חשבון: בנק · קטגוריה: סופר · מסומנות · רק חיובים · סכום גבוה קודם');
  assert.equal(filterText(new URLSearchParams('flagged=false'), names), '');
});
