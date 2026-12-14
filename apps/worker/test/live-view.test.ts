import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLiveView, type ViewPage } from '../src/live-view.ts';

/** A page that answers like Puppeteer: `go()` simulates the site moving to another address. */
function fakePage(text: string) {
  const handlers: Record<string, (x: never) => void> = {};
  const main = { evaluate: async () => text, url: () => state.url };
  const state = { url: 'https://www.max.co.il/7f7c/', clicks: [] as [number, number][], shots: 0, text };
  const page: ViewPage = {
    url: () => state.url, title: async () => (state.text.includes('CAPTCHA') ? 'Radware Captcha Page' : 'מקס'), frames: () => [{ ...main, evaluate: async (s: string) => (s.includes('innerText') ? state.text : 0) }], mainFrame: () => main,
    screenshot: async () => { state.shots++; return new Uint8Array([1]); }, setViewport: async () => {},
    goto: async () => { handlers.framenavigated?.(main as never); }, mouse: { click: async (x, y) => { state.clicks.push([x, y]); } },
    on: (e, h) => { handlers[e] = h; },
  };
  const go = (url: string) => { state.url = url; handlers.framenavigated?.(main as never); };
  return { page, state, go };
}

test('a CAPTCHA view: pictures and clicks while on the CAPTCHA, nothing once the page moves on', async () => {
  const { page, state, go } = fakePage('Please solve this CAPTCHA');
  const v = await openLiveView(page, 'https://www.max.co.il/login', 'captcha');
  assert.ok(await v.snapshot());
  await v.click(0.5, 0.5);
  assert.deepEqual(state.clicks, [[206, 800]]);
  go('https://www.max.co.il/login');
  assert.equal(v.moved(), true);
  assert.equal(await v.snapshot(), null);
  await v.click(0.5, 0.5);
  assert.equal(state.clicks.length, 1, 'no click after the page moved');
});

test('a CAPTCHA view shows nothing when the page is not the CAPTCHA', async () => {
  const { page, state } = fakePage('שלום, יתרה בחשבון');
  const v = await openLiveView(page, 'https://www.max.co.il/login', 'captcha', 0);
  assert.equal(await v.snapshot(), null);
  assert.equal(state.shots, 0);
});

test('a screen view ends when the address changes, even without a navigation event (history)', async () => {
  const { page, state } = fakePage('הודעה חשובה');
  const v = await openLiveView(page, 'https://www.max.co.il/login', 'screen');
  assert.ok(await v.snapshot());
  state.url = 'https://www.max.co.il/personal';
  assert.equal(await v.snapshot(), null);
  assert.equal(v.moved(), true);
});

test('clicks outside the picture are ignored', async () => {
  const { page, state } = fakePage('captcha');
  const v = await openLiveView(page, 'https://x/', 'captcha');
  await v.click(2, 0.5);
  await v.click(Number.NaN, 0.5);
  assert.equal(state.clicks.length, 0);
});

test('a CAPTCHA that draws itself late is still shown; no CAPTCHA at all means just scrape again', async () => {
  const late = fakePage('');
  setTimeout(() => { late.state.text = 'Please solve this CAPTCHA'; }, 200);
  const v = await openLiveView(late.page, 'https://x/', 'captcha', 3000);
  assert.ok(await v.snapshot());
  const none = fakePage('כניסה לחשבון');
  const w = await openLiveView(none.page, 'https://x/', 'captcha', 0);
  assert.equal(w.moved(), true);
  assert.equal(await w.snapshot(), null);
});

test('a frame that cannot be covered yet delays the picture, and does not end the view', async () => {
  const { page, state } = fakePage('Please solve this CAPTCHA');
  let loading = 3;
  const frames = page.frames;
  page.frames = () => [...frames(), { url: () => 'https://newassets.hcaptcha.com/x', evaluate: async (s: string) => { if (!s.includes('innerText') && !s.startsWith('document.') && loading-- > 0) throw new Error('Execution context was destroyed'); return ''; } }];
  const v = await openLiveView(page, 'https://x/', 'captcha', 0, 1);
  assert.ok(await v.snapshot());
  assert.equal(state.shots, 1, 'no picture was taken while something was not covered');
  loading = 1000;
  assert.equal(await v.snapshot(), null, 'never covered: never a picture');
  assert.equal(state.shots, 1);
  assert.equal(v.moved(), false);
});

test('the page moving while a picture is retried ends the view at once', async () => {
  const { page, state, go } = fakePage('Please solve this CAPTCHA');
  const v = await openLiveView(page, 'https://x/', 'captcha', 0, 1);
  state.text = 'יתרה בחשבון';
  const pending = v.snapshot();
  go('https://x/account');
  assert.equal(await pending, null);
  assert.equal(state.shots, 0);
  assert.equal(v.moved(), true);
});
