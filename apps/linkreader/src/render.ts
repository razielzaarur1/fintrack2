/**
 * Opens one receipt link in a throwaway browser profile and returns the page's text and a PDF copy of it.
 * A link that leads straight to a PDF or an image returns that file.
 * This process has no database, no keys and no volumes, and its only way out is the filter proxy.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type RenderErrorCode = 'unreachable' | 'timeout' | 'empty' | 'too_big' | 'failed';
export class RenderError extends Error {
  readonly code: RenderErrorCode;
  constructor(code: RenderErrorCode) { super(code); this.code = code; }
}

export type Rendered = { kind: 'page'; text: string; pdf: Buffer } | { kind: 'file'; file: Buffer };

const TOTAL_MS = 90_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT = 20_000;
const MIN_TEXT = 40;
/** A receipt is a narrow page: read it as a phone shows it, and keep the PDF copy as one long page. */
const WIDTH = 480;
const MAX_HEIGHT = 18_000; // CSS pixels; a PDF page cannot be much longer

/**
 * Press one "show more items" control, if one is left: a long receipt hides part of itself behind it. Only a control
 * that stays on the page is pressed, never a link that leads elsewhere. Runs inside the page.
 */
const EXPAND_ONE = `(() => {
  const wanted = /^(הצג|הצגת|להצגת|הציגו|טען|טעינת)\\s+(את\\s+)?(עוד|כל|שאר)(\\s|$)|^(show|view|load)\\s+(all|more)(\\s|$)/i;
  const label = (el) => (el.innerText || '').replace(/\\s+/g, ' ').trim();
  const fits = (el) => { const t = label(el); return t.length <= 40 && wanted.test(t); };
  for (const el of document.querySelectorAll('button, summary, [role="button"], a, div, span, p')) {
    if (el.dataset.ftPressed || !fits(el) || !el.getClientRects().length) continue;
    if ([...el.querySelectorAll('*')].some(fits)) continue; // press the innermost one
    const link = el.closest('a[href]');
    if (link && !/^(#|javascript:)/i.test(link.getAttribute('href'))) continue;
    el.dataset.ftPressed = '1';
    el.click();
    return true;
  }
  return false;
})()`;

/**
 * Let the page be as long as its content. An area as tall as the screen would stretch over the whole PDF page and
 * spill onto an empty one, and an area that scrolls inside itself would be cut after one screen. Runs inside the page.
 */
const UNFOLD = `(() => {
  const screen = window.innerHeight;
  for (const el of [document.documentElement, document.body, ...document.body.querySelectorAll('*')]) {
    const style = getComputedStyle(el);
    if (parseFloat(style.minHeight) >= screen * 0.9) el.style.setProperty('min-height', '0', 'important');
    const root = el === document.documentElement || el === document.body;
    const scrolls = /auto|scroll/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 40 && el.clientHeight >= screen * 0.6;
    if (scrolls || (root && /hidden|auto|scroll/.test(style.overflowY))) {
      for (const [name, value] of [['height', 'auto'], ['max-height', 'none'], ['overflow', 'visible']]) el.style.setProperty(name, value, 'important');
    }
  }
})()`;

const HEIGHT = 'Math.ceil(Math.max(document.documentElement.scrollHeight, document.body.scrollHeight))';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function chromiumArgs(proxy: string): string[] {
  return [
    // Chromium's own sandbox is on (the container's seccomp profile allows its namespaces). CHROMIUM_NO_SANDBOX=1 turns it off.
    ...(process.env.CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), '--disable-dev-shm-usage', '--disable-gpu', '--lang=he-IL', `--proxy-server=${proxy}`,
    // Chromium reaches "localhost" without the proxy by default. This sends that through the proxy too, which refuses it.
    '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic', '--disable-background-networking', '--disable-component-update', '--no-first-run',
  ];
}

export async function renderLink(url: string, opts: { chromiumPath: string; proxy: string }): Promise<Rendered> {
  const puppeteer = (await import('puppeteer-core')).default;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'link-'));
  let timedOut = false;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
  const timer = setTimeout(() => { timedOut = true; browser?.process()?.kill('SIGKILL'); }, TOTAL_MS);
  try {
    browser = await puppeteer.launch({
      executablePath: opts.chromiumPath, headless: true, userDataDir: profile, args: chromiumArgs(opts.proxy),
      env: { ...process.env, XDG_CONFIG_HOME: '/tmp/chromium-xdg', XDG_CACHE_HOME: '/tmp/chromium-xdg' },
    });
    const page = await browser.newPage();
    await page.setViewport({ width: WIDTH, height: 900 });
    const cdp = await page.createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});

    // A link to a file is not a page: take the bytes before the browser tries to download or display them.
    let file: Buffer | null = null;
    let fileTooBig = false;
    const mainFrame = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
    cdp.on('Fetch.requestPaused', (e) => {
      void (async () => {
        const type = e.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
        if (e.frameId === mainFrame && e.responseStatusCode === 200 && /^(application\/(pdf|octet-stream)|image\/(jpeg|png|webp|heic))/i.test(type)) {
          const body = await cdp.send('Fetch.getResponseBody', { requestId: e.requestId });
          const buf = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8');
          if (buf.length > MAX_FILE_BYTES) fileTooBig = true; else file = buf;
          await cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'Aborted' });
        } else await cdp.send('Fetch.continueRequest', { requestId: e.requestId });
      })().catch(() => { void cdp.send('Fetch.continueRequest', { requestId: e.requestId }).catch(() => {}); });
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Response' }] });

    let status = 0;
    try {
      status = (await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }))?.status() ?? 0;
    } catch (e) {
      if (fileTooBig) throw new RenderError('too_big');
      if (file) return { kind: 'file', file };
      throw new RenderError(timedOut || /timeout/i.test((e as Error).message) ? 'timeout' : 'unreachable');
    }
    if (fileTooBig) throw new RenderError('too_big');
    if (file) return { kind: 'file', file };
    if (status >= 400) throw new RenderError('unreachable');

    // Receipt pages are often applications that fill in after loading: wait until the text stops changing.
    const settledText = async (): Promise<string> => {
      await page.waitForNetworkIdle({ idleTime: 1000, timeout: 10_000 }).catch(() => {});
      let text = '';
      for (let i = 0, stable = 0; i < 20 && stable < 3; i++) {
        const next = String(await page.evaluate('document.body ? document.body.innerText : ""'));
        stable = next === text && next.trim().length >= MIN_TEXT ? stable + 1 : 0;
        text = next;
        await pause(500);
      }
      return text;
    };
    if ((await settledText()).trim().length < MIN_TEXT) throw new RenderError('empty');
    // Nothing may be caught half way through an animation.
    await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation-duration: 0s !important; animation-delay: 0s !important; }' }).catch(() => {});
    for (let i = 0; i < 5 && await page.evaluate(EXPAND_ONE); i++) await pause(700);
    await page.evaluate(UNFOLD);
    // Parts of a page often appear only when scrolled to: go through all of it.
    for (let y = 0, i = 0; i < 60 && y < Number(await page.evaluate(HEIGHT)); i++, y += 600) {
      await page.evaluate(`window.scrollTo(0, ${y})`);
      await pause(150);
    }
    const text = await settledText();
    await page.emulateMediaType('screen');
    // With a window as tall as the page, everything counts as on screen while the copy is made.
    const height = Math.min(MAX_HEIGHT, Number(await page.evaluate(HEIGHT)));
    await page.evaluate('window.scrollTo(0, 0)');
    await page.setViewport({ width: WIDTH, height });
    await pause(700);
    const full = Math.min(MAX_HEIGHT, Number(await page.evaluate(HEIGHT)));
    const pdf = Buffer.from(await page.pdf({ width: `${WIDTH}px`, height: `${full + 2}px`, printBackground: true, timeout: 20_000 }));
    if (pdf.length > MAX_FILE_BYTES) throw new RenderError('too_big');
    return { kind: 'page', text: text.slice(0, MAX_TEXT), pdf };
  } catch (e) {
    if (e instanceof RenderError) throw e;
    throw new RenderError(timedOut ? 'timeout' : 'failed');
  } finally {
    clearTimeout(timer);
    if (browser) await browser.close().catch(() => browser?.process()?.kill('SIGKILL'));
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
