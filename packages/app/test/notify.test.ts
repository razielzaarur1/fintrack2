import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import {
  computeForecast, detectAndStoreRecurring, dispatchNotifications, enqueue, ingestLogin, loadCatalogs, loadSettings, monitorAndAlert, patchSettings,
  processTransactions, renderNotice, runChecks, scrapeLogin, setSecret, silentLogger,
  type AppContext, type DriverResult, type LoginRow, type Notice, type ScrapedTxn, type ScraperDriver,
} from '../src/index.ts';

let db: Db;
let ctx: AppContext;
let clock = new Date('2026-11-23T09:00:00Z');
const messages: { text: string; reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } }[] = [];
let reply: () => Response | Promise<Response> = () => new Response('{"ok":true,"result":{}}');
const telegram = (async (_url: string | URL, init?: RequestInit) => {
  messages.push(JSON.parse(String(init!.body)));
  return reply();
}) as typeof fetch;

const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString();
const tx = (date: string, amount: number, description: string, posted = date): ScrapedTxn =>
  ({ date: iso(date), processedDate: iso(posted), chargedAmount: amount, originalAmount: amount, description, status: 'completed' });

/** A balance that appears nowhere else: if it shows up in a message, a balance leaked. */
const BALANCE = 3141.59;

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('d'.repeat(64))), userId, log: silentLogger, now: () => clock, sleep: async () => {} };
  await patchSettings(ctx, {
    recurring: { requireApproval: false }, forecast: { alertDaysBeforeCharge: 30 }, scrape: { jitterMinutes: 0 },
    notifications: { quietHours: { enabled: false }, maxPerHour: 100, rules: { new_transaction: { enabled: true, channel: 'telegram' } } },
  }, 'system');
  await setSecret(ctx, 'telegram_bot_token', '1:test-token-for-the-fake-api');
  await db.query('INSERT INTO telegram_identity(user_id, telegram_user_id, chat_id) VALUES ($1,1,1)', [userId]);
});
after(async () => { await db.close(); });

const outbox = async (where = 'true') => (await db.query<{ id: string; type: string; dedupe_key: string; payload: Notice; attempts: number; sent_at: string | null; error: string | null; scheduled_for: string | Date }>(
  `SELECT id, type, dedupe_key, payload, attempts, sent_at, error, scheduled_for FROM notifications_outbox WHERE ${where} ORDER BY created_at`)).rows;
const clear = async () => { await db.query('DELETE FROM notifications_outbox'); messages.length = 0; reply = () => new Response('{"ok":true,"result":{}}'); };
const send = () => dispatchNotifications(ctx, null, telegram);
const settings = () => loadSettings(ctx.db, ctx.userId);

test('real events: every message names the business and the account, has no mute button and never a balance', async () => {
  const login = async (inst: string) => (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,$2,'x','x') RETURNING id`, [ctx.userId, inst])).rows[0]!.id;
  const lex = (await loadCatalogs(db, ctx.userId)).lexicon;
  const months = ['2026-08', '2026-09', '2026-10'];
  const bank = await ingestLogin(ctx, await login('leumi'), [{ accountNumber: '1', balance: BALANCE, txns: [
    ...months.map((m) => tx(`${m}-05`, -55, 'NETFLIX.COM')), tx('2026-11-05', -60, 'NETFLIX.COM'),
    ...months.map((m) => tx(`${m}-07`, 12000, 'משכורת חברה בע"מ')),
  ] }], lex);
  const card = await ingestLogin(ctx, await login('visaCal'), [{ accountNumber: '9', txns: [tx('2026-11-20', -8000, 'IKEA', '2026-12-02')] }], lex);
  await processTransactions(ctx, [...bank.changedTxnIds, ...card.changedTxnIds]);
  await detectAndStoreRecurring(ctx);
  await db.query(`UPDATE recurring_items SET last_seen_amount = 55, last_seen_date='2026-10-05'`);
  await db.query(`UPDATE expected_income SET last_seen_date='2026-10-07'`);
  await db.query(`UPDATE accounts SET funding_account_id=(SELECT id FROM accounts WHERE kind='checking') WHERE kind='credit_card'`);
  await monitorAndAlert(ctx);
  await computeForecast(ctx, { alert: true });
  const ikea = (await db.query<{ id: string }>(`SELECT t.id FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.kind='credit_card'`)).rows[0]!.id;
  await enqueue(db, ctx.userId, await settings(), { type: 'new_transaction', dedupeKey: `new_tx:${ikea}`, title: 'חיוב חדש', body: '₪8000', ref: { txnIds: [ikea] }, facts: {} }, clock);
  await send();

  const all = messages.map((m) => m.text).join('\n\n');
  assert.doesNotMatch(all, /איפה באתר|מצב: תנועה זמנית/);
  const types = new Set((await outbox('sent_at IS NOT NULL AND error IS NULL')).map((r) => r.type));
  for (const t of ['recurring_new', 'recurring_price_up', 'salary_missing', 'card_over_balance', 'new_transaction']) assert.ok(types.has(t), `${t} sent: ${[...types]}`);
  const price = messages.find((m) => m.text.includes('עלה במחיר'))!.text;
  assert.match(price, /שם: NETFLIX\.COM\nחשבון: .+\nהיה: ₪55 · עכשיו: ₪60 \(תוספת ₪5, 9%\)\nבשנה: עוד ₪60\nתאריך החיוב: 05\/11\/26/);
  const fresh = messages.find((m) => m.text.includes('חיוב חדש</b>'))!.text;
  assert.match(fresh, /עסק: IKEA\nסכום: −₪8,000\nתאריך העסקה: 20\/11\/26\nתאריך החיוב: 02\/12\/26\nחשבון: .+\nקטגוריה: .+ \(ודאות \d+%\)/);
  const over = messages.find((m) => m.text.includes('גדול מהכסף הצפוי'))!.text;
  assert.match(over, /כרטיס: .+\nמשולם מחשבון: .+\nתאריך החיוב: 02\/12\/26 \(בעוד 9 ימים\)\nחסרים לכיסוי: ₪/);
  assert.doesNotMatch(over, /8,000/, 'the charge together with the shortfall would give the balance away');
  assert.doesNotMatch(all, /3,141|3141|יתרה עכשיו|יתרה צפויה אחרי/);
  assert.doesNotMatch(all, /\d{4}-\d{2}/, 'one date format');
  const minus = messages.find((m) => m.text.includes('צפי למינוס'))!.text;
  assert.match(minus, /חסרים כדי לא לרדת למינוס: ₪[\d,.]+\n/);
  assert.deepEqual(minus.split('\n').filter((l) => l.startsWith('חיוב בדרך:') && l.includes('₪')), [], 'amounts next to the shortfall would add up to the balance');
  const buttons = messages.flatMap((m) => m.reply_markup?.inline_keyboard.flat() ?? []);
  assert.ok(buttons.length > 0 && buttons.every((b) => b.callback_data?.startsWith('recurring_')), JSON.stringify(buttons));
  assert.ok(messages.some((m) => !m.reply_markup), 'no buttons at all where there is nothing to do');
});

test('findings: the message lists the transactions, but the queue does not keep their names; a handled finding is not sent', async () => {
  await clear();
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','m','x') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const lex = (await loadCatalogs(db, ctx.userId)).lexicon;
  await ingestLogin(ctx, login, [{ accountNumber: '4', txns: [{ ...tx('2026-10-01', -77, 'SECRETSHOP'), status: 'pending' }, { ...tx('2026-10-02', -88, 'OTHERSHOP'), status: 'pending' }] }], lex);
  await db.query(`UPDATE transactions SET pending_since='2026-10-02' WHERE status='pending'`);
  await runChecks(ctx);
  const rows = await outbox(`type='finding'`);
  assert.equal(rows.length, 2);
  assert.doesNotMatch(JSON.stringify(rows.map((r) => r.payload)), /SECRETSHOP|OTHERSHOP/);
  await db.query(`UPDATE findings SET status='resolved' WHERE dedupe_key=$1`, [rows[1]!.payload.ref!.findingKey]);
  const r = await send();
  assert.deepEqual([r.sent, r.skipped], [1, 1]);
  assert.match(messages[0]!.text, /תנועה: (SECRET|OTHER)SHOP · −₪(77|88) · 0[12]\/10\/26 · /);
});

test('a balance mismatch says only the gap, and old queued texts that quote balances are not repeated', async () => {
  const gap = await renderNotice(ctx, 'finding', { type: 'finding', dedupeKey: 'a', title: 'יתרה לא מסתדרת עם התנועות', body: 'יתרה קודמת ₪3,141.59 ≠ יתרה חדשה ₪9', facts: { checkKey: 'balance_continuity', severity: 'warning', gap: 12345, count: 0 } });
  assert.ok('lines' in gap);
  assert.match(gap.lines.join('\n'), /פער: ₪123\.45/);
  assert.doesNotMatch(gap.lines.join('\n'), /3,141/);
  for (const type of ['card_over_balance', 'forecast_over_limit', 'finding'] as const) {
    const old = await renderNotice(ctx, type, { type, dedupeKey: 'b', title: 'כותרת', body: 'יתרה צפויה ₪3,141.59' });
    assert.ok('lines' in old);
    assert.doesNotMatch(old.lines.join('\n'), /3,141/);
  }
  const security = await renderNotice(ctx, 'security', { type: 'security', dedupeKey: 'c', title: '🚨🚨🚨 גישה', body: 'שורה א\nשורה ב' });
  assert.deepEqual(security, { title: '🚨🚨🚨 גישה', lines: ['שורה א', 'שורה ב'] }, 'the loud security wording is unchanged');
});

test('a forecast is re-sent only when it got clearly worse, and says what it was before', async () => {
  await clear();
  const n = (shortfall: number): Notice => ({ type: 'forecast_negative', dedupeKey: 'neg:1', title: 'צפי למינוס', body: 'x', magnitude: shortfall, facts: { date: '2026-12-01', shortfall, kind: 'zero' } });
  assert.equal(await enqueue(db, ctx.userId, await settings(), n(50_000), clock), 'queued');
  await send();
  assert.equal(await enqueue(db, ctx.userId, await settings(), n(58_000), clock), 'duplicate', '16% worse but only ₪80');
  assert.equal(await enqueue(db, ctx.userId, await settings(), n(90_000), clock), 'queued');
  await send();
  assert.equal(messages.length, 2);
  assert.match(messages[1]!.text, /חסרים כדי לא לרדת למינוס: ₪900\nהוחמר: קודם היה חסר ₪500/);
});

test('two sends at the same time deliver once', async () => {
  await clear();
  await enqueue(db, ctx.userId, await settings(), { type: 'coach', dedupeKey: 'once', title: 't', body: 'b' }, clock);
  await db.query(`UPDATE notifications_outbox SET channel='telegram'`);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  reply = async () => { await gate; return new Response('{"ok":true,"result":{}}'); };
  const first = send();
  while (!messages.length) await new Promise((r) => setImmediate(r));
  const second = await send();
  release();
  await first;
  assert.deepEqual([messages.length, second.sent], [1, 0]);
});

test('failed sends wait longer each time and respect the wait Telegram asks for', async () => {
  await clear();
  for (const k of ['r1', 'r2']) await enqueue(db, ctx.userId, await settings(), { type: 'ai_audit', dedupeKey: k, title: k, body: 'b' }, clock);
  reply = () => new Response('{"ok":false,"description":"Too Many Requests","parameters":{"retry_after":900}}', { status: 429 });
  const r = await send();
  assert.deepEqual([r.failed, messages.length], [1, 1], 'after a rate limit the rest waits');
  const hit = (await outbox('attempts = 1'))[0]!;
  assert.equal(new Date(hit.scheduled_for).getTime() - clock.getTime(), 900_000);
  reply = () => new Response('{"ok":false,"description":"boom"}', { status: 500 });
  const waits: number[] = [];
  for (let i = 0; i < 4; i++) {
    clock = new Date(clock.getTime() + 6 * 3600_000);
    await send();
    waits.push((new Date((await outbox(`dedupe_key='r2'`))[0]!.scheduled_for).getTime() - clock.getTime()) / 60_000);
  }
  assert.deepEqual(waits, [1, 5, 30, 120]);
});

test('critical alerts pass a full hourly cap and go first', async () => {
  await clear();
  await patchSettings(ctx, { notifications: { maxPerHour: 1 } }, 'system');
  const s = await settings();
  for (const k of ['a', 'b']) await enqueue(db, ctx.userId, s, { type: 'ai_audit', dedupeKey: k, title: `רגיל ${k}`, body: 'b' }, clock);
  await send();
  await enqueue(db, ctx.userId, s, { type: 'security', dedupeKey: 'sec', title: 'אבטחה דחופה', body: 'b', critical: true }, clock);
  await send();
  assert.deepEqual(messages.map((m) => m.text.split('\n')[0]), ['<b>🔵 רגיל a</b>', '<b>אבטחה דחופה</b>']);
  await patchSettings(ctx, { notifications: { maxPerHour: 100 } }, 'system');
});

test('a broken scrape: one message per incident, one more when it works again', async () => {
  await clear();
  const id = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc, last_success_at) VALUES ($1,'hapoalim','בנק לדוגמה','x','2026-11-20T08:00:00Z') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const login = async () => (await db.query<LoginRow>(`SELECT l.*, i.kind FROM account_logins l JOIN institutions i ON i.code=l.institution_code WHERE l.id=$1`, [id])).rows[0]!;
  const results: DriverResult[] = [
    { ok: false, errorClass: 'timeout', message: 'x', screen: 'PAGE-TEXT' }, { ok: false, errorClass: 'network', message: 'x' }, { ok: false, errorClass: 'site_changed', message: 'x' },
    { ok: true, accounts: [] }, { ok: true, accounts: [] },
  ];
  const driver: ScraperDriver = { async run(i) { i.progress?.('login'); return results.shift()!; } };
  const run = async () => { await scrapeLogin(ctx, await login(), driver, () => ({}), '/p'); await send(); clock = new Date(clock.getTime() + 3600_000); };
  for (let i = 0; i < 3; i++) await run();
  const failures = messages.filter((m) => m.text.includes('בנק לדוגמה'));
  assert.equal(failures.length, 1);
  assert.match(failures[0]!.text, /הסריקה נכשלה<\/b>\nבנק או חברת אשראי: בנק לדוגמה\nמתי: .+\nנכשלה בשלב: התחברות\nסיבה: פג הזמן\nהצלחה אחרונה: 20\/11\/26 בשעה 10:00\nניסיון הבא: לא לפני /);
  assert.doesNotMatch(failures[0]!.text, /PAGE-TEXT/);
  await run();
  await run();
  const mine = messages.filter((m) => m.text.includes('בנק לדוגמה'));
  assert.equal(mine.length, 2, mine.map((m) => m.text).join('\n---\n'));
  assert.match(mine[1]!.text, /✅ הסריקה חזרה לעבוד/);
});

test('blocked as a robot: the owner hears about every block they were not asked to pass', async () => {
  await clear();
  const id = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','כרטיס לדוגמה','x') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const login = async () => (await db.query<LoginRow>(`SELECT l.*, i.kind FROM account_logins l JOIN institutions i ON i.code=l.institution_code WHERE l.id=$1`, [id])).rows[0]!;
  let picture: Buffer | null = null;
  const driver: ScraperDriver = { async run(i) {
    let left = !!picture;
    await i.handoff!('captcha', { size: { width: 1, height: 1 }, snapshot: async () => { const p = picture; picture = null; return p; }, click: async () => {}, moved: () => { const m = !left; left = false; return m; } });
    return { ok: false, errorClass: 'bot_blocked', message: 'x' };
  } };
  const mine = () => messages.filter((m) => m.text.includes('כרטיס לדוגמה') && m.text.includes('הסריקה נכשלה'));
  for (let i = 1; i <= 2; i++) {
    await scrapeLogin(ctx, await login(), driver, () => ({}), '/p');
    await send();
    assert.equal(mine().length, i);
    assert.match(mine()[i - 1]!.text, /מסך האימות הידני לא נפתח הפעם/);
    assert.doesNotMatch(mine()[i - 1]!.text, /הודעה נוספת תגיע רק/);
  }
  // Shown to the owner: the usual one message per incident.
  for (let i = 0; i < 2; i++) { picture = Buffer.from('jpg'); await scrapeLogin(ctx, await login(), driver, () => ({}), '/p'); await send(); }
  assert.equal(mine().length, 3);
  assert.equal((await outbox(`type='scrape_handoff' AND payload->'ref'->>'loginId'='${id}'`)).length, 2, 'every live view asks');
});

test('a failure that recovered before it could be sent is not sent, and neither is a recovery', async () => {
  await clear();
  const id = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','מקס לדוגמה','x') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const login = async () => (await db.query<LoginRow>(`SELECT l.*, i.kind FROM account_logins l JOIN institutions i ON i.code=l.institution_code WHERE l.id=$1`, [id])).rows[0]!;
  const results: DriverResult[] = [{ ok: false, errorClass: 'timeout', message: 'x' }, { ok: true, accounts: [] }];
  const driver: ScraperDriver = { async run() { return results.shift()!; } };
  await scrapeLogin(ctx, await login(), driver, () => ({}), '/p');
  await db.query(`UPDATE account_logins SET last_success_at = $2 WHERE id=$1`, [id, new Date(clock.getTime() + 60_000).toISOString()]);
  await send();
  assert.equal(messages.filter((m) => m.text.includes('מקס לדוגמה')).length, 0);
  await db.query(`UPDATE account_logins SET last_success_at = NULL WHERE id=$1`, [id]);
  await scrapeLogin(ctx, await login(), driver, () => ({}), '/p');
  assert.equal((await outbox(`dedupe_key LIKE 'scrape_recovered:${id}%'`)).length, 0);
});

test('a "new transaction" message waits for Gemini, at most ten minutes', async () => {
  await clear();
  await patchSettings(ctx, { ai: { enabled: true } }, 'system');
  const fake = { async generate(): Promise<never> { throw new Error('not called here'); }, async listModels() { return []; } };
  const withAi: AppContext = { ...ctx, ai: fake };
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','w','x') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const r = await ingestLogin(ctx, login, [{ accountNumber: '7', txns: [tx(clock.toISOString().slice(0, 10), -19, 'ZZQ UNKNOWN')] }], (await loadCatalogs(db, ctx.userId)).lexicon);
  await processTransactions(ctx, r.changedTxnIds);
  const id = r.changedTxnIds[0]!;
  await enqueue(db, ctx.userId, await settings(), { type: 'new_transaction', dedupeKey: `new_tx:${id}`, title: 'חיוב חדש', body: '₪19', ref: { txnIds: [id] }, facts: { queuedAt: clock.toISOString() } }, clock);
  const first = await dispatchNotifications(withAi, null, telegram);
  assert.deepEqual([first.sent, first.failed, messages.length], [0, 0, 0]);
  assert.equal((await outbox(`dedupe_key='new_tx:${id}'`))[0]!.attempts, 0, 'waiting is not a failed attempt');
  clock = new Date(clock.getTime() + 11 * 60_000);
  await dispatchNotifications(withAi, null, telegram);
  assert.match(messages[0]!.text, /ZZQ UNKNOWN[\s\S]*קטגוריה: לא סווגה/);
  await patchSettings(ctx, { ai: { enabled: false } }, 'system');
});
