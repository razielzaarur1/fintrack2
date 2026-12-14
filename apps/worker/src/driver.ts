/**
 * israeli-bank-scrapers driver (plan §6.1):
 *  - one persistent Chromium profile per login (userDataDir) → the bank sees the same device,
 *    which greatly reduces OTP prompts
 *  - long-term OTP token where the library supports it (OneZero)
 *  - OTP retriever NEVER waits: it uses a code the user already typed, or fails immediately
 *  - hard timeout + forced browser close
 */
import fs from 'node:fs';
import type { DriverInput, DriverResult, HandoffKind, HandoffOutcome, ScrapeErrorClass, ScraperDriver } from '@fintrack/app';
import { isBotBlock, watchScreen } from './screen.ts';
import { openLiveView, type ViewPage } from './live-view.ts';
import { clickAgainIfNothingSent, trackSent } from './resubmit.ts';
import { checkTyping, MISTYPED } from './typed.ts';
import { clearStaleProfileLock } from './profile.ts';

class OtpNeeded extends Error {}

/** The scraper library's own announcements → the step shown on the accounts screen. */
export const LIBRARY_STEPS: Record<string, 'login_page' | 'login' | 'fetch'> = { INITIALIZING: 'login_page', LOGGING_IN: 'login', LOGIN_SUCCESS: 'fetch' };

/** The bank's own "wrong user name or password" wins over what the library made of it. */
export function failure(errorType: string | undefined, message: string, rejected: boolean): { errorClass: ScrapeErrorClass; message: string } {
  const errorClass = classify(errorType, message);
  if (!rejected || !['timeout', 'site_changed', 'error'].includes(errorClass)) return { errorClass, message };
  return { errorClass: 'bad_credentials', message: `הבנק ענה ששם המשתמש או הסיסמה שגויים (${message})` };
}

function classify(errorType: string | undefined, message: string): ScrapeErrorClass {
  const t = String(errorType ?? '').toUpperCase();
  const m = message.toLowerCase();
  if (t === 'INVALID_PASSWORD' || t === 'CHANGE_PASSWORD') return 'bad_credentials';
  if (t === 'ACCOUNT_BLOCKED') return 'account_blocked';
  if (t === 'TIMEOUT' || m.includes('timeout')) return 'timeout';
  if (m.includes('otp') || m.includes('קוד') || m.includes('two factor')) return 'otp_needed';
  if (m.includes('net::') || m.includes('econn') || m.includes('enotfound') || m.includes('proxy')) return 'network';
  if (m.includes('waiting for selector') || m.includes('failed to find') || m.includes('navigation')) return 'site_changed';
  return 'error';
}

export { isBotBlock };

type Attempt = DriverResult & { entry?: string };
type ViewResult = { outcome: HandoffOutcome | 'error'; /** The owner got a picture. */ shown: boolean; why?: string };

/**
 * The scrape is stuck before the login: the owner passes the screen, and the scrape runs again. Sometimes the live
 * view meets no CAPTCHA and the next scrape is blocked all the same, or the CAPTCHA comes back after it was passed:
 * then there is a second view, and no more than that. The bank's site is not loaded again when the second view had
 * nothing to show.
 */
export async function passByHand(first: Attempt, o: { stuck: (r: Attempt) => boolean; view: (entry: string, kind: HandoffKind) => Promise<ViewResult>; once: () => Promise<Attempt> }): Promise<Attempt> {
  let res = first;
  const notes: string[] = [];
  // Said in the failure details, so a live view that did not open is not a silent one.
  const noted = (): Attempt => (res.ok || !notes.length ? res : { ...res, screen: [res.screen, ...notes].filter(Boolean).join('\n') });
  for (let n = 1; n <= 2; n++) {
    if (res.ok || !res.entry || !(n === 1 ? o.stuck(res) : res.errorClass === 'bot_blocked')) break;
    const v = await o.view(res.entry, res.errorClass === 'bot_blocked' ? 'captcha' : 'screen');
    notes.push(`מסך אימות ידני: ${v.outcome}${v.shown ? '' : ', לא הוצג'}${v.why ? ` (${v.why})` : ''}`);
    if ((v.outcome !== 'moved' && v.outcome !== 'done') || (n === 2 && !v.shown)) break;
    res = await o.once();
  }
  return noted();
}

export function createBankDriver(opts: { chromiumPath: string; proxy?: string | null; retryDelayMs?: number }): ScraperDriver {
  const retryDelayMs = opts.retryDelayMs ?? 30_000;

  const launch = async (profileDir: string) => {
    const puppeteer = (await import('puppeteer-core')).default;
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    clearStaleProfileLock(profileDir);
    return puppeteer.launch({
      executablePath: opts.chromiumPath,
      headless: true,
      timeout: 90_000, // the default 30s was not enough on a busy morning
      userDataDir: profileDir,
      // Chromium's own sandbox is on (the container's seccomp profile allows its namespaces). CHROMIUM_NO_SANDBOX=1 turns it off.
      args: [...(process.env.CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), '--disable-dev-shm-usage', '--disable-gpu', '--lang=he-IL', ...(opts.proxy ? [`--proxy-server=${opts.proxy}`] : [])],
      // The container's root FS is read-only: Chromium (and its crashpad handler) need writable
      // config/cache dirs, otherwise launch fails with "chrome_crashpad_handler: --database is required".
      env: { ...process.env, XDG_CONFIG_HOME: '/tmp/chromium-xdg', XDG_CACHE_HOME: '/tmp/chromium-xdg' },
    });
  };

  /** The owner passes the screen in a live view, in the same browser profile, so what they pass is kept. */
  async function liveView(input: DriverInput, url: string, kind: HandoffKind): Promise<ViewResult> {
    let shown = false;
    const browser = await launch(input.profileDir);
    const timer = setTimeout(() => { browser.process()?.kill('SIGKILL'); }, 15 * 60_000);
    try {
      const page = await browser.newPage();
      const view = await openLiveView(page as unknown as ViewPage, url, kind);
      const outcome = await input.handoff!(kind, { ...view, snapshot: async () => { const p = await view.snapshot(); if (p) shown = true; return p; } });
      return { outcome, shown };
    } catch (e) {
      return { outcome: 'error', shown, why: (e as Error).message.split('\n')[0]!.slice(0, 150) };
    } finally {
      clearTimeout(timer);
      await browser.close().catch(() => browser.process()?.kill('SIGKILL'));
    }
  }

  async function attempt(input: DriverInput): Promise<Attempt> {
      const { createScraper } = (await import('israeli-bank-scrapers')) as unknown as { createScraper: (o: Record<string, unknown>) => { scrape: (c: Record<string, unknown>) => Promise<Record<string, unknown>>; onProgress: (f: (company: string, payload: { type: string }) => void) => void } };
      input.progress?.('browser');
      const browser = await launch(input.profileDir);
      const timer = setTimeout(() => { browser.process()?.kill('SIGKILL'); }, input.timeoutMs);
      let screen: string | undefined;
      let shot: string | undefined;
      let entry: string | undefined;
      let afterLogin = false;
      let rejected = false;
      const sent = trackSent();
      let resubmit: ReturnType<typeof setTimeout> | undefined;
      let clickReport = '';
      let typedReport = '';
      try {
        const scraper = createScraper({
          companyId: input.institution,
          startDate: new Date(`${input.startDate}T00:00:00`),
          combineInstallments: false,
          showBrowser: false,
          browser,
          skipCloseBrowser: true,
          defaultTimeout: 90_000,
          verbose: false,
          preparePage: async (page: unknown) => {
            sent.watch(page);
            if (input.institution === 'visaCal') checkTyping(page, 'button[type="submit"]', () => { typedReport = 'הקלדה: מה שהוקלד באתר זהה לפרטים השמורים'; });
            await watchScreen((seen, picture, first, refused) => { screen = seen; shot = picture; entry = first; rejected = !!refused; }, () => afterLogin)(page as Parameters<ReturnType<typeof watchScreen>>[0]);
          },
        });
        scraper.onProgress((_company, { type }) => {
          const step = LIBRARY_STEPS[type];
          if (step === 'login' || step === 'fetch') afterLogin = true;
          if (step === 'login' && !resubmit) resubmit = setTimeout(() => { void clickAgainIfNothingSent(sent).then((line) => { clickReport = line; }).catch(() => {}); }, 15_000);
          if (step) input.progress?.(step);
        });
        const credentials: Record<string, unknown> = { ...input.credentials };
        if (input.longTermToken) credentials.otpLongTermToken = input.longTermToken;
        credentials.otpCodeRetriever = async () => {
          const code = await input.otpCode();
          if (!code) throw new OtpNeeded('otp needed');
          return code;
        };
        const res = await scraper.scrape(credentials);
        if (!res.success) {
          const msg = String(res.errorMessage ?? res.errorType ?? 'scrape failed');
          return { ok: false, ...failure(res.errorType as string, msg, rejected), screen: [screen, typedReport, clickReport].filter(Boolean).join('\n') || undefined, shot, entry };
        }
        const accounts = ((res.accounts as Record<string, unknown>[]) ?? []).map((a) => ({
          accountNumber: String(a.accountNumber ?? ''),
          balance: typeof a.balance === 'number' ? a.balance : null,
          txns: ((a.txns as Record<string, unknown>[]) ?? []).map((t) => ({
            type: t.type as string, identifier: (t.identifier as string | number | null) ?? null, date: String(t.date), processedDate: (t.processedDate as string) ?? null,
            originalAmount: t.originalAmount as number, originalCurrency: t.originalCurrency as string, chargedAmount: t.chargedAmount as number,
            chargedCurrency: (t.chargedCurrency as string) ?? null, description: (t.description as string) ?? null, memo: (t.memo as string) ?? null,
            status: (t.status as string) ?? 'completed', installments: (t.installments as { number: number; total: number }) ?? null, category: (t.category as string) ?? null,
          })),
        }));
        return { ok: true, accounts, longTermToken: (res.persistentOtpToken as string) ?? null };
      } catch (e) {
        if (e instanceof OtpNeeded) return { ok: false, errorClass: 'otp_needed', message: 'הבנק ביקש קוד חד-פעמי' };
        const msg = (e as Error).message ?? String(e);
        return { ok: false, ...failure(undefined, msg, rejected), screen: [screen, typedReport, clickReport].filter(Boolean).join('\n') || undefined, shot, entry };
      } finally {
        clearTimeout(timer);
        clearTimeout(resubmit);
        await browser.close().catch(() => browser.process()?.kill('SIGKILL'));
      }
  }

  return {
    async run(input: DriverInput): Promise<DriverResult> {
      let step = 'browser';
      const watched: DriverInput = { ...input, progress: (s) => { step = s; input.progress?.(s); } };
      const once = async (): Promise<Attempt> => {
        step = 'browser';
        const r = await attempt(watched).catch((e: Error): Attempt => ({ ok: false, errorClass: classify(undefined, e.message), message: e.message }));
        return !r.ok && isBotBlock(r.screen) ? { ...r, errorClass: 'bot_blocked' } : r;
      };
      const beforeLogin = () => step === 'browser' || step === 'login_page';
      const done = ({ entry: _entry, ...r }: Attempt): DriverResult => r;
      let res = await once();
      if (res.ok) return res;
      if (res.errorClass !== 'bot_blocked') {
        // Nothing was sent to the bank yet (the browser or the login page failed): safe to try once more.
        if (!beforeLogin()) return done(res);
        await new Promise((r) => setTimeout(r, retryDelayMs));
        res = await once();
        if (res.ok) return res;
      }
      // Still stuck before the login, on a page that loaded: the owner may pass it by hand.
      if (!input.handoff) return done(res);
      return done(await passByHand(res, {
        stuck: (r) => !r.ok && (r.errorClass === 'bot_blocked' || (beforeLogin() && !!r.screen && r.message !== MISTYPED)),
        view: (entry, kind) => liveView(input, entry, kind).catch((e: Error): ViewResult => ({ outcome: 'error', shown: false, why: e.message.split('\n')[0]!.slice(0, 150) })),
        once,
      }));
    },
  };
}
