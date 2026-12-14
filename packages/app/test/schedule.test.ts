import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, MIGRATIONS_DIR, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import {
  afterDataChange, dispatchNotifications, dueLogins, enqueue, ingestLogin, loadCatalogs, loadSettings, patchSettings, queueMissedTransactionNotices,
  runDueJobs, setSecret, silentLogger, type AppContext, type Job, type ScrapedTxn,
} from '../src/index.ts';

let db: Db;
let ctx: AppContext;
let login: string;
let clock = new Date('2026-12-04T21:00:00Z'); // 23:00 in Israel: inside the default quiet hours
const messages: string[] = [];
const telegram = (async (_url: string | URL, init?: RequestInit) => { messages.push(JSON.parse(String(init!.body)).text); return new Response('{"ok":true,"result":{}}'); }) as typeof fetch;
const tx = (n: number, amount = -n): ScrapedTxn => ({ date: new Date(`2026-12-04T00:00:00+02:00`).toISOString(), processedDate: new Date(`2026-12-04T00:00:00+02:00`).toISOString(), chargedAmount: amount, originalAmount: amount, description: `SHOP ${n}`, status: 'completed' });
const ingest = async (txns: ScrapedTxn[]) => (await ingestLogin(ctx, login, [{ accountNumber: '1', txns }], (await loadCatalogs(db, ctx.userId)).lexicon)).changedTxnIds;
const queued = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM notifications_outbox WHERE type='new_transaction'`)).rows[0]!.n;

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('b'.repeat(64))), userId, log: silentLogger, now: () => clock, sleep: async () => {} };
  await setSecret(ctx, 'telegram_bot_token', '1:test-token-for-the-fake-api');
  await db.query('INSERT INTO telegram_identity(user_id, telegram_user_id, chat_id) VALUES ($1,1,1)', [userId]);
  login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','x','x') RETURNING id`, [userId])).rows[0]!.id;
});
after(async () => { await db.close(); });

test('every new transaction gets its own message: nothing configured, at night, beyond the hourly cap and under a minimum', async () => {
  await patchSettings(ctx, { notifications: { maxPerHour: 1, rules: { new_transaction: { enabled: true, channel: 'telegram', minAmount: 1000 } } } }, 'system');
  await afterDataChange(ctx, await ingest(Array.from({ length: 25 }, (_, i) => tx(i + 1))));
  assert.equal(await queued(), 25);
  await dispatchNotifications(ctx, null, telegram);
  assert.equal(messages.filter((m) => m.includes('חיוב חדש</b>')).length, 25, 'all sent in one round, at 23:00');
  assert.ok(!messages.some((m) => m.includes('עוד תנועות')));
});

test('with default settings the rule is on', async () => {
  await patchSettings(ctx, { notifications: null as never }, 'system');
  await afterDataChange(ctx, await ingest([tx(100)]));
  assert.equal(await queued(), 26);
});

test('a cancelled transaction is still reported, and a failing send is never given up on', async () => {
  messages.length = 0;
  await db.query(`UPDATE transactions SET status='voided' WHERE id IN (SELECT (payload->'ref'->'txnIds'->>0)::uuid FROM notifications_outbox WHERE sent_at IS NULL)`);
  await db.query(`UPDATE notifications_outbox SET attempts=50 WHERE sent_at IS NULL`);
  await dispatchNotifications(ctx, null, telegram);
  assert.equal(messages.length, 1);
});

test('a transaction whose message was never queued gets one later, once', async () => {
  const [id] = await ingest([tx(200)]);
  assert.equal(await queueMissedTransactionNotices(ctx), 0, 'the processing may still be running');
  await db.query(`UPDATE transactions SET created_at = now() - interval '20 minutes' WHERE id=$1`, [id]);
  const before = await queued();
  assert.equal(await queueMissedTransactionNotices(ctx), 1);
  assert.equal(await queueMissedTransactionNotices(ctx), 0);
  assert.equal(await queued(), before + 1);
});

test('by default scraping runs from 08:00 until midnight', async () => {
  await patchSettings(ctx, { scrape: null as never }, 'system');
  await db.query('UPDATE account_logins SET next_run_at=NULL');
  const due = async (utc: string) => { clock = new Date(utc); return (await dueLogins(ctx)).length; };
  assert.equal(await due('2026-12-04T05:59:00Z'), 0); // 07:59
  assert.equal(await due('2026-12-04T06:00:00Z'), 1); // 08:00
  assert.equal(await due('2026-12-04T21:59:00Z'), 1); // 23:59
  assert.equal(await due('2026-12-04T22:05:00Z'), 0); // 00:05
});

test('settings saved earlier are moved to the new scrape times, with a way back', async () => {
  await patchSettings(ctx, { scrape: { intervalHours: { bank: 8, credit_card: 12 }, jitterMinutes: 7, allowedHours: { from: '06:00', to: '23:00' } } }, 'system');
  await db.query(fs.readFileSync(path.join(MIGRATIONS_DIR, '020_scrape_schedule.sql'), 'utf8'));
  const s = (await loadSettings(db, ctx.userId)).scrape;
  assert.deepEqual([s.intervalHours.bank, s.intervalHours.credit_card, s.intervalHours.prepaid, s.jitterMinutes, s.allowedHours], [6, 4, 24, 7, { from: '08:00', to: '00:00' }]);
  const h = (await db.query<{ before: { allowedHours: { from: string } } }>(`SELECT before FROM settings_history WHERE grp='scrape' ORDER BY id DESC LIMIT 1`)).rows[0]!;
  assert.equal(h.before.allowedHours.from, '06:00');
});

test('a job marked so does not retry every tick after failing', async () => {
  let calls = 0, other = 0;
  const jobs: Job[] = [
    { name: 'test.once', schedule: 'daily:00:00', failureCounts: true, run: async () => { calls++; throw new Error('x'); } },
    { name: 'test.retry', schedule: 'daily:00:00', run: async () => { other++; throw new Error('x'); } },
  ];
  clock = new Date();
  await runDueJobs(ctx, jobs);
  await runDueJobs(ctx, jobs);
  assert.deepEqual([calls, other], [1, 2]);
});

test('twice a day: the next window that has not started, at a random time inside it, in local time', async () => {
  const { nextWindowRun } = await import('../src/scrape-service.ts');
  const windows = [{ from: '19:00', to: '22:30' }, { from: '08:00', to: '10:30' }];
  const at = (iso: string, r: number) => nextWindowRun(new Date(iso), 'Asia/Jerusalem', windows, () => r).toISOString();
  assert.equal(at('2026-12-10T06:30:00Z', 0), '2026-12-10T17:00:00.000Z', 'in the morning window (08:30): the evening, not the same window');
  assert.equal(at('2026-12-10T21:00:00Z', 0), '2026-12-11T06:00:00.000Z', 'after the evening (23:00): tomorrow morning');
  assert.equal(at('2026-12-10T03:00:00Z', 0.5), '2026-12-10T07:15:00.000Z', 'before the morning (05:00): its middle, 09:15');
  assert.equal(at('2026-07-01T03:00:00Z', 0), '2026-07-01T05:00:00.000Z', 'summer time: 08:00 is 05:00 UTC');
  const times = new Set(Array.from({ length: 20 }, () => nextWindowRun(new Date('2026-12-10T06:30:00Z'), 'Asia/Jerusalem', windows).toISOString()));
  assert.ok(times.size > 10, 'a different time each day');
  for (const t of times) assert.ok(t >= '2026-12-10T17:00:00.000Z' && t < '2026-12-10T20:30:00.000Z', t);
});
