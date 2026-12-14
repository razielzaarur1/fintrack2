import { test } from 'node:test';
import assert from 'node:assert/strict';
import { passByHand } from '../src/driver.ts';

type Attempt = Parameters<typeof passByHand>[0];
type View = Awaited<ReturnType<Parameters<typeof passByHand>[1]['view']>>;
const blocked: Attempt = { ok: false, errorClass: 'bot_blocked', message: 'x', screen: 'Radware Captcha Page', entry: 'https://bank/login' };
const good: Attempt = { ok: true, accounts: [] };

async function play(scrapes: Attempt[], views: View[], first = blocked) {
  const log: string[] = [];
  const res = await passByHand(first, {
    stuck: () => true,
    view: async (_entry, kind) => { log.push(`view:${kind}`); return views.shift()!; },
    once: async () => { log.push('scrape'); return scrapes.shift()!; },
  });
  return { res, log };
}

test('no CAPTCHA in the live view and the scrape is blocked again: the owner is asked in a second view', async () => {
  const { res, log } = await play([blocked, good], [{ outcome: 'moved', shown: false }, { outcome: 'moved', shown: true }]);
  assert.deepEqual(log, ['view:captcha', 'scrape', 'view:captcha', 'scrape']);
  assert.equal(res.ok, true);
});

test('two views at most, and no further scrape when the second one had nothing to show', async () => {
  const nothing = await play([blocked], [{ outcome: 'moved', shown: false }, { outcome: 'moved', shown: false }]);
  assert.deepEqual(nothing.log, ['view:captcha', 'scrape', 'view:captcha']);
  assert.match((nothing.res as { screen: string }).screen, /Radware[\s\S]*ידני: moved, לא הוצג\nמסך אימות ידני: moved, לא הוצג$/);
  const passedTwice = await play([blocked, blocked], [{ outcome: 'moved', shown: true }, { outcome: 'done', shown: true }]);
  assert.deepEqual(passedTwice.log, ['view:captcha', 'scrape', 'view:captcha', 'scrape']);
  assert.equal((passedTwice.res as { errorClass: string }).errorClass, 'bot_blocked');
});

test('a view the owner did not finish, or that could not open, ends the run', async () => {
  for (const outcome of ['expired', 'cancelled', 'unsafe', 'error'] as const) {
    const { log } = await play([], [{ outcome, shown: outcome !== 'error' }]);
    assert.deepEqual(log, ['view:captcha']);
  }
});

test('a failure after the view that is not a block does not open another view', async () => {
  const { log, res } = await play([{ ok: false, errorClass: 'timeout', message: 'x', entry: 'https://bank/login' }], [{ outcome: 'moved', shown: true }]);
  assert.deepEqual(log, ['view:captcha', 'scrape']);
  assert.equal((res as { screen: string }).screen, 'מסך אימות ידני: moved');
});
