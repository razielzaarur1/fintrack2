/**
 * What the bank's page showed when a scrape failed. Without it "waiting for selector failed" cannot be told apart:
 * a message to confirm, a password change, a code request, a block, or a redesigned site.
 * The result is stored encrypted and shown only to the owner in the web UI. It is never logged.
 */
const MAX_TEXT = 700;

/** Runs of 4+ digits (account, card, id, phone) and e-mail addresses never survive. */
const mask = (s: string) => s.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '***@***').replace(/\d(?:[ \-/]?\d){3,}/g, '****');

/** Host and path only – never the query string. */
const addressOf = (url: string): string => { try { const u = new URL(url); return u.host ? `${u.host}${u.pathname}` : u.protocol; } catch { return ''; } };

export function formatScreen(url: string, title: string, texts: string[]): string {
  const address = addressOf(url);
  const seen = new Set<string>();
  const text = texts.map((t) => t.replace(/\s+/g, ' ').trim()).filter((t) => t && !seen.has(t) && !!seen.add(t)).join(' ┃ ');
  return [
    address && `כתובת: ${mask(address)}`,
    title.trim() && `כותרת: ${mask(title.trim()).slice(0, 120)}`,
    text ? `טקסט במסך: ${mask(text).slice(0, MAX_TEXT)}` : 'המסך היה ריק (לא נטען טקסט).',
  ].filter(Boolean).join('\n');
}

interface Readable { evaluate: (fn: string) => Promise<unknown> }
export interface ScreenPage { url: () => string; title: () => Promise<string>; frames: () => Readable[] }

/**
 * The bank said the user name or password is wrong. The library misses it when the page stays where it is (Cal): it
 * waits for the next page until the time runs out. Taken for a timeout, the login would be tried again and again,
 * until the bank locks the account.
 */
export const isRejectedLogin = (text: string): boolean => /(?:שם ה?משתמש|סיסמה|סיסמא)[^.\n┃]{0,40}שגוי/.test(text);
/** Cal writes the answer into the address of its login frame. */
const decoded = (url: string): string => { try { return decodeURIComponent(url); } catch { return url; } };

export async function describeScreen(page: ScreenPage, onText?: (text: string) => void): Promise<string> {
  // Puppeteer throws at once (not through the promise) for a detached frame, so the call itself is wrapped too.
  const within = <T>(call: () => Promise<T>, fallback: T) => new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), 5_000);
    const finish = (v: T) => { clearTimeout(timer); resolve(v); };
    Promise.resolve().then(call).then(finish, () => finish(fallback));
  });
  // innerText = what is visible; it does not include what was typed into the login fields.
  const texts = await Promise.all(page.frames().slice(0, 8).map((f) => within(async () => String(await f.evaluate('document.body ? document.body.innerText : ""')), '')));
  onText?.(texts.join('\n'));
  return formatScreen(page.url(), await within(() => page.title(), ''), texts);
}

type EventFrame = { name?: () => string; url: () => string };
type FailedRequest = { url: () => string; failure: () => { errorText?: string } | null };
type Answer = { url: () => string; status: () => number };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ClosablePage = ScreenPage & { close: (...args: unknown[]) => Promise<void>; on?: (event: string, handler: (x: any) => void) => unknown };
const TRAIL = 14;
const PROBLEMS = 10;

type Shootable = ScreenPage & { screenshot?: (o: Record<string, unknown>) => Promise<Uint8Array> };
type CoverFrame = Readable & { detached?: boolean };

/** The site's bot protection answered instead of the page. Asking again right away only makes the block worse. */
export const isBotBlock = (screen: string | undefined): boolean => /captcha|you are a bot/i.test(screen ?? '');

/**
 * Grey boxes over everything that may identify the account, drawn on top of the page (nothing in it is changed):
 * every digit run (amounts, dates, account and card numbers), e-mail addresses and every field.
 * `strict` (after the login was sent): ALL text, pictures and fields are covered, except the text inside a popup or
 * dialog, which keeps only its digits covered. So a message that blocks the scrape can still be read.
 * Returns the number of boxes.
 */
export const COVER_SCRIPT = `(strict) => {
  const boxes = [];
  const add = (r) => { if (r.width < 1 || r.height < 1) return; const d = document.createElement('div'); d.setAttribute('data-ft-cover', '');
    d.style.cssText = 'position:fixed;left:' + (r.left - 2) + 'px;top:' + (r.top - 2) + 'px;width:' + (r.width + 4) + 'px;height:' + (r.height + 4) + 'px;background:#555;z-index:2147483647;pointer-events:none;border-radius:2px';
    boxes.push(d); };
  const rects = (n, a, b) => { const g = document.createRange(); if (a === undefined) g.selectNodeContents(n); else { g.setStart(n, a); g.setEnd(n, b); } for (const r of g.getClientRects()) add(r); };
  const popup = '[role=dialog],[role=alertdialog],[aria-modal=true],dialog,[class*=modal],[class*=Modal],[class*=popup],[class*=Popup],[class*=dialog],[class*=Dialog]';
  const re = /[0-9٠-٩](?:[\\s.,\\-\\/:]*[0-9\\u0660-\\u0669])*|[\\w.+-]+@[\\w-]+\\.[\\w.]+/g;
  const root = document.body || document.documentElement;
  if (!root) return 0;
  // A real popup only: a box over part of the screen. A page wrapper whose class merely says "modal" does not count.
  const inPopup = (el) => { const p = el.closest(popup); if (!p || p === document.body || p === document.documentElement) return false; const r = p.getBoundingClientRect(); return r.width * r.height <= innerWidth * innerHeight * 0.5; };
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const t = n.nodeValue; const el = n.parentElement;
    if (!t || !t.trim() || !el) continue;
    if (strict && !inPopup(el)) { rects(n); continue; }
    re.lastIndex = 0; let m;
    while ((m = re.exec(t))) rects(n, m.index, m.index + m[0].length);
  }
  for (const e of root.querySelectorAll('input,textarea,select,[contenteditable=true]')) {
    if (['button', 'submit', 'checkbox', 'radio', 'hidden', 'image', 'reset'].includes(e.type)) continue;
    for (const r of e.getClientRects()) add(r);
  }
  if (strict) for (const e of root.querySelectorAll('img,canvas,svg image,video,object,embed')) if (!inPopup(e)) for (const r of e.getClientRects()) add(r);
  for (const b of boxes) root.appendChild(b);
  return boxes.length;
}`;
const UNCOVER_SCRIPT = `document.querySelectorAll('[data-ft-cover]').forEach((e) => e.remove())`;

const isGone = (f: CoverFrame): boolean => f.detached === true;

/** A frame that never finished loading does not answer at all. That counts as a failure, not as an endless wait. */
const answered = (f: CoverFrame, script: string) => new Promise<unknown>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('frame did not answer')), 5_000);
  Promise.resolve().then(() => f.evaluate(script)).then(resolve, reject).finally(() => clearTimeout(timer));
});

/**
 * A covered picture of the page. When any frame that is still on the page cannot be covered, there is no picture:
 * privacy first.
 */
export async function coveredShot(page: Shootable, strict: boolean): Promise<Buffer | undefined> {
  if (!page.screenshot) return undefined;
  const frames = page.frames() as CoverFrame[];
  try {
    for (const f of frames) {
      try { await answered(f, `(${COVER_SCRIPT})(${strict})`); } catch (e) { if (!isGone(f)) throw e; }
    }
    return Buffer.from(await page.screenshot({ type: 'jpeg', quality: 70 }));
  } catch {
    return undefined;
  } finally {
    await Promise.all(frames.map((f) => answered(f, UNCOVER_SCRIPT).catch(() => {})));
  }
}

/** For a failure message: covered (see COVER_SCRIPT), base64, never longer than 15 seconds. */
export async function screenShot(page: Shootable, strict = true): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = coveredShot(page, strict).then((b) => b?.toString('base64'));
  return Promise.race([work, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), 15_000); })]).finally(() => clearTimeout(timer));
}

/**
 * For the scraper library's `preparePage`: the library closes the page right after a failure, so the page is
 * described just before it closes – together with the last navigations and detached frames, which is what tells
 * where "detached frame" happened. `afterLogin` says whether the login was already sent (then the picture is strict).
 */
export function watchScreen(onScreen: (screen: string, shot?: string, entry?: string, rejected?: boolean) => void, afterLogin: () => boolean = () => true): (page: ClosablePage) => Promise<void> {
  return async (page) => {
    // The first address the page was sent to (the login page): a live view later starts again from there.
    let entry: string | undefined;
    page.on?.('request', (r: { isNavigationRequest?: () => boolean; frame?: () => unknown; url: () => string }) => {
      if (!entry && r.isNavigationRequest?.() && r.frame?.() === (page as unknown as { mainFrame?: () => unknown }).mainFrame?.()) entry = r.url();
    });
    const trail: string[] = [];
    let rejected = false;
    const note = (what: string) => (frame: EventFrame) => {
      try {
        trail.push(`${what}: ${[frame.name?.(), mask(addressOf(frame.url()))].filter(Boolean).join(' ')}`);
        if (trail.length > TRAIL) trail.shift();
      } catch { /* a frame that is already gone */ }
    };
    // What the page asked for and did not get. A site our own proxy refuses shows up as ERR_TUNNEL_CONNECTION_FAILED.
    const problems = new Map<string, number>();
    const problem = (line: string) => { if (problems.has(line) || problems.size < PROBLEMS) problems.set(line, (problems.get(line) ?? 0) + 1); };
    page.on?.('requestfailed', (r: FailedRequest) => {
      const error = r.failure()?.errorText ?? 'נכשלה';
      if (error === 'net::ERR_ABORTED') return; // normal when a page moves on
      let host = '';
      try { host = new URL(r.url()).host; } catch { return; }
      problem(`${mask(host)} – ${error}`);
    });
    page.on?.('response', (r: Answer) => { if (r.status() >= 400) problem(`${r.status()} ${mask(addressOf(r.url())).slice(0, 90)}`); });
    const navigated = note('ניווט');
    page.on?.('framenavigated', (f: EventFrame) => {
      navigated(f);
      try { if (isRejectedLogin(decoded(f.url()))) rejected = true; } catch { /* a frame that is already gone */ }
    });
    page.on?.('framedetached', note('מסגרת נותקה'));
    const close = page.close.bind(page);
    page.close = async (...args: unknown[]) => {
      const events = [...trail]; // as it was at the failure, before closing adds more
      const failed = [...problems].map(([line, n]) => (n > 1 ? `${line} ×${n}` : line));
      // The whole text: the description is cut, and the login frame comes after the main page.
      const described = await describeScreen(page, (text) => { if (afterLogin() && isRejectedLogin(text)) rejected = true; }).catch(() => null);
      const shot = await screenShot(page, afterLogin());
      if (described !== null) onScreen([described,
        failed.length ? `בקשות שנכשלו:\n${failed.join('\n')}` : '',
        events.length ? `לפני הכישלון:\n${events.join('\n')}` : ''].filter(Boolean).join('\n'), shot, entry, rejected);
      return close(...args);
    };
  };
}
