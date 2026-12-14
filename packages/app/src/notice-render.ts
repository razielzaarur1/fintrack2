/**
 * Turns a queued notice into the message that is sent, at the moment of sending:
 * - one layout for every type: icon + title, then lines that each start with a Hebrew label (keeps the text
 *   right-to-left even when a business name is in English);
 * - business names are decrypted only here; the queue keeps ids and numbers;
 * - never a balance or a credit limit (the owner's choice): a forecast says only how much is missing, so the
 *   message is built from structured facts and not from the text the website shows;
 * - a notice that stopped being true while it waited is skipped.
 * Security alerts keep their own deliberately loud wording.
 */
import { addDays, diffDays, formatDay, formatIls, toAgorot, todayIn } from '@fintrack/core';
import type { NotificationType } from '@fintrack/contracts';
import { aiAnswerPending } from './ai-review.ts';
import type { AppContext } from './context.ts';
import { loadCatalogs } from './catalog.ts';
import type { Notice } from './notify.ts';
import { loadSettings } from './settings.ts';

export interface RenderedNotice { title: string; lines: string[]; photo?: Buffer }
/** `defer`: not ready yet, try again in a minute. */
export type RenderResult = RenderedNotice | { skip: string } | { defer: true };
/** How long a "new transaction" message may wait for Gemini's answer. */
const AI_WAIT_MINUTES = 10;

export const FORECAST_TYPES: ReadonlySet<string> = new Set(['card_over_balance', 'forecast_negative', 'forecast_over_limit', 'low_balance']);

const URGENT = '🔴', CHECK = '🟠', INFO = '🔵', OK = '✅';

export const STEP_HE: Record<string, string> = {
  credentials: 'חילוץ פרטי ההתחברות', browser: 'פתיחת הדפדפן', login_page: 'טעינת דף ההתחברות', login: 'התחברות', fetch: 'חילוץ התנועות',
  save: 'שמירת התנועות', classify: 'סיווג וקישור', ai: 'סיווג ב-AI', ledger: 'עדכון הסטטיסטיקה', planning: 'תחזית וקבועים', checks: 'בדיקות', notify: 'התראות',
};
const REASON_HE: Record<string, string> = {
  bot_blocked: 'האתר זיהה את הסורק כרובוט והציג אימות אנושי (CAPTCHA)',
  site_changed: 'המסך הצפוי לא הופיע (הודעה מהבנק, או שהאתר השתנה)', timeout: 'פג הזמן', network: 'בעיית רשת',
  bad_credentials: 'פרטי ההתחברות נדחו', account_blocked: 'החשבון חסום', otp_needed: 'הבנק ביקש קוד חד-פעמי', error: 'שגיאה',
};

const money = (agorot: unknown): string => formatIls(Math.abs(Number(agorot)));
const join = (lines: (string | null | undefined | false)[]): string[] => lines.filter((l): l is string => !!l);

function when(iso: string | Date | null | undefined, tz: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return `${formatDay(todayIn(tz, d))} בשעה ${hm}`;
}

function inDays(date: string, today: string): string {
  const n = diffDays(date, today);
  return n <= 0 ? 'היום' : n === 1 ? 'מחר' : `בעוד ${n} ימים`;
}

export interface TxnRow {
  id: string; amount: string; currency: string; original_amount: string | null; original_currency: string | null;
  txn_date: string; posted_date: string | null; status: string; category_id: string | null; category_source: string; category_confidence: string | null; installment_number: number | null;
  installment_total: number | null; merchant_enc: string | null; description_enc: string | null; account: string;
}

export async function txns(ctx: AppContext, ids: string[]): Promise<TxnRow[]> {
  if (!ids.length) return [];
  return (await ctx.db.query<TxnRow>(
    `SELECT t.id, t.amount::text, t.currency, t.original_amount::text, t.original_currency, t.txn_date::text, t.posted_date::text, t.status, t.category_id, t.category_source, t.category_confidence::text,
            t.installment_number, t.installment_total, t.merchant_enc, t.description_enc, a.display_name AS account
     FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.user_id=$1 AND t.id = ANY($2::uuid[]) ORDER BY t.txn_date DESC`, [ctx.userId, ids])).rows;
}

export const merchantOf = (ctx: AppContext, t: TxnRow): string => ctx.cipher.decrypt(t.merchant_enc) || ctx.cipher.decrypt(t.description_enc) || 'ללא שם';
export const signed = (t: { amount: string; currency: string }): string => {
  const a = toAgorot(t.amount);
  const cur = t.currency.trim();
  return cur === 'ILS' ? formatIls(a) : `${a < 0 ? '−' : ''}${(Math.abs(a) / 100).toLocaleString('en-US')} ${cur}`;
};

async function accountName(ctx: AppContext, id: string | undefined | null): Promise<string | null> {
  if (!id) return null;
  return (await ctx.db.query<{ display_name: string }>('SELECT display_name FROM accounts WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0]?.display_name ?? null;
}

interface Item { name: string; account: string | null; status: string; amountTypical: number; lastSeen: string | null }

/** A recurring charge or an expected income. */
async function recurringItem(ctx: AppContext, id: string): Promise<Item | null> {
  for (const table of ['recurring_items', 'expected_income'] as const) {
    const r = (await ctx.db.query<{ display_name_enc: string | null; account: string | null; status: string; amount_typical: string; last_seen_date: string | null }>(
      `SELECT x.display_name_enc, a.display_name AS account, x.status, x.amount_typical::text, x.last_seen_date::text FROM ${table} x LEFT JOIN accounts a ON a.id = x.account_id WHERE x.id=$1 AND x.user_id=$2`, [id, ctx.userId])).rows[0];
    if (r) return { name: ctx.cipher.decrypt(r.display_name_enc) ?? 'ללא שם', account: r.account, status: r.status, amountTypical: toAgorot(r.amount_typical), lastSeen: r.last_seen_date };
  }
  return null;
}

type Facts = Record<string, unknown>;
interface Env { ctx: AppContext; n: Notice; facts: Facts; today: string; tz: string }

async function newTransaction({ ctx, n, facts }: Env): Promise<RenderResult> {
  if (facts.more !== undefined) return { title: `${INFO} עוד תנועות חדשות`, lines: [`מספר התנועות הנוספות: ${Number(facts.more)}`] };
  const t = (await txns(ctx, n.ref?.txnIds?.slice(0, 1) ?? []))[0];
  // Also one that was cancelled since: every transaction that came in is reported.
  if (!t) return { skip: 'התנועה נמחקה' };
  const deadline = Date.parse(String(facts.queuedAt ?? '')) + AI_WAIT_MINUTES * 60_000;
  if (ctx.now().getTime() < deadline && await aiAnswerPending(ctx, t.id, new Date(deadline))) return { defer: true };
  const cat = await loadCatalogs(ctx.db, ctx.userId);
  const c = t.category_id && t.category_source !== 'default' ? cat.categories.get(t.category_id) : undefined;
  const sure = t.category_confidence === null ? null : Math.round(Number(t.category_confidence) * 100);
  const parent = c?.parentId ? cat.categories.get(c.parentId) : undefined;
  const foreign = t.original_currency && t.original_amount && t.original_currency.trim() !== t.currency.trim()
    ? ` (במקור ${Math.abs(Number(t.original_amount)).toLocaleString('en-US')} ${t.original_currency.trim()})` : '';
  const invoice = (await ctx.db.query('SELECT 1 FROM receipts WHERE txn_id=$1 AND user_id=$2 LIMIT 1', [t.id, ctx.userId])).rowCount;
  return {
    title: `${INFO} ${toAgorot(t.amount) < 0 ? 'חיוב חדש' : 'זיכוי חדש'}`,
    lines: join([
      `עסק: ${merchantOf(ctx, t)}`,
      `סכום: ${signed(t)}${foreign}`,
      `תאריך העסקה: ${formatDay(t.txn_date)}`,
      t.posted_date && t.posted_date !== t.txn_date && `תאריך החיוב: ${formatDay(t.posted_date)}`,
      `חשבון: ${t.account}`,
      `קטגוריה: ${c ? `${parent ? `${parent.name} › ${c.name}` : c.name}${sure === null ? '' : ` (ודאות ${sure}%)`}` : 'לא סווגה'}`,
      Number(t.installment_total) > 1 && `תשלום: ${t.installment_number} מתוך ${t.installment_total}`,
      !!invoice && 'חשבונית: צורפה',
    ]),
  };
}

async function recurring({ ctx, n, facts, today }: Env, type: NotificationType): Promise<RenderResult> {
  const id = n.ref?.recurringId;
  const item = id ? await recurringItem(ctx, id) : null;
  if (!item) return { skip: 'הפריט נמחק' };
  if (item.status === 'ignored' || item.status === 'muted') return { skip: 'הפריט סומן כלא רלוונטי' };
  if (item.status === 'ended' && type !== 'recurring_price_up') return { skip: 'הפריט סומן כהסתיים' };
  const t = (await txns(ctx, n.ref?.txnIds?.slice(0, 1) ?? []))[0];
  const head = [`שם: ${item.name}`, item.account && `חשבון: ${item.account}`];
  const charged = t && `${type === 'salary_amount_off' ? 'תאריך ההפקדה' : 'תאריך החיוב'}: ${formatDay(t.txn_date)}`;

  if (type === 'recurring_new') {
    return {
      title: `${INFO} זוהה חיוב קבוע חדש`,
      lines: join([...head, `סכום: ${money(facts.amount)}`, `יום בחודש: בסביבות ה-${Number(facts.day)}`, !!facts.explanation && `איך זוהה: ${String(facts.explanation)}`,
        'מה לעשות: לאשר, או לסמן שזה לא חיוב קבוע.']),
    };
  }
  if (type === 'recurring_price_up') {
    const from = Number(facts.from), to = Number(facts.to);
    const pct = from ? Math.round(((to - from) / from) * 100) : null;
    return {
      title: `${CHECK} חיוב קבוע עלה במחיר`,
      lines: join([...head, `היה: ${money(from)} · עכשיו: ${money(to)} (תוספת ${money(to - from)}${pct ? `, ${pct}%` : ''})`, `בשנה: עוד ${money((to - from) * 12)}`, charged,
        'מה לעשות: לבדוק אם השינוי צפוי.']),
    };
  }
  if (type === 'recurring_amount_off' || type === 'salary_amount_off') {
    const amount = Number(facts.amount), typical = Number(facts.typical);
    return {
      title: `${CHECK} ${type === 'salary_amount_off' ? 'משכורת בסכום חריג' : 'סכום חריג בחיוב קבוע'}`,
      lines: join([...head, `${type === 'salary_amount_off' ? 'נכנס' : 'ירד'}: ${money(amount)}`, `בדרך כלל: ${money(typical)}`,
        `הפרש: ${money(amount - typical)} ${amount > typical ? 'יותר' : 'פחות'} מהרגיל`, charged]),
    };
  }
  if (type === 'recurring_missing' || type === 'salary_missing') {
    const expected = String(facts.expected ?? '');
    if (item.lastSeen && item.lastSeen.slice(0, 7) === expected.slice(0, 7)) return { skip: 'התנועה כבר הגיעה' };
    const salary = type === 'salary_missing';
    return {
      title: salary ? `${URGENT} המשכורת לא נכנסה` : `${CHECK} חיוב קבוע לא ירד`,
      lines: join([...head, expected && `צפוי בסביבות: ${formatDay(expected)} (${Math.max(0, diffDays(today, expected))} ימים עברו)`, `סכום רגיל: ${money(facts.typical)}`,
        item.lastSeen && `נראה לאחרונה: ${formatDay(item.lastSeen)}`,
        salary ? 'מה לעשות: לבדוק בבנק או מול המעסיק.' : 'מה לעשות: לבדוק אם החיוב נדחה או בוטל.']),
    };
  }
  const lastSeen = String(facts.lastSeen ?? '');
  return {
    title: `${INFO} חיוב קבוע אולי הסתיים`,
    lines: join([...head, lastSeen && `לא הופיע מאז: ${formatDay(lastSeen)}`, `סכום רגיל: ${money(item.amountTypical)}`, 'מה לעשות: אם בוטל, לסמן "הסתיים".']),
  };
}

interface ForecastExtra { incomeAfter?: { date: string; label: string }[]; causes?: { date: string; label: string }[] }

async function forecast({ ctx, n, facts, today }: Env, type: NotificationType): Promise<RenderResult> {
  const date = String(facts.date);
  if (date < today) return { skip: 'תאריך התחזית עבר' };
  const extra: ForecastExtra = (typeof facts.enc === 'string' ? ctx.cipher.decryptJson<ForecastExtra>(facts.enc) : null) ?? {};
  const account = await accountName(ctx, n.ref?.accountId);
  const previous = facts.previous === undefined ? null : `הוחמר: קודם היה חסר ${money(facts.previous)}`;
  const stale = facts.stale ? 'שים לב: החישוב מבוסס על הסריקה האחרונה ולא על היום.' : null;

  if (type === 'card_over_balance') {
    const card = await accountName(ctx, n.ref?.cardAccountId);
    return {
      title: `${URGENT} חיוב אשראי גדול מהכסף הצפוי בחשבון`,
      lines: join([card && `כרטיס: ${card}`, account && `משולם מחשבון: ${account}`, `תאריך החיוב: ${formatDay(date)} (${inDays(date, today)})`,
        `חסרים לכיסוי: ${money(facts.shortfall)}`, previous,
        ...(extra.incomeAfter ?? []).slice(0, 3).map((x) => `הכנסה שנכנסת רק אחרי החיוב: ${x.label}, ${formatDay(x.date)}`),
        stale, 'מה לעשות: להעביר כסף לחשבון לפני תאריך החיוב.']),
    };
  }
  const kind = String(facts.kind);
  const title = type === 'forecast_over_limit' ? `${URGENT} צפי לחריגה ממסגרת` : kind === 'threshold' ? `${CHECK} צפי ליתרה מתחת לסף שהגדרת` : `${CHECK} צפי למינוס`;
  const missing = kind === 'limit' ? 'כדי לא לחרוג מהמסגרת' : kind === 'threshold' ? 'כדי להישאר מעל הסף שהגדרת' : 'כדי לא לרדת למינוס';
  return {
    title,
    lines: join([account && `חשבון: ${account}`, `מתי: ${formatDay(date)} (${inDays(date, today)})`, `חסרים ${missing}: ${money(facts.shortfall)}`, previous,
      // No amounts here: together with the shortfall they would add up to the balance.
      ...(extra.causes ?? []).slice(-5).map((c) => `חיוב בדרך: ${c.label} · ${formatDay(c.date)}`),
      stale]),
  };
}

async function finding({ ctx, n, facts }: Env): Promise<RenderResult> {
  const key = n.ref?.findingKey;
  if (key) {
    const f = (await ctx.db.query<{ status: string }>('SELECT status FROM findings WHERE user_id=$1 AND dedupe_key=$2', [ctx.userId, key])).rows[0];
    if (!f || f.status !== 'open') return { skip: 'הממצא כבר טופל' };
  }
  const icon = facts.severity === 'critical' ? URGENT : CHECK;
  const rows = await txns(ctx, n.ref?.txnIds ?? []);
  const total = Math.max(rows.length, Number(facts.count ?? 0));
  const list = rows.slice(0, 5).map((t) => `תנועה: ${merchantOf(ctx, t)} · ${signed(t)} · ${formatDay(t.txn_date)} · ${t.account}`);
  let explanation: (string | null)[];
  if (facts.checkKey === 'balance_continuity') {
    // The website shows both balances. The message says only how far off they are.
    const account = await accountName(ctx, n.ref?.accountId);
    explanation = [account && `חשבון: ${account}`, `פער: ${money(facts.gap)}`,
      facts.from && facts.to ? `בין התאריכים: ${formatDay(String(facts.from))} עד ${formatDay(String(facts.to))}` : null, 'הסבר: ייתכן שחסרות תנועות.'];
  } else {
    explanation = [`הסבר: ${n.body}`];
  }
  return {
    title: `${icon} ${n.title}`,
    lines: join([...list, total > list.length && list.length > 0 && `ועוד תנועות: ${total - list.length}`, ...explanation, !!facts.action && `פעולה מוצעת: ${String(facts.action)}`]),
  };
}

async function scrape({ ctx, n, facts, tz }: Env): Promise<RenderResult> {
  const login = (await ctx.db.query<{ display_name: string; last_success_at: string | Date | null; stopped_reason: string | null }>(
    'SELECT display_name, last_success_at, stopped_reason FROM account_logins WHERE id=$1 AND user_id=$2', [n.ref?.loginId ?? null, ctx.userId])).rows[0];
  if (!login) return { skip: 'החיבור נמחק' };
  const name = `בנק או חברת אשראי: ${login.display_name}`;
  if (facts.recovered) {
    return {
      title: `${OK} הסריקה חזרה לעבוד`,
      lines: join([name, `מתי: ${when(String(facts.at), tz) ?? ''}`, `תנועות חדשות: ${Number(facts.newCount)} · עודכנו: ${Number(facts.updatedCount)}`]),
    };
  }
  const attempted = Date.parse(String(facts.at));
  if (login.last_success_at && new Date(login.last_success_at).getTime() > attempted) return { skip: 'הסריקה כבר הצליחה' };
  const stopped = (facts.stopped as string | null) ?? null;
  const shot = facts.runId ? (await ctx.db.query<{ shot_enc: string | null }>('SELECT shot_enc FROM scrape_runs WHERE id=$1 AND login_id=$2', [facts.runId, n.ref?.loginId ?? null])).rows[0]?.shot_enc : null;
  const errorClass = String(facts.errorClass);
  const todo = stopped === 'bad_credentials' ? 'לעדכן את שם המשתמש והסיסמה באתר. עד אז לא תהיה סריקה, כדי שהבנק לא ינעל את החשבון.'
    : stopped === 'otp_required' ? 'להזין קוד אימות באתר. עד אז לא תהיה סריקה.'
    : stopped === 'account_blocked' ? 'לשחרר את החשבון מול הבנק, ואז להפעיל את הסריקה מחדש באתר.'
    : facts.notAsked ? 'מסך האימות הידני לא נפתח הפעם. כשהטלפון לידך, ללחוץ פעם אחת על "סרוק עכשיו" במסך החשבונות. בלי זה הניסיון הבא רק בעוד יממה.'
    : errorClass === 'bot_blocked' ? 'לפתוח את אתר החברה מהרשת בבית, ואם מופיע אימות, לפתור אותו. הניסיון הבא רק בעוד יממה.'
    : errorClass === 'site_changed' ? 'לפתוח את החשבון באתר ולראות מה הבנק הציג. אם יש הודעה מהבנק, לאשר אותה באתר הבנק.'
    : errorClass === 'bad_credentials' ? 'לבדוק את פרטי ההתחברות. כישלונות חוזרים יעצרו את הסריקה.'
    : 'כרגע אין צורך בפעולה, יהיה ניסיון נוסף.';
  return {
    ...(shot ? { photo: Buffer.from(ctx.cipher.decrypt(shot)!, 'base64') } : {}),
    title: stopped ? `${URGENT} הסריקה הופסקה` : `${CHECK} הסריקה נכשלה`,
    lines: join([
      name,
      `מתי: ${when(String(facts.at), tz) ?? ''}`,
      !!facts.step && `נכשלה בשלב: ${STEP_HE[String(facts.step)] ?? String(facts.step)}`,
      `סיבה: ${REASON_HE[errorClass] ?? errorClass}`,
      Number(facts.failures) > 1 && `כישלונות ברצף: ${Number(facts.failures)}`,
      `הצלחה אחרונה: ${when(login.last_success_at, tz) ?? 'עדיין לא היתה'}`,
      !stopped && !!facts.nextRun && `ניסיון הבא: לא לפני ${when(String(facts.nextRun), tz)}, ורק בשעות הסריקה`,
      `מה לעשות: ${todo}`,
      !stopped && !facts.notAsked && 'הודעה נוספת תגיע רק אם הסריקה תיעצר או כשתחזור לעבוד.',
    ]),
  };
}

async function handoff({ ctx, n, tz }: Env): Promise<RenderResult> {
  const h = (await ctx.db.query<{ kind: string; status: string; expires_at: string | Date; login: string }>(
    `SELECT h.kind, h.status, h.expires_at, l.display_name AS login FROM scrape_handoffs h JOIN account_logins l ON l.id = h.login_id WHERE h.id=$1 AND h.user_id=$2`,
    [n.ref?.handoffId ?? null, ctx.userId])).rows[0];
  if (!h || h.status !== 'waiting' || new Date(h.expires_at).getTime() <= ctx.now().getTime()) return { skip: 'האימות כבר הסתיים' };
  const base = (process.env.PUBLIC_WEB_URL ?? '').replace(/\/$/, '');
  return {
    title: `${URGENT} נדרש אישור ידני בסריקה`,
    lines: join([
      `בנק או חברת אשראי: ${h.login}`,
      h.kind === 'captcha' ? 'מה קרה: האתר מבקש לאשר שאתה לא רובוט' : 'מה קרה: הסורק נתקע במסך שלפני ההתחברות (למשל הודעה שקפצה)',
      `אפשר לאשר עד: ${when(h.expires_at, tz)}`,
      base ? `לפתוח: ${base}/handoff/${n.ref!.handoffId}` : 'לפתוח: באתר, במסך החשבונות',
      'פרטיות: רואים רק את המסך הזה. מספרים ושדות מכוסים, ובכל מעבר עמוד החיבור נסגר.',
    ]),
  };
}

async function otp({ ctx, n, facts, tz }: Env): Promise<RenderResult> {
  const login = (await ctx.db.query<{ display_name: string; otp_pending_since: string | Date | null }>(
    'SELECT display_name, otp_pending_since FROM account_logins WHERE id=$1 AND user_id=$2', [n.ref?.loginId ?? null, ctx.userId])).rows[0];
  if (!login || !login.otp_pending_since) return { skip: 'לא מחכים יותר לקוד' };
  return {
    title: `${URGENT} נדרש קוד אימות`,
    lines: join([`בנק או חברת אשראי: ${login.display_name}`, `מתי: ${when(String(facts.at), tz) ?? ''}`,
      'מה לעשות: כשהקוד מגיע, להזין אותו באתר. הסריקה לא מחכה, והסריקה הבאה תשתמש בקוד.']),
  };
}

function aiAuditNotice({ ctx, facts }: Env): RenderResult {
  const c = (facts.counts ?? {}) as Record<string, number>;
  const titles = (typeof facts.enc === 'string' ? ctx.cipher.decryptJson<string[]>(facts.enc) : null) ?? [];
  return {
    title: `${INFO} ביקורת AI הסתיימה`,
    lines: join([`ממצאים חדשים: ${Number(facts.total)}`, `לפי חומרה: קריטי ${c.critical ?? 0} · לבדיקה ${c.warning ?? 0} · לידיעה ${c.info ?? 0}`,
      ...titles.slice(0, 3).map((t) => `ממצא: ${t}`)]),
  };
}

export async function renderNotice(ctx: AppContext, type: NotificationType, n: Notice): Promise<RenderResult> {
  const plain: RenderedNotice = { title: n.title, lines: n.body ? n.body.split('\n') : [] };
  if (type === 'security') return typeof n.facts?.enc === 'string' ? { title: n.title, lines: ctx.cipher.decryptJson<string[]>(n.facts.enc) ?? [] } : plain;
  if (!n.facts) {
    // Queued by an earlier version. Those forecast and finding texts may quote balances, so they are not repeated.
    if (FORECAST_TYPES.has(type)) return { title: `${CHECK} ${n.title}`, lines: ['יש התראת תחזית.'] };
    if (type === 'finding') return { title: `${CHECK} ${n.title}`, lines: [] };
    return { title: `${INFO} ${n.title}`, lines: plain.lines };
  }
  const s = await loadSettings(ctx.db, ctx.userId);
  const env: Env = { ctx, n, facts: n.facts, tz: s.general.timezone, today: todayIn(s.general.timezone, ctx.now()) };
  if (type === 'new_transaction') return newTransaction(env);
  if (type.startsWith('recurring_') || type.startsWith('salary_')) return recurring(env, type);
  if (FORECAST_TYPES.has(type)) return forecast(env, type);
  if (type === 'finding') return finding(env);
  if (type === 'scrape_failed') return scrape(env);
  if (type === 'otp_needed') return otp(env);
  if (type === 'scrape_handoff') return handoff(env);
  if (type === 'ai_audit') return aiAuditNotice(env);
  if (type === 'anomaly' && typeof n.facts.enc === 'string') return { title: `${CHECK} ${n.title}`, lines: ctx.cipher.decryptJson<string[]>(n.facts.enc) ?? [] };
  return { title: `${INFO} ${n.title}`, lines: plain.lines };
}

/** What "send a test message" sends: the layout, with invented values that say they are invented. */
export function sampleNotice(today: string): RenderedNotice {
  return {
    title: `${CHECK} דוגמה בלבד: חיוב קבוע עלה במחיר`,
    lines: ['שם: שירות לדוגמה', 'חשבון: כרטיס לדוגמה', 'היה: ₪50 · עכשיו: ₪55 (תוספת ₪5, 10%)', 'בשנה: עוד ₪60', `תאריך החיוב: ${formatDay(addDays(today, -1))}`,
      'מה לעשות: לבדוק אם השינוי צפוי.', 'זו הודעת בדיקה מ-FinTrack. כל הנתונים בה מומצאים.'],
  };
}
