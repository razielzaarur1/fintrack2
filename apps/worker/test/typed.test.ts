import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTyping, MISTYPED } from '../src/typed.ts';

const SUBMIT = 'button[type="submit"]';
/** `swallow(n)`: how many characters the page loses at the n-th typing. */
function fakeForm(swallow: (n: number) => number) {
  const values: Record<string, { value: string }> = { user: { value: '' }, pass: { value: '' } };
  let typed = 0;
  let sent = 0;
  const frame = {
    type: async (s: string, t: string) => { values[s]!.value += t.slice(swallow(++typed)); },
    $eval: async (s: string, fn: (...a: never[]) => unknown) => (s === SUBMIT ? void sent++ : (fn as (e: unknown) => unknown)(values[s])),
  };
  const page = { frames: () => [frame] };
  let same = 0;
  checkTyping(page, SUBMIT, () => { same++; }, 0);
  const login = async () => { const f = page.frames()[0]!; page.frames(); await f.type('user', 'dana'); await f.type('pass', 'aB3!'); await f.$eval(SUBMIT, () => {}); };
  return { login, values, count: () => ({ typed, sent, same }) };
}

test('typed as stored: sent once', async () => {
  const f = fakeForm(() => 0);
  await f.login();
  assert.deepEqual(f.count(), { typed: 2, sent: 1, same: 1 });
});

test('the page swallowed characters: typed again, and then sent', async () => {
  const f = fakeForm((n) => (n === 1 ? 2 : 0));
  await f.login();
  assert.deepEqual(f.count(), { typed: 3, sent: 1, same: 1 });
  assert.equal(f.values.user!.value, 'dana');
});

test('a field that never takes the whole value: nothing is sent, and the error says nothing about the value', async () => {
  const f = fakeForm(() => 1);
  await assert.rejects(f.login(), (e: Error) => e.message === MISTYPED);
  assert.equal(f.count().sent, 0);
});
