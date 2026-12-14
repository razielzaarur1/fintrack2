/**
 * The Beinleumi group's login button sometimes does not react to a click (the scraper library says so and waits a
 * second before it). Then the form just stays there until the time runs out. The button is pressed again only when
 * the click demonstrably sent nothing to the bank, so a login is never sent twice.
 */
interface Request { method: () => string; url: () => string; isNavigationRequest: () => boolean }
interface Handle { click: () => Promise<void> }
interface Frame { evaluate: (js: string) => Promise<unknown>; $?: (selector: string) => Promise<Handle | null> }
interface Page { on: (e: string, h: (r: Request) => void) => unknown; frames: () => Frame[] }

const siteOf = (url: string): string => { try { return new URL(url).hostname.split('.').slice(-3).join('.'); } catch { return ''; } };
/** Host and path with digit runs masked – never the query string. */
const where = (url: string): string => { try { const u = new URL(url); return `${u.host}${u.pathname}`.replace(/\d{4,}/g, '****').slice(0, 90); } catch { return ''; } };

/** A random id as the whole path is the site's own security sensor reporting, not the login. */
const SENSOR = /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/?$/i;
const isSensor = (url: string): boolean => { try { return SENSOR.test(new URL(url).pathname); } catch { return false; } };

export function trackSent() {
  let page: Page | null = null;
  const posts: { at: number; site: string; what: string }[] = [];
  const since = (t: number) => posts.filter((p) => p.at >= t && p.site.endsWith('.co.il'));
  return {
    watch(p: unknown) {
      page = p as Page;
      page.on?.('request', (r) => { if ((r.method() === 'POST' || r.isNavigationRequest()) && !isSensor(r.url())) posts.push({ at: Date.now(), site: siteOf(r.url()), what: `${r.method()} ${where(r.url())}` }); });
    },
    /** Anything sent to the bank's own site since `since`. */
    to: (t: number) => since(t).length > 0,
    list: (t: number) => since(t).map((p) => p.what).slice(-4),
    page: () => page,
  };
}

/** Yes/no facts about the login form – never what is in it. */
const FORM = `(() => { const b = document.querySelector('#continueBtn'); const p = document.querySelector('input[type=password]'); const u = document.querySelector('#username');
  return b || p ? { button: !!b, disabled: !!(b && (b.disabled || b.getAttribute('aria-disabled') === 'true')), password: !!(p && p.value), username: !!(u && u.value) } : null; })()`;

interface Form { button: boolean; disabled: boolean; password: boolean; username: boolean }
const yes = (v: boolean) => (v ? 'כן' : 'לא');

/** Presses the button again when allowed, and says in one line what was found – for the failure details. */
export async function clickAgainIfNothingSent(sent: ReturnType<typeof trackSent>, waited = 15_000): Promise<string> {
  const page = sent.page();
  if (!page) return 'לחיצה חוזרת: אין דף';
  // Counted from a little before the wait began: the request of a working click may be reported just before it.
  const from = Date.now() - waited - 5_000;
  if (sent.to(from)) return `לחיצה חוזרת: לא, כבר נשלחה בקשה לבנק (${sent.list(from).join(' · ')})`;
  for (const f of page.frames()) {
    const form = await Promise.resolve().then(() => f.evaluate(FORM)).catch(() => null) as Form | null;
    if (!form) continue;
    const state = `כפתור: ${yes(form.button)}, חסום: ${yes(form.disabled)}, שם משתמש מלא: ${yes(form.username)}, סיסמה מלאה: ${yes(form.password)}`;
    if (!form.button || !form.password) return `לחיצה חוזרת: לא (${state})`;
    // A real mouse click this time; the library's click is one made by the page's own script.
    const handle = await f.$?.('#continueBtn').catch(() => null);
    const clicked = handle ? await handle.click().then(() => true, () => false) : false;
    const after = Date.now();
    await new Promise((r) => setTimeout(r, Math.min(waited, 5_000)));
    return `לחיצה חוזרת: ${clicked ? 'כן' : 'נכשלה'} (${state}). אחריה נשלח: ${sent.list(after - 1000).join(' · ') || 'כלום'}`;
  }
  return 'לחיצה חוזרת: לא, טופס ההתחברות לא נמצא';
}
