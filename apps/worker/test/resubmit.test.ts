import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clickAgainIfNothingSent, trackSent } from '../src/resubmit.ts';

function setup(form = { button: true, disabled: false, password: true, username: true }) {
  let handler: (r: unknown) => void = () => {};
  let clicks = 0;
  const sent = trackSent();
  sent.watch({ on: (_e: string, h: (r: unknown) => void) => { handler = h; }, frames: () => [{ evaluate: async () => form, $: async () => ({ click: async () => { clicks++; } }) }] });
  const request = (method: string, url: string, nav = false) => handler({ method: () => method, url: () => url, isNavigationRequest: () => nav });
  return { sent, request, clicks: () => clicks };
}

test('the button is pressed again only when nothing reached the bank', async () => {
  const a = setup();
  a.request('POST', 'https://www.google-analytics.com/collect');
  a.request('GET', 'https://online.bankotsar.co.il/logo.png');
  assert.match(await clickAgainIfNothingSent(a.sent, 10), /לחיצה חוזרת: כן .*אחריה נשלח: כלום/);
  assert.equal(a.clicks(), 1);
});

test('a login that was sent is never sent twice, and the report says what was sent, without the query', async () => {
  for (const [method, nav] of [['POST', false], ['GET', true]] as const) {
    const a = setup();
    a.request(method, 'https://online.bankotsar.co.il/MatafLoginService/Servlet?user=secret', nav);
    const line = await clickAgainIfNothingSent(a.sent, 10);
    assert.match(line, /MatafLoginService\/Servlet/);
    assert.ok(!line.includes('secret'));
    assert.equal(a.clicks(), 0);
  }
});

test('an empty form is not submitted', async () => {
  const a = setup({ button: true, disabled: false, password: false, username: false });
  assert.match(await clickAgainIfNothingSent(a.sent, 10), /סיסמה מלאה: לא/);
  assert.equal(a.clicks(), 0);
});

test('the security sensor reporting does not count as a login that was sent', async () => {
  const a = setup();
  a.request('POST', 'https://online.bankotsar.co.il/c99a1b2c-161c-4d5e-a3f0-28d44fa6ce24');
  assert.match(await clickAgainIfNothingSent(a.sent, 10), /לחיצה חוזרת: כן/);
  assert.equal(a.clicks(), 1);
});
