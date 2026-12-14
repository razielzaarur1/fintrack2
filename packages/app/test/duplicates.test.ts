/** A pending transaction the bank lists again under another name must be counted once, and only when that is what it is. */
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import type { AiProvider, GenerateRequest } from '@fintrack/ai';
import { ingestLogin, loadCatalogs, patchSettings, renderNotice, reviewDuplicates, silentLogger, undoAudit, type AppContext, type Notice, type ScrapedTxn } from '../src/index.ts';

let db: Db;
let ctx: AppContext;
let login: string;
let clock = new Date('2026-11-11T10:00:00Z');
const calls: GenerateRequest[] = [];
let answer: { p: number; keep?: 'a' | 'b' } | Error = { p: 0.95 };
type Pair = { id: string; a: { name: string }; b: { name: string }; firstSeenTogether: boolean };
const asked = (i = calls.length - 1) => (JSON.parse(calls[i]!.prompt) as { pairs: Pair[] }).pairs;
const fake: AiProvider = {
  async generate(req) {
    calls.push(req);
    if (answer instanceof Error) throw answer;
    const { p, keep } = answer;
    const json = { results: (JSON.parse(req.prompt) as { pairs: Pair[] }).pairs.map((x) => ({ id: x.id, p, keep: keep ?? 'b', reason: 'בקשה שהפכה לקנייה' })) };
    return { text: JSON.stringify(json), json, usage: { model: req.model, inputTokens: 10, outputTokens: 10, costUsd: 0 }, sources: [] };
  },
  async listModels() { return ['gemini-x-flash']; },
};

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('d'.repeat(64))), userId, log: silentLogger, now: () => clock, ai: fake, sleep: async () => {} };
  await patchSettings(ctx, { ai: { enabled: true, models: { classify: 'gemini-x-flash' } } }, 'system');
  login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'otsarHahayal','עו"ש','x') RETURNING id`, [userId])).rows[0]!.id;
});
beforeEach(() => { answer = { p: 0.95 }; calls.length = 0; });
after(async () => { await db.close(); });

const row = (description: string, day: string, status: 'pending' | 'completed', amount = -2173): ScrapedTxn =>
  ({ date: `2026-11-${day}`, processedDate: `2026-11-${day}`, chargedAmount: amount, originalAmount: amount, description, status });
const REQUEST = row('בקשה לקנית ני"ע', '10', 'pending');
const PURCHASE = row('513925 נע-קניה', '11', 'pending');
const scrape = async (account: string, txns: ScrapedTxn[]) => ingestLogin(ctx, login, [{ accountNumber: account, txns }], (await loadCatalogs(db, ctx.userId)).lexicon);
const rows = async (account: string) => (await db.query<{ id: string; merchant_enc: string; status: string }>(
  'SELECT t.id, t.merchant_enc, t.status FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.last4=$1 ORDER BY t.txn_date, t.created_at', [account])).rows
  .map((r) => ({ id: r.id, name: ctx.cipher.decrypt(r.merchant_enc)!, status: r.status }));
const statuses = async (account: string) => (await rows(account)).map((r) => `${r.name} ${r.status}`).sort();
const notices = async () => {
  const out = (await db.query<{ payload: Notice }>(`SELECT payload FROM notifications_outbox WHERE type='anomaly' ORDER BY created_at, id`)).rows.map((r) => r.payload);
  await db.query(`DELETE FROM notifications_outbox`);
  return Promise.all(out.map(async (n) => { const r = await renderNotice(ctx, 'anomaly', n); assert.ok('title' in r); return [r.title, ...r.lines].join('\n'); }));
};

test('the request that became a purchase is counted once, what was added to it is kept, and it is asked once', async () => {
  await scrape('2001', [REQUEST]);
  assert.equal(await reviewDuplicates(ctx), null, 'one row: nothing to ask');
  const old = (await rows('2001'))[0]!.id;
  await db.query(`INSERT INTO notes(txn_id, body_enc) VALUES ($1,'x')`, [old]);
  await scrape('2001', [PURCHASE]);
  assert.deepEqual(await reviewDuplicates(ctx), { asked: 1, merged: 1, unsure: 0 });
  assert.equal(asked()[0]!.a.name, 'בקשה לקנית ני"ע');
  assert.equal(asked()[0]!.firstSeenTogether, false);
  assert.deepEqual(await statuses('2001'), ['513925 נע-קניה pending', 'בקשה לקנית ני"ע voided']);
  const kept = (await rows('2001')).find((r) => r.status === 'pending')!.id;
  assert.equal((await db.query('SELECT 1 FROM notes WHERE txn_id=$1', [kept])).rowCount, 1);
  const [message] = await notices();
  assert.match(message!, /תנועה כפולה אוחדה[\s\S]*נשארה: 513925 נע-קניה · ₪2,173 · 11\/11[\s\S]*לא נספרת: בקשה לקנית/);

  await scrape('2001', [REQUEST, PURCHASE]); // the bank may go on listing both
  assert.equal(await reviewDuplicates(ctx), null);
  assert.deepEqual(await statuses('2001'), ['513925 נע-קניה pending', 'בקשה לקנית ני"ע voided']);

  // The site updates: the purchase is charged, on the same row.
  await scrape('2001', [row('513925 נע-קניה', '11', 'completed')]);
  assert.deepEqual(await statuses('2001'), ['513925 נע-קניה posted', 'בקשה לקנית ני"ע voided']);
});

test('a hidden row that the bank then charges counts again, in place of the pending one', async () => {
  await scrape('2002', [REQUEST]);
  await scrape('2002', [PURCHASE]);
  await reviewDuplicates(ctx);
  await notices();
  await scrape('2002', [row('בקשה לקנית ני"ע', '10', 'completed')]);
  assert.deepEqual(await statuses('2002'), ['513925 נע-קניה voided', 'בקשה לקנית ני"ע posted']);
  assert.match((await notices())[0]!, /חזרה להיספר[\s\S]*הבנק מציג אותה כסופית: בקשה לקנית[\s\S]*הוסתרה: 513925/);
});

test('a charge that arrives under another name hides the pending row', async () => {
  await scrape('2003', [REQUEST]);
  await scrape('2003', [row('513925 נע-קניה', '11', 'completed')]);
  assert.deepEqual(await reviewDuplicates(ctx), { asked: 1, merged: 1, unsure: 0 });
  assert.deepEqual(await statuses('2003'), ['513925 נע-קניה posted', 'בקשה לקנית ני"ע voided']);
  await notices();
});

test('not sure: both stay and you are told; clearly different: nothing happens; neither is asked again', async () => {
  answer = { p: 0.6 };
  await scrape('2004', [REQUEST]);
  await scrape('2004', [PURCHASE]);
  assert.deepEqual(await reviewDuplicates(ctx), { asked: 1, merged: 0, unsure: 1 });
  assert.match((await notices())[0]!, /נספרת פעמיים[\s\S]*לא שיניתי כלום/);
  answer = { p: 0.05 };
  await scrape('2005', [row('סופר א', '10', 'pending', -90), row('בית קפה', '10', 'pending', -90)]);
  assert.deepEqual(await reviewDuplicates(ctx), { asked: 1, merged: 0, unsure: 0 });
  assert.equal(asked()[0]!.firstSeenTogether, true);
  assert.equal(await reviewDuplicates(ctx), null);
  assert.equal((await notices()).length, 0);
  assert.deepEqual((await statuses('2004')).concat(await statuses('2005')).filter((s) => s.endsWith('voided')), []);
});

test('the same name, another sum, another sign or far apart dates are never sent', async () => {
  await scrape('2006', [row('קפה', '10', 'pending', -20), row('קפה', '11', 'pending', -20), row('מסעדה', '10', 'pending', -200), row('החזר', '10', 'pending', 200)]);
  await scrape('2007', [row('אחד', '01', 'pending', -500), row('שתיים', '11', 'pending', -500)]);
  assert.equal(await reviewDuplicates(ctx), null);
  assert.equal(calls.length, 0);
});

test('one purchase replaces only one of two requests', async () => {
  await scrape('2008', [REQUEST, row('בקשה לקניה', '10', 'pending')]);
  answer = { p: 0.05 };
  await reviewDuplicates(ctx); // the two requests themselves
  answer = { p: 0.95 };
  await scrape('2008', [PURCHASE]);
  assert.deepEqual(await reviewDuplicates(ctx), { asked: 2, merged: 1, unsure: 0 });
  assert.equal((await statuses('2008')).filter((s) => s.endsWith('voided')).length, 1);
  await notices();
});

test('undoing it from the action log restores the row, and it is not merged again', async () => {
  await scrape('2009', [REQUEST]);
  await scrape('2009', [PURCHASE]);
  await reviewDuplicates(ctx);
  const hidden = (await rows('2009')).find((r) => r.status === 'voided')!.id;
  const entry = (await db.query<{ id: number }>(`SELECT id FROM audit_log WHERE action='auto_void' AND entity_id=$1`, [hidden])).rows[0]!.id;
  assert.equal((await undoAudit(ctx, { auditId: entry }, 'web')).restored, 1);
  assert.equal(await reviewDuplicates(ctx), null);
  assert.equal((await statuses('2009')).filter((s) => s.endsWith('voided')).length, 0);
  await notices();
});

test('when Gemini does not answer nothing changes, and it is tried again later', async () => {
  answer = new Error('503 overloaded');
  await scrape('2010', [REQUEST]);
  await scrape('2010', [PURCHASE]);
  assert.equal(await reviewDuplicates(ctx), null);
  const tried = calls.length;
  assert.ok(tried > 0);
  assert.equal(await reviewDuplicates(ctx), null);
  assert.equal(calls.length, tried, 'waits before trying again');
  answer = { p: 0.95 };
  clock = new Date(clock.getTime() + 3600_000);
  await db.query(`DELETE FROM ai_cache WHERE key LIKE 'router:%'`);
  assert.deepEqual(await reviewDuplicates(ctx), { asked: 1, merged: 1, unsure: 0 });
  await notices();
});
