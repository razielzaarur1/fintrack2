/**
 * Autonomous scraping orchestration (plan §6). The browser part is a pluggable driver
 * (israeli-bank-scrapers in the worker, a fake in tests). Rules:
 *  - never wait for a human: OTP needed → mark, notify once, retry next window
 *  - circuit breaker on repeated bad credentials (prevents a bank lockout)
 *  - per-login timeout, error classes with different behaviour
 */
import type { Settings } from '@fintrack/contracts';
import { todayIn } from '@fintrack/core';
import { audit } from './audit.ts';
import { loadCatalogs } from './catalog.ts';
import type { AppContext } from './context.ts';
import { ingestLogin, type ScrapedAccount } from './ingest.ts';
import { rebuildLedger } from './ledger-service.ts';
import { enqueue } from './notify.ts';
import { computeForecast, detectAndStoreRecurring, monitorAndAlert } from './planning.ts';
import { processTransactions } from './process.ts';
import { matchPendingReceipts } from './receipts.ts';
import { runChecks } from './checks-service.ts';
import { loadSettings } from './settings.ts';
import { runHandoff, type HandoffKind, type HandoffOutcome, type HandoffView } from './handoff.ts';
import { RunProgress, type ScrapeStepKey, type StepReporter } from './scrape-progress.ts';

export type ScrapeErrorClass = 'otp_needed' | 'bad_credentials' | 'account_blocked' | 'bot_blocked' | 'site_changed' | 'timeout' | 'network' | 'error';

export interface DriverInput {
  loginId: string;
  institution: string;
  credentials: Record<string, string>;
  startDate: string;
  profileDir: string;
  longTermToken: string | null;
  /** Returns a fresh code typed by the user in the web UI, or null (→ the driver must fail with otp_needed). */
  otpCode: () => Promise<string | null>;
  timeoutMs: number;
  /** The driver reports where it is inside the bank's site. */
  progress?: (step: Extract<ScrapeStepKey, 'browser' | 'login_page' | 'login' | 'fetch'>) => void;
  /** The driver is stuck before the login: the owner passes the screen by hand in a live view. */
  handoff?: (kind: HandoffKind, view: HandoffView) => Promise<HandoffOutcome>;
}

export type DriverResult =
  | { ok: true; accounts: ScrapedAccount[]; longTermToken?: string | null; otpUsed?: boolean }
  /** `screen` describes what the bank showed. It is stored encrypted for the owner and must never be logged. */
  | { ok: false; errorClass: ScrapeErrorClass; message: string; screen?: string; /** Base64 JPEG of the failed page. */ shot?: string };

export interface ScraperDriver {
  run(input: DriverInput): Promise<DriverResult>;
}

export interface LoginRow {
  id: string;
  institution_code: string;
  display_name: string;
  credentials_enc: string;
  long_term_token_enc: string | null;
  is_active: boolean;
  interval_hours: string | null;
  consecutive_failures: number;
  stopped_reason: string | null;
  last_success_at: string | null;
  last_attempt_at: string | Date | null;
  next_run_at: string | null;
  otp_code_enc: string | null;
  otp_code_at: string | null;
  otp_notified_at: string | null;
  otp_requests: number;
  kind: string;
}

/** A wall-clock time in a time zone, as an instant. */
function zonedTime(day: string, hm: string, tz: string): number {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const [h, mi] = hm.split(':').map(Number) as [number, number];
  const wall = Date.UTC(y, m - 1, d, h, mi);
  const offset = (t: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute)) - Math.floor(t / 60_000) * 60_000;
  };
  return wall - offset(wall - offset(wall));
}

/**
 * The next scan of a twice-a-day schedule: a random moment inside the next window that has not started yet. A window
 * the scan is already in is skipped, so it never runs twice in one window.
 */
export function nextWindowRun(now: Date, tz: string, windows: { from: string; to: string }[], random: () => number = Math.random): Date {
  const sorted = [...windows].sort((a, b) => a.from.localeCompare(b.from));
  for (let back = 0; back <= 2; back++) {
    const day = todayIn(tz, new Date(now.getTime() + back * 86400_000));
    for (const w of sorted) {
      const start = zonedTime(day, w.from, tz);
      let end = zonedTime(day, w.to, tz);
      if (end <= start) end += 86400_000; // a window that ends after midnight
      if (start > now.getTime()) return new Date(start + Math.floor(random() * (end - start)));
    }
  }
  return new Date(now.getTime() + 12 * 3600_000);
}

function inAllowedHours(tz: string, from: string, to: string, now: Date): boolean {
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  return from <= to ? hm >= from && hm <= to : hm >= from || hm <= to;
}

export async function dueLogins(ctx: AppContext): Promise<LoginRow[]> {
  const s = await loadSettings(ctx.db, ctx.userId);
  if (!s.scrape.enabled || !inAllowedHours(s.general.timezone, s.scrape.allowedHours.from, s.scrape.allowedHours.to, ctx.now())) return [];
  return (await ctx.db.query<LoginRow>(
    `SELECT l.*, i.kind FROM account_logins l JOIN institutions i ON i.code = l.institution_code
     WHERE l.user_id=$1 AND l.is_active AND l.stopped_reason IS NULL AND (l.next_run_at IS NULL OR l.next_run_at <= $2)
     ORDER BY l.next_run_at NULLS FIRST`, [ctx.userId, ctx.now().toISOString()])).rows;
}

/**
 * Is there a scrape worth waking up for before the next regular check? Only one that was scheduled after the last
 * attempt ("scan now", a new code, new credentials): a login that failed without being rescheduled is not retried
 * every two seconds.
 */
export async function scrapeRequested(ctx: AppContext): Promise<boolean> {
  return (await dueLogins(ctx)).some((l) => !l.last_attempt_at || (!!l.next_run_at && new Date(l.next_run_at) > new Date(l.last_attempt_at)));
}

export interface ScrapeOutcome {
  loginId: string;
  result: 'ok' | ScrapeErrorClass;
  newCount: number;
  updatedCount: number;
  message?: string;
}

/** Run one login end-to-end: scrape → ingest → analyze → ledger → planning → checks → alerts. */
export async function scrapeLogin(ctx: AppContext, login: LoginRow, driver: ScraperDriver, decryptCredentials: (sealed: string) => Record<string, string>, profileRoot: string): Promise<ScrapeOutcome> {
  const s = await loadSettings(ctx.db, ctx.userId);
  const now = ctx.now();
  const run = (await ctx.db.query<{ id: number }>('INSERT INTO scrape_runs(login_id) VALUES ($1) RETURNING id', [login.id])).rows[0]!.id;
  await ctx.db.query('UPDATE account_logins SET last_attempt_at=now() WHERE id=$1', [login.id]);
  const firstRun = !login.last_success_at;
  // A requested backfill ("pull history again") wins; otherwise first run = N months, later runs = since last success.
  const backfill = (login as { backfill_months?: number | null }).backfill_months ?? null;
  // Where a regular run would start. Older rows that turn up now (a first run, a history pull) are history, not news.
  const regularStart = firstRun ? null : new Date(new Date(login.last_success_at!).getTime() - s.scrape.overlapDays * 86400_000).toISOString().slice(0, 10);
  const start = new Date(backfill ? now.getTime() - backfill * 30.44 * 86400_000 : firstRun ? now.getTime() - s.scrape.firstScrapeMonthsBack * 30.44 * 86400_000 : new Date(login.last_success_at!).getTime() - s.scrape.overlapDays * 86400_000);
  const intervalH = Number(login.interval_hours ?? s.scrape.intervalHours[login.kind === 'credit_card' ? 'credit_card' : 'bank']);
  const jitter = Math.floor(Math.random() * (s.scrape.jitterMinutes + 1));
  const next = (h: number) => new Date(now.getTime() + h * 3600_000 + jitter * 60_000).toISOString();
  // The regular next scan. A login with its own interval keeps it.
  const twice = s.scrape.schedule === 'twice_daily' && login.interval_hours === null;
  const regular = () => (twice ? nextWindowRun(now, s.general.timezone, [s.scrape.morning, s.scrape.evening]).toISOString() : next(intervalH));

  let otpUsed = false;
  const otpCode = async () => {
    const r = (await ctx.db.query<{ otp_code_enc: string | null; otp_code_at: string | null }>('SELECT otp_code_enc, otp_code_at FROM account_logins WHERE id=$1', [login.id])).rows[0];
    if (!r?.otp_code_enc || !r.otp_code_at || now.getTime() - new Date(r.otp_code_at).getTime() > 10 * 60_000) return null;
    await ctx.db.query('UPDATE account_logins SET otp_code_enc=NULL WHERE id=$1', [login.id]); // single use
    otpUsed = true;
    return ctx.cipher.decrypt(r.otp_code_enc);
  };

  const progress = new RunProgress(ctx, run);
  let asked = false; // the owner was shown the screen that blocks the scrape
  let res: DriverResult;
  try {
    progress.start('credentials');
    const credentials = decryptCredentials(login.credentials_enc);
    progress.done('credentials');
    res = await driver.run({
      loginId: login.id, institution: login.institution_code, credentials,
      startDate: start.toISOString().slice(0, 10), profileDir: `${profileRoot}/${login.id}`,
      longTermToken: login.long_term_token_enc ? ctx.cipher.decrypt(login.long_term_token_enc) : null,
      otpCode, timeoutMs: s.scrape.timeoutMinutes * 60_000,
      progress: (step) => progress.start(step),
      handoff: async (kind, view) => {
        // Kinds and outcomes only: what the page showed stays in the encrypted failure details.
        ctx.log.info({ login: login.id, kind }, 'live view opened');
        const outcome = await runHandoff(ctx, { loginId: login.id, kind, view, onShown: () => { asked = true; } });
        ctx.log.info({ login: login.id, kind, outcome, shownToOwner: asked }, 'live view finished');
        return outcome;
      },
    });
  } catch (e) {
    res = { ok: false, errorClass: 'error', message: (e as Error).message };
  }

  // One incident = everything since the last success. It gets one failure message, whatever fails after that.
  const incident = login.last_success_at ? new Date(login.last_success_at).toISOString() : 'never';

  if (!res.ok) {
    const failedStep = progress.current();
    progress.fail(STOPPED_HE[res.errorClass]);
    await progress.flush();
    const failures = login.consecutive_failures + 1;
    let stopped: string | null = null;
    let nextRun = next(Math.min(intervalH, 2));
    if (res.errorClass === 'bad_credentials' && failures >= s.scrape.failuresBeforeStop) stopped = 'bad_credentials';
    // Blocked as a robot: no try soon after, it makes the block worse. Twice a day: the next window, with a new live view.
    if (res.errorClass === 'bot_blocked') nextRun = twice ? regular() : next(24);
    if (res.errorClass === 'account_blocked') stopped = 'account_blocked';
    if (res.errorClass === 'otp_needed') {
      nextRun = regular();
      await ctx.db.query(`UPDATE account_logins SET otp_pending_since = COALESCE(otp_pending_since, now()), otp_requests = otp_requests + 1,
        otp_status = CASE WHEN otp_status IN ('unknown','never') THEN 'sometimes' ELSE otp_status END WHERE id=$1`, [login.id]);
      if (login.otp_requests + 1 > s.scrape.maxOtpRetries) stopped = 'otp_required';
      if (s.scrape.otpBehavior === 'notify_once' && !login.otp_notified_at) {
        await enqueue(ctx.db, ctx.userId, s, { type: 'otp_needed', dedupeKey: `otp:${login.id}:${todayIn(s.general.timezone, now)}`, title: 'נדרש קוד אימות', body: `"${login.display_name}" ביקש קוד חד-פעמי. הסריקה לא מחכה – כשתקבל קוד, הזן אותו באתר (חשבונות ← ${login.display_name}) והסריקה הבאה תשתמש בו.`, critical: true,
          ref: { loginId: login.id }, facts: { at: now.toISOString() } }, now);
        await ctx.db.query('UPDATE account_logins SET otp_notified_at=now() WHERE id=$1', [login.id]);
      }
    }
    await ctx.db.query('UPDATE account_logins SET consecutive_failures=$2, last_error_class=$3, stopped_reason=$4, next_run_at=$5 WHERE id=$1', [login.id, res.errorClass === 'otp_needed' ? login.consecutive_failures : failures, res.errorClass, stopped, nextRun]);
    await ctx.db.query('UPDATE scrape_runs SET finished_at=now(), result=$2, error_enc=$3, shot_enc=$4 WHERE id=$1', [run, res.errorClass,
      // First line: the error. The lines after it: what the page showed.
      ctx.cipher.encrypt([res.message.replace(/\s+/g, ' ').slice(0, 800), res.screen?.slice(0, 3800)].filter(Boolean).join('\n')), res.shot ? ctx.cipher.encrypt(res.shot) : null]);
    await audit(ctx.db, ctx.userId, { actor: 'worker', action: 'scrape_failed', entity: 'login', entityId: login.id, after: { errorClass: res.errorClass, stopped } });
    if (stopped || res.errorClass !== 'otp_needed') {
      // Blocked as a robot and the owner was not asked to pass it: they hear about it every time, or they would wait
      // for a request that never comes. The next try is a day later, so this is not a stream of messages.
      const notAsked = res.errorClass === 'bot_blocked' && !asked;
      await enqueue(ctx.db, ctx.userId, s, {
        type: 'scrape_failed', dedupeKey: stopped ? `scrape_stopped:${login.id}:${now.toISOString()}` : notAsked ? `scrape_blocked:${login.id}:${run}` : `scrape_failed:${login.id}:${incident}`, critical: !!stopped,
        ref: { loginId: login.id }, facts: { runId: run, incident, at: now.toISOString(), errorClass: res.errorClass, stopped, step: failedStep, failures, nextRun, notAsked },
        title: stopped ? 'הסריקה הופסקה' : 'סריקה נכשלה',
        body: stopped === 'bad_credentials' ? `"${login.display_name}": סיסמה שגויה ${failures} פעמים ברצף. הסריקה הופסקה כדי למנוע נעילה בבנק. עדכן את הפרטים באתר.`
          : stopped === 'otp_required' ? `"${login.display_name}" מבקש קוד אימות בכל פעם. הסריקה הופסקה עד שתזין קוד באתר.`
          : `"${login.display_name}": ${({ bot_blocked: 'האתר זיהה את הסורק כרובוט והציג אימות אנושי', site_changed: 'המסך הצפוי לא הופיע (הודעה מהבנק, או שהאתר השתנה). הפרטים באתר, במסך החשבונות', timeout: 'פג הזמן', network: 'בעיית רשת', bad_credentials: 'פרטי התחברות שגויים', account_blocked: 'החשבון חסום', error: 'שגיאה', otp_needed: '' } as Record<string, string>)[res.errorClass]}. ניסיון חוזר אוטומטי.`,
      }, now);
    }
    return { loginId: login.id, result: res.errorClass, newCount: 0, updatedCount: 0, message: res.message.split('\n')[0] };
  }

  const fetched = res.accounts.reduce((n, a) => n + a.txns.length, 0);
  progress.done('fetch', `${res.accounts.length} חשבונות, ${fetched} תנועות התקבלו`);
  progress.start('save');
  let ing: Awaited<ReturnType<typeof ingestLogin>>;
  try {
    const lex = (await loadCatalogs(ctx.db, ctx.userId)).lexicon;
    ing = await ingestLogin(ctx, login.id, res.accounts, lex);
  } catch (e) {
    progress.fail('שמירת התנועות נכשלה');
    await progress.flush();
    // Without a new time for the next run, the worker would log in to the bank again every minute.
    await ctx.db.query(`UPDATE account_logins SET consecutive_failures=consecutive_failures+1, last_error_class='error', next_run_at=$2 WHERE id=$1`, [login.id, next(Math.min(intervalH, 2))]);
    await ctx.db.query(`UPDATE scrape_runs SET finished_at=now(), result='error', error_enc=$2 WHERE id=$1`, [run, ctx.cipher.encrypt(`שמירת התנועות נכשלה: ${(e as Error).message}`.replace(/\s+/g, ' ').slice(0, 800))]);
    throw e;
  }
  progress.done('save', `${ing.newCount} חדשות, ${ing.updatedCount} עודכנו`);
  const otpStatus = otpUsed ? 'sometimes' : null;
  await ctx.db.query(
    `UPDATE account_logins SET consecutive_failures=0, last_error_class=NULL, last_success_at=now(), next_run_at=$2, backfill_months=NULL, otp_pending_since=NULL, otp_notified_at=NULL, otp_requests=0,
       otp_status = CASE WHEN $3::text IS NOT NULL THEN $3 WHEN otp_status='unknown' THEN 'never' ELSE otp_status END,
       long_term_token_enc = COALESCE($4, long_term_token_enc) WHERE id=$1`,
    [login.id, regular(), otpStatus, res.longTermToken ? ctx.cipher.encrypt(res.longTermToken) : null]);
  // "Works again" only after a failure message actually arrived.
  const told = (await ctx.db.query(
    `SELECT 1 FROM notifications_outbox WHERE user_id=$1 AND type='scrape_failed' AND sent_at IS NOT NULL AND error IS NULL AND payload->'ref'->>'loginId'=$2 AND payload->'facts'->>'incident'=$3 LIMIT 1`,
    [ctx.userId, login.id, incident])).rowCount;
  if (told) {
    await enqueue(ctx.db, ctx.userId, s, { type: 'scrape_failed', dedupeKey: `scrape_recovered:${login.id}:${incident}`, title: 'הסריקה חזרה לעבוד', body: `"${login.display_name}": הסריקה חזרה לעבוד.`,
      ref: { loginId: login.id }, facts: { recovered: true, at: now.toISOString(), newCount: ing.newCount, updatedCount: ing.updatedCount } }, now);
  }
  // The run counts as finished only after the processing, so the screen follows it to the end.
  try {
    const history = regularStart === null ? ing.changedTxnIds : backfill ? (await ctx.db.query<{ id: string }>(
      'SELECT id FROM transactions WHERE id = ANY($1::uuid[]) AND txn_date < $2', [ing.changedTxnIds, regularStart])).rows.map((r) => r.id) : [];
    await afterDataChange(ctx, ing.changedTxnIds, progress, history);
  } catch (e) {
    progress.fail('העיבוד נכשל. התנועות עצמן נשמרו');
    throw e;
  } finally {
    await progress.flush();
    await ctx.db.query('UPDATE scrape_runs SET finished_at=now(), result=$2, new_count=$3, updated_count=$4 WHERE id=$1', [run, 'ok', ing.newCount, ing.updatedCount]);
  }
  return { loginId: login.id, result: 'ok', newCount: ing.newCount, updatedCount: ing.updatedCount };
}

const STOPPED_HE: Record<ScrapeErrorClass, string> = {
  otp_needed: 'הבנק ביקש קוד חד-פעמי', bad_credentials: 'פרטי ההתחברות נדחו', account_blocked: 'החשבון חסום', bot_blocked: 'האתר חסם כרובוט', site_changed: 'המסך הצפוי לא הופיע',
  timeout: 'פג הזמן', network: 'בעיית רשת', error: 'שגיאה',
};

/** Everything that must run after transactions changed (scrape, CSV import, manual entry). */
export async function afterDataChange(ctx: AppContext, changedIds: string[], progress?: StepReporter, history: string[] = []): Promise<void> {
  const s = await loadSettings(ctx.db, ctx.userId);
  // No message about history, to the owner or to an additional user. Recorded first, so nothing sends them later.
  await holdBackNotices(ctx, history);
  const quiet = new Set(history);
  changedIds = changedIds.filter((id) => !quiet.has(id));
  try {
    await analyze(ctx, s, changedIds, progress);
  } catch (e) {
    // The transactions are saved: their messages go out even if working on them failed.
    await notifyNewTransactions(ctx, changedIds).catch((n: Error) => ctx.log.warn({ err: n.message }, 'queueing new transaction messages failed'));
    throw e;
  }
  // Before the messages go out, so that a "new transaction" message can say its receipt is already here.
  await matchPendingReceipts(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'matching receipts failed'));
  if (changedIds.length) {
    progress?.start('notify');
    await notifyNewTransactions(ctx, changedIds);
    progress?.done('notify');
  }
}

async function analyze(ctx: AppContext, s: Settings, changedIds: string[], progress?: StepReporter): Promise<void> {
  progress?.start('classify');
  const p = await processTransactions(ctx, changedIds);
  progress?.done('classify', `${p.classified} סווגו (${p.changed} השתנו), ${p.links.linked} קישורים חדשים`);
  // Gemini is asked by the API (see ai-review.ts): this process cannot reach it.
  if (!p.needsAi.length) progress?.skip('ai', 'לא נדרש');
  else if (!s.ai.enabled) progress?.skip('ai', 'ה-AI כבוי בהגדרות');
  else if (!s.classify.aiForLeftovers) progress?.skip('ai', 'כבוי בהגדרות הסיווג');
  else {
    progress?.start('ai');
    progress?.done('ai', `${p.needsAi.length} תנועות לא ודאיות. הן נשלחות ל-Gemini אחרי הסריקה`);
  }
  progress?.start('ledger');
  await rebuildLedger(ctx);
  progress?.start('planning');
  await monitorAndAlert(ctx);
  await detectAndStoreRecurring(ctx);
  await computeForecast(ctx, { alert: true });
  progress?.start('checks');
  await runChecks(ctx);
  progress?.done('checks');
}

/**
 * New rows that get no message: a row in the queue that never goes out. The safety net and the messages to the
 * additional users both skip a transaction that has one.
 */
async function holdBackNotices(ctx: AppContext, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await ctx.db.query(
    `INSERT INTO notifications_outbox(user_id, type, channel, dedupe_key, payload, scheduled_for, muted_at)
     SELECT $1, 'new_transaction', 'telegram', 'new_tx:' || t.id::text, jsonb_build_object('type', 'new_transaction', 'dedupeKey', 'new_tx:' || t.id::text, 'title', '', 'body', '', 'facts', jsonb_build_object('history', true)), now(), now()
     FROM transactions t WHERE t.id = ANY($2::uuid[]) AND t.created_at > now() - interval '1 day'
     ON CONFLICT (dedupe_key) DO NOTHING`, [ctx.userId, ids]);
}

/** One message for each new transaction. */
async function notifyNewTransactions(ctx: AppContext, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const s = await loadSettings(ctx.db, ctx.userId);
  const rows = (await ctx.db.query<{ id: string; amount: string; currency: string; installment_number: number | null; installment_total: number | null }>(
    `SELECT id, amount, currency, installment_number, installment_total FROM transactions WHERE id = ANY($1::uuid[]) AND created_at > now() - interval '1 day' ORDER BY txn_date, created_at`, [ids])).rows;
  const outcome: Record<string, number> = {};
  for (const r of rows) {
    const amt = Number(r.amount);
    const sym = r.currency.trim() === 'ILS' ? '₪' : `${r.currency.trim()} `;
    const result = await enqueue(ctx.db, ctx.userId, s, {
      type: 'new_transaction', dedupeKey: `new_tx:${r.id}`, title: amt < 0 ? 'חיוב חדש' : 'זיכוי חדש',
      body: `${sym}${Math.abs(amt)}${r.installment_total ? ` (תשלום ${r.installment_number}/${r.installment_total})` : ''}`,
      magnitude: Math.abs(Math.round(amt * 100)), ref: { txnIds: [r.id] }, facts: { queuedAt: ctx.now().toISOString() }, data: { txnId: r.id }, buttons: [{ label: 'פתח', action: 'open_tma', payload: { txnId: r.id } }],
    }, ctx.now());
    outcome[result] = (outcome[result] ?? 0) + 1;
  }
  if (rows.length) ctx.log.info({ new: rows.length, ...outcome }, 'new transaction messages');
}

/**
 * A safety net, run by the API: a transaction of the last day that never got its message queued (the processing
 * failed, or a service restarted in the middle) gets one now.
 */
export async function queueMissedTransactionNotices(ctx: AppContext): Promise<number> {
  const s = await loadSettings(ctx.db, ctx.userId);
  const rule = s.notifications.rules.new_transaction;
  if (rule && (!rule.enabled || rule.channel === 'none')) return 0;
  const ids = (await ctx.db.query<{ id: string }>(
    `SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE a.user_id=$1 AND t.status <> 'voided' AND t.created_at > now() - interval '1 day' AND t.created_at < now() - interval '15 minutes'
       AND NOT EXISTS (SELECT 1 FROM notifications_outbox o WHERE o.dedupe_key = 'new_tx:' || t.id::text)`, [ctx.userId])).rows.map((r) => r.id);
  if (ids.length) await notifyNewTransactions(ctx, ids);
  return ids.length;
}

/** Called by the web UI: store a one-time OTP code for the next scrape and schedule it now. */
export async function submitOtp(ctx: AppContext, loginId: string, code: string): Promise<void> {
  if (!/^[0-9A-Za-z]{4,10}$/.test(code.trim())) throw new Error('קוד לא תקין');
  await ctx.db.query(`UPDATE account_logins SET otp_code_enc=$2, otp_code_at=now(), stopped_reason = CASE WHEN stopped_reason='otp_required' THEN NULL ELSE stopped_reason END, next_run_at=now() WHERE id=$1 AND user_id=$3`,
    [loginId, ctx.cipher.encrypt(code.trim()), ctx.userId]);
  await audit(ctx.db, ctx.userId, { actor: 'web', action: 'submit_otp', entity: 'login', entityId: loginId });
}
