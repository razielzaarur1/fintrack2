import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { dueLogins, markInterruptedRuns, monitorAndAlert, patchSettings, queueMissedTransactionNotices, scrapeLogin, scrapeRequested, silentLogger, submitOtp, type AppContext, type DriverInput, type DriverResult, type LoginRow, type ScraperDriver } from '../src/index.ts';
import { renderNotice } from '../src/notice-render.ts';
import type { Notice } from '../src/notify.ts';
import type { NotificationType } from '@fintrack/contracts';

let db: Db;
let ctx: AppContext;
let loginId: string;
let clock = new Date('2026-11-23T08:00:00Z');
const results: (DriverResult | ((i: DriverInput) => Promise<DriverResult>))[] = [];
const seen: DriverInput[] = [];
const driver: ScraperDriver = {
  async run(i) {
    seen.push(i);
    const r = results.shift()!;
    return typeof r === 'function' ? r(i) : r;
  },
};
const login = async () => (await db.query<LoginRow>(`SELECT l.*, i.kind FROM account_logins l JOIN institutions i ON i.code=l.institution_code WHERE l.id=$1`, [loginId])).rows[0]!;
const decrypt = () => ({ username: 'u', password: 'p' });

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('f'.repeat(64))), userId, log: silentLogger, now: () => clock };
  await patchSettings(ctx, { notifications: { quietHours: { enabled: false } }, scrape: { jitterMinutes: 0 } }, 'system');
  loginId = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'hapoalim','פועלים','x') RETURNING id`, [userId])).rows[0]!.id;
});
after(async () => { await db.close(); });

test('success: data ingested, next run scheduled, persistent profile per login', async () => {
  results.push({ ok: true, accounts: [{ accountNumber: '12-345', balance: 1000, txns: [{ date: '2026-11-20', chargedAmount: -50, description: 'שופרסל', status: 'completed' }] }] });
  const r = await scrapeLogin(ctx, await login(), driver, decrypt, '/profiles');
  assert.equal(r.result, 'ok');
  assert.equal(r.newCount, 1);
  assert.equal(seen[0]!.profileDir, `/profiles/${loginId}`);
  const l = await login();
  assert.ok(l.next_run_at && new Date(l.next_run_at) > clock);
  assert.equal(l.otp_requests, 0);
});

test('OTP needed: does not wait, notifies once, user code used on the next run', async () => {
  results.push({ ok: false, errorClass: 'otp_needed', message: 'otp' });
  const r = await scrapeLogin(ctx, await login(), driver, decrypt, '/p');
  assert.equal(r.result, 'otp_needed');
  results.push({ ok: false, errorClass: 'otp_needed', message: 'otp' });
  await scrapeLogin(ctx, await login(), driver, decrypt, '/p');
  const n = (await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM notifications_outbox WHERE type='otp_needed'`)).rows[0]!;
  assert.equal(n.n, '1', 'notified once');
  await submitOtp(ctx, loginId, '123456');
  results.push(async (i) => {
    assert.equal(await i.otpCode(), '123456');
    assert.equal(await i.otpCode(), null, 'single use');
    return { ok: true, accounts: [], longTermToken: 'LT-1' };
  });
  const ok = await scrapeLogin(ctx, await login(), driver, decrypt, '/p');
  assert.equal(ok.result, 'ok');
  const l = await login();
  assert.equal(l.otp_requests, 0);
  assert.ok(l.long_term_token_enc && !l.long_term_token_enc.includes('LT-1'));
});

test('circuit breaker stops after repeated bad credentials (no bank lockout)', async () => {
  results.push({ ok: false, errorClass: 'bad_credentials', message: 'x' }, { ok: false, errorClass: 'bad_credentials', message: 'x' });
  await scrapeLogin(ctx, await login(), driver, decrypt, '/p');
  assert.equal((await login()).stopped_reason, null);
  await scrapeLogin(ctx, await login(), driver, decrypt, '/p');
  assert.equal((await login()).stopped_reason, 'bad_credentials');
  clock = new Date('2026-11-24T08:00:00Z');
  assert.equal((await dueLogins(ctx)).length, 0, 'stopped login is never scheduled');
});

test('allowed hours respected', async () => {
  await db.query('UPDATE account_logins SET stopped_reason=NULL, next_run_at=NULL');
  clock = new Date('2026-11-24T01:00:00Z'); // 03:00 Israel – outside 06:00–23:00
  assert.equal((await dueLogins(ctx)).length, 0);
  clock = new Date('2026-11-24T07:00:00Z');
  assert.equal((await dueLogins(ctx)).length, 1);
});

test('what the bank showed on a failure is stored encrypted and stays out of the logged message', async () => {
  results.push({ ok: false, errorClass: 'site_changed', message: 'Waiting for selector `#card-header` failed', screen: 'כתובת: bank.example/login\nטקסט במסך: ישנה הודעה חדשה' });
  const out = await scrapeLogin(ctx, await login(), driver, decrypt, '/p');
  assert.equal(out.message, 'Waiting for selector `#card-header` failed', 'the worker logs this – no page text in it');
  const run = (await db.query<{ error_enc: string }>('SELECT error_enc FROM scrape_runs WHERE login_id=$1 ORDER BY id DESC LIMIT 1', [loginId])).rows[0]!;
  assert.ok(!run.error_enc.includes('הודעה'), 'encrypted at rest');
  const [first, ...rest] = ctx.cipher.decrypt(run.error_enc)!.split('\n');
  assert.equal(first, 'Waiting for selector `#card-header` failed');
  assert.match(rest.join('\n'), /ישנה הודעה חדשה/);
  const sent = (await db.query<{ payload: unknown }>(`SELECT payload FROM notifications_outbox WHERE type='scrape_failed'`)).rows;
  assert.ok(!JSON.stringify(sent).includes('ישנה הודעה חדשה'), 'not sent in a notification');
});

const lastRun = async () => (await db.query<{ finished_at: string | null; result: string | null; steps: { key: string; status: string; detail?: string }[] }>('SELECT finished_at, result, steps FROM scrape_runs WHERE login_id=$1 ORDER BY id DESC LIMIT 1', [loginId])).rows[0]!;
const outline = (r: Awaited<ReturnType<typeof lastRun>>) => r.steps.map((s) => `${s.key}:${s.status}`).join(' ');

test('every stage of a scrape is recorded, from the credentials to the checks – with counts only', async () => {
  results.push(async (i) => {
    for (const step of ['browser', 'login_page', 'login_page', 'login'] as const) i.progress!(step);
    await new Promise((r) => setTimeout(r, 30));
    const live = await lastRun();
    assert.equal(live.finished_at, null);
    assert.equal(outline(live), 'credentials:done browser:done login_page:done login:running', 'visible while it runs');
    i.progress!('fetch');
    return { ok: true, accounts: [{ accountNumber: '12-345', balance: 900, txns: [{ date: '2026-11-21', chargedAmount: -77, description: 'חנות סודית', status: 'completed' }] }] };
  });
  await scrapeLogin(ctx, await login(), driver, decrypt, '/p');
  const run = await lastRun();
  assert.ok(run.finished_at);
  assert.match(outline(run), /^credentials:done browser:done login_page:done login:done fetch:done save:done classify:done ai:skipped ledger:done planning:done checks:done( notify:done)?$/);
  assert.equal(run.steps.find((s) => s.key === 'save')!.detail, '1 חדשות, 0 עודכנו');
  assert.ok(!JSON.stringify(run.steps).includes('חנות'), 'no merchant names in the progress');
});

test('the step that failed is marked, and an interrupted run is closed after a restart', async () => {
  results.push(async (i) => { i.progress!('browser'); i.progress!('login_page'); i.progress!('login'); return { ok: false, errorClass: 'site_changed', message: 'Waiting for selector failed' }; });
  await scrapeLogin(ctx, await login(), driver, decrypt, '/p');
  assert.equal(outline(await lastRun()), 'credentials:done browser:done login_page:done login:failed');

  results.push({ ok: true, accounts: [] });
  await scrapeLogin(ctx, await login(), driver, () => { throw new Error('bad key'); }, '/p');
  assert.equal(outline(await lastRun()), 'credentials:failed');
  results.length = 0;

  await db.query(`INSERT INTO scrape_runs(login_id, steps) VALUES ($1, '[{"key":"fetch","status":"running","at":"2026-11-23T08:00:00Z"}]')`, [loginId]);
  assert.equal(await markInterruptedRuns(ctx), 1);
  const run = await lastRun();
  assert.ok(run.finished_at);
  assert.equal(outline(run), 'fetch:failed');
});

test('a failure while saving does not leave the login due again right away', async () => {
  results.push({ ok: true, accounts: [{ accountNumber: '12-345', txns: [{ date: '2026-11-21', chargedAmount: -1, description: 'x', status: 'completed', installments: { number: 1, total: 99999999999 } }] }] });
  await db.query('UPDATE account_logins SET next_run_at=NULL WHERE id=$1', [loginId]);
  await assert.rejects(scrapeLogin(ctx, await login(), driver, decrypt, '/p'));
  const l = await login();
  assert.ok(l.next_run_at && new Date(l.next_run_at) > clock, 'otherwise the worker logs in to the bank every minute');
  const run = await lastRun();
  assert.equal(run.result, 'error');
  assert.match(outline(run), /save:failed$/);
});

test('a failure message carries the picture of the failed page', async () => {
  await db.query('UPDATE account_logins SET stopped_reason=NULL, last_success_at=NULL WHERE id=$1', [loginId]);
  results.push({ ok: false, errorClass: 'site_changed', message: 'x', shot: Buffer.from('jpeg-bytes').toString('base64') });
  await scrapeLogin(ctx, await login(), driver, decrypt, '/p');
  const row = (await db.query<{ type: NotificationType; payload: Notice }>(`SELECT type, payload FROM notifications_outbox WHERE type='scrape_failed' ORDER BY (payload->'facts'->>'runId')::int DESC NULLS LAST LIMIT 1`)).rows[0]!;
  const m = await renderNotice(ctx, row.type, row.payload);
  assert.ok('photo' in m);
  assert.equal(m.photo!.toString(), 'jpeg-bytes');
});

test('no "charge did not arrive" while the account\'s scrape is failing', async () => {
  const acc = (await db.query<{ id: string }>('SELECT id FROM accounts WHERE login_id=$1 LIMIT 1', [loginId])).rows[0]!.id;
  await db.query(`INSERT INTO recurring_items(user_id, account_id, merchant_signature, display_name_enc, kind, direction, frequency, day_of_month, amount_typical, source, status)
    VALUES ($1,$2,'s',$3,'standing_order','debit','monthly',1,100,'detected','active')`, [ctx.userId, acc, ctx.cipher.encrypt('מנוי')]);
  clock = new Date('2026-12-10T08:00:00Z');
  const count = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM notifications_outbox WHERE type='recurring_missing'`)).rows[0]!.n;
  await db.query(`UPDATE account_logins SET last_error_class='site_changed' WHERE id=$1`, [loginId]);
  await monitorAndAlert(ctx);
  assert.equal(await count(), 0);
  await db.query('UPDATE account_logins SET last_error_class=NULL WHERE id=$1', [loginId]);
  await monitorAndAlert(ctx);
  assert.equal(await count(), 1);
});

test('"scan now" wakes the worker; a run that was not rescheduled does not', async () => {
  clock = new Date('2026-12-11T08:00:00Z');
  await db.query(`UPDATE account_logins SET stopped_reason=NULL, last_attempt_at=$2, next_run_at=$3 WHERE id=$1`, [loginId, '2026-12-11T07:00:00Z', '2026-12-11T06:00:00Z']);
  assert.equal(await scrapeRequested(ctx), false);
  await db.query(`UPDATE account_logins SET next_run_at=$2 WHERE id=$1`, [loginId, '2026-12-11T07:59:00Z']);
  assert.equal(await scrapeRequested(ctx), true);
});

test('no message about history: not on the first scan of a login, not for old rows of a history pull', async () => {
  const id = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'visaCal','כרטיס היסטוריה','x') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const row = async () => (await db.query<LoginRow>(`SELECT l.*, i.kind FROM account_logins l JOIN institutions i ON i.code=l.institution_code WHERE l.id=$1`, [id])).rows[0]!;
  const tx = (date: string, amount: number, identifier: number) => ({ type: 'normal', identifier, date, processedDate: date, originalAmount: amount, originalCurrency: 'ILS', chargedAmount: amount, description: `עסק ${identifier}`, status: 'completed' });
  const scan = async (txns: ReturnType<typeof tx>[]) => { results.push({ ok: true, accounts: [{ accountNumber: '8181', txns }] }); await scrapeLogin(ctx, await row(), driver, decrypt, '/p'); };
  const told = async () => (await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM notifications_outbox o JOIN transactions t ON 'new_tx:' || t.id::text = o.dedupe_key
    JOIN accounts a ON a.id = t.account_id WHERE a.last4='8181' AND o.muted_at IS NULL`)).rows[0]!.n;

  // Other tests move the clock: the dates follow it.
  const day = (back: number) => new Date(clock.getTime() - back * 86400_000).toISOString().slice(0, 10);
  await scan([tx(day(120), -10, 1), tx(day(3), -11, 2)]);
  assert.equal(await told(), '0', 'first scan: everything is history');

  await scan([tx(day(1), -12, 3)]);
  assert.equal(await told(), '1', 'later scans: a new transaction is news');

  // The database marks the success with its own clock; the test runs on another one.
  await db.query('UPDATE account_logins SET backfill_months=12, last_success_at=$2 WHERE id=$1', [id, clock.toISOString()]);
  await scan([tx(day(300), -13, 4), tx(day(0), -14, 5)]);
  assert.equal(await told(), '2', 'a history pull: only the recent row is news');

  // Neither the safety net nor the additional users pick up what was held back.
  await db.query(`UPDATE transactions t SET created_at = now() - interval '20 minutes' FROM accounts a WHERE a.id = t.account_id AND a.last4='8181'`);
  assert.equal(await queueMissedTransactionNotices(ctx), 0);
  assert.equal(await told(), '2');
});
