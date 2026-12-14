import { isBotBlock } from '../src/driver.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeScreen, watchScreen , screenShot } from '../src/screen.ts';
import { failure, LIBRARY_STEPS } from '../src/driver.ts';

test('a failed login screen is described without identifiers or the query string', async () => {
  const page = {
    url: () => 'https://online.bankotsar.co.il/MatafLoginService/Servlet?token=SECRET123&user=abc',
    title: async () => 'כניסה לחשבון',
    frames: () => [
      { evaluate: async () => 'שלום\n  ישנה הודעה חדשה  חשבון 12-345-678901 טלפון 050-1234567 me@example.com' },
      { evaluate: async () => '' },
      { evaluate: async () => { throw new Error('frame detached'); } },
    ],
  };
  const s = await describeScreen(page);
  assert.match(s, /ישנה הודעה חדשה/);
  assert.match(s, /online\.bankotsar\.co\.il\/MatafLoginService\/Servlet/);
  for (const secret of ['SECRET123', '678901', '1234567', 'me@example.com']) assert.ok(!s.includes(secret), `${secret} leaked: ${s}`);
});

test('an empty page says so', async () => {
  assert.match(await describeScreen({ url: () => 'about:blank', title: async () => '', frames: () => [] }), /ריק/);
});

test('the real scraper library: the failing page is described before the library closes it', async () => {
  const { createScraper } = (await import('israeli-bank-scrapers')) as unknown as { createScraper: (o: Record<string, unknown>) => { scrape: (c: Record<string, unknown>) => Promise<{ success: boolean }> } };
  let closed = false;
  let seen = '';
  const frame = { evaluate: async () => { assert.equal(closed, false, 'read while the page is still open'); return 'נדרש להחליף סיסמה'; } };
  const page = {
    setCacheEnabled: async () => {}, setDefaultTimeout() {}, setViewport: async () => {}, setUserAgent: async () => {}, on() {},
    goto: async () => { throw new Error('Waiting for selector `#card-header` failed'); },
    url: () => 'https://online.bankotsar.co.il/x?y=1', title: async () => 'בנק', frames: () => [frame], close: async () => { closed = true; },
  };
  const scraper = createScraper({ companyId: 'otsarHahayal', startDate: new Date('2026-11-01'), browser: { newPage: async () => page }, skipCloseBrowser: true, preparePage: watchScreen((s) => { seen = s; }) });
  const res = await scraper.scrape({ username: 'u', password: 'p' });
  assert.equal(res.success, false);
  assert.equal(closed, true);
  assert.match(seen, /נדרש להחליף סיסמה/);
});

test('the real scraper library announces the stages: a login that gets no known screen stops at "login"', async () => {
  const { createScraper } = (await import('israeli-bank-scrapers')) as unknown as { createScraper: (o: Record<string, unknown>) => { scrape: (c: Record<string, unknown>) => Promise<{ success: boolean }>; onProgress: (f: (c: string, p: { type: string }) => void) => void } };
  const page = {
    setCacheEnabled: async () => {}, setDefaultTimeout() {}, setViewport: async () => {}, setUserAgent: async () => {}, on() {},
    goto: async () => ({ ok: () => true, status: () => 200 }),
    waitForSelector: async (selector: string) => { if (selector === '#card-header') throw new Error('Waiting for selector `#card-header` failed'); if (selector !== '#continueBtn') return new Promise(() => {}); return {}; },
    $eval: async () => {}, type: async () => {}, url: () => 'https://bank.example/login', title: async () => '', frames: () => [], close: async () => {},
  };
  const scraper = createScraper({ companyId: 'otsarHahayal', startDate: new Date('2026-11-01'), browser: { newPage: async () => page }, skipCloseBrowser: true });
  const steps: string[] = [];
  scraper.onProgress((_c, { type }) => { const s = LIBRARY_STEPS[type]; if (s && steps.at(-1) !== s) steps.push(s); });
  assert.equal((await scraper.scrape({ username: 'u', password: 'p' })).success, false);
  assert.deepEqual(steps, ['login_page', 'login']);
});

test('a detached frame (puppeteer throws at once, not through a promise) does not lose the whole description', async () => {
  const gone = () => { throw new Error("Attempted to use detached Frame 'AB12'."); };
  const s = await describeScreen({ url: () => 'https://bank.example/home', title: gone as unknown as () => Promise<string>, frames: () => [{ evaluate: gone }, { evaluate: async () => 'תוכן שנשאר' }] });
  assert.match(s, /תוכן שנשאר/);
});

test('the description lists what the pages did just before the failure', async () => {
  type F = { name: () => string; url: () => string };
  const handlers: Record<string, (f: F) => void> = {};
  let seen = '';
  const page = { url: () => 'https://bank.example/a', title: async () => '', frames: () => [], close: async () => {}, on: (e: string, h: (f: F) => void) => { handlers[e] = h; } };
  await watchScreen((s) => { seen = s; })(page);
  const frame = { name: () => 'iframe-old-pages', url: () => 'https://bank.example/wps/old?session=SECRET99' };
  handlers.framenavigated!(frame);
  handlers.framedetached!(frame);
  await page.close();
  assert.match(seen, /ניווט.*iframe-old-pages.*bank\.example\/wps\/old[\s\S]*נותקה.*iframe-old-pages/);
  assert.ok(!seen.includes('SECRET99'));
});

test('requests that failed (for example blocked by our proxy) are listed by site, counted, without query or ids', async () => {
  const handlers: Record<string, (x: never) => void> = {};
  let seen = '';
  const page = { url: () => 'https://bank.example/shell/', title: async () => '', frames: () => [], close: async () => {}, on: (e: string, h: (x: never) => void) => { handlers[e] = h; } };
  await watchScreen((s) => { seen = s; })(page as never);
  const req = (url: string, error: string) => ({ url: () => url, failure: () => ({ errorText: error }) }) as never;
  handlers.requestfailed!(req('https://cdn.thirdparty.example/lib.js?k=SECRET1', 'net::ERR_TUNNEL_CONNECTION_FAILED'));
  handlers.requestfailed!(req('https://cdn.thirdparty.example/other.js', 'net::ERR_TUNNEL_CONNECTION_FAILED'));
  handlers.requestfailed!(req('https://bank.example/img.png', 'net::ERR_ABORTED'));
  handlers.response!({ status: () => 503, url: () => 'https://bank.example/api/accounts/123456789?s=SECRET2' } as never);
  handlers.response!({ status: () => 200, url: () => 'https://bank.example/ok' } as never);
  await page.close();
  assert.match(seen, /cdn\.thirdparty\.example – net::ERR_TUNNEL_CONNECTION_FAILED ×2/);
  assert.match(seen, /503 bank\.example\/api\/accounts\/\*\*\*\*/);
  for (const x of ['SECRET1', 'SECRET2', '123456789', 'ERR_ABORTED', '/ok']) assert.ok(!seen.includes(x), `${x} in: ${seen}`);
});

test('the screenshot is taken with the private parts covered, and the covers removed after', async () => {
  const done: string[] = [];
  const page = { url: () => '', title: async () => '', frames: () => [{ evaluate: async (js: string) => { done.push(js.includes('data-ft-cover\', \'\')') || js.includes('createTreeWalker') ? 'cover' : 'uncover'); } }], screenshot: async () => { done.push('shot'); return new Uint8Array([1, 2]); } };
  assert.equal(await screenShot(page), 'AQI=');
  assert.deepEqual(done, ['cover', 'shot', 'uncover']);
});

test('no picture when a frame on the page cannot be covered', async () => {
  let shots = 0;
  const page = { url: () => '', title: async () => '', frames: () => [{ evaluate: async () => { throw new Error('blocked'); } }], screenshot: async () => { shots++; return new Uint8Array([1]); } };
  assert.equal(await screenShot(page), undefined);
  assert.equal(shots, 0);
});

test('a bot-protection page is recognised', () => {
  assert.ok(isBotBlock('כותרת: Radware Captcha Page'));
  assert.ok(!isBotBlock('כותרת: כניסה לחשבון'));
});

test('"wrong user name or password" is recognised when the library only sees a timeout', async () => {
  type F = { name: () => string; url: () => string };
  const ANSWER = 'שם המשתמש או הסיסמה שהוזנו שגויים';
  const run = async (o: { address?: string; text?: string; afterLogin?: boolean }) => {
    const handlers: Record<string, (f: F) => void> = {};
    let rejected: boolean | undefined;
    const page = { url: () => 'https://www.cal-online.co.il/', title: async () => '', close: async () => {}, on: (e: string, h: (f: F) => void) => { handlers[e] = h; },
      frames: () => [{ evaluate: async () => 'דף הבית '.repeat(300) }, { evaluate: async () => o.text ?? '' }] };
    await watchScreen((_s, _shot, _entry, r) => { rejected = r; }, () => o.afterLogin ?? true)(page);
    if (o.address) handlers.framenavigated!({ name: () => '', url: () => o.address! });
    await page.close();
    return rejected;
  };
  const error = `https://connect.cal-online.co.il/error;headers=%5Bobject%20Object%5D;status=400;message=Http%20failure:%20400%20OK;error=${encodeURIComponent(ANSWER)}`;
  assert.equal(await run({ address: error }), true, 'in the address of the login frame');
  assert.equal(await run({ text: ANSWER }), true, 'on the page, after the part that is kept in the description');
  assert.equal(await run({ text: ANSWER, afterLogin: false }), false, 'nothing was sent yet');
  assert.equal(await run({ address: 'https://connect.cal-online.co.il/regular-login', text: 'שם משתמש סיסמה שכחתי סיסמה' }), false);
  assert.equal(await run({ address: 'https://connect.cal-online.co.il/error;x=%E0%A4%A' }), false, 'an address that cannot be decoded');

  const timeout = 'Navigation timeout of 90000 ms exceeded';
  assert.equal(failure('TIMEOUT', timeout, true).errorClass, 'bad_credentials');
  assert.match(failure('TIMEOUT', timeout, true).message, /הסיסמה שגויים/);
  assert.deepEqual(failure('TIMEOUT', timeout, false), { errorClass: 'timeout', message: timeout });
  assert.equal(failure('ACCOUNT_BLOCKED', 'x', true).errorClass, 'account_blocked');
});
