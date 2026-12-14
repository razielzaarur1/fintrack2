import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey, generateCredentialKeys, sealCredentials, openCredentials } from '@fintrack/crypto';
import {
  createConfirmCode, createPairingCode, getTxnDetail, ingestLogin, loadCatalogs, pairDevice, processTransactions, rebuildLedger, reclassifyApply, reclassifyPreview,
  runFinql, setAmortization, setCategory, silentLogger, undoAudit, verifyConfirmCode, verifyDevice, type AppContext, type ScrapedTxn,
} from '../src/index.ts';

let db: Db;
let ctx: AppContext;
const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString();
const tx = (date: string, amount: number, description: string): ScrapedTxn => ({ date: iso(date), processedDate: iso('2026-11-10'), chargedAmount: amount, originalAmount: amount, description, status: 'completed' });
let ids: string[] = [];

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('d'.repeat(64))), userId, log: silentLogger, now: () => new Date('2026-11-23T09:00:00Z') };
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c','x') RETURNING id`, [userId])).rows[0]!.id;
  const lex = (await loadCatalogs(db, userId)).lexicon;
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1', txns: [
    tx('2026-10-01', -50, 'קפה שכונתי'), tx('2026-10-08', -60, 'קפה שכונתי'), tx('2026-10-15', -55, 'קפה שכונתי'), tx('2026-10-20', -1200, 'ביטוח שנתי'),
  ] }], lex);
  ids = r.changedTxnIds;
  await processTransactions(ctx, ids);
  await rebuildLedger(ctx);
});
after(async () => { await db.close(); });

test('manual category: learns, proposes a rule, previews and applies to similar, undo', async () => {
  const cafe = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE name='בתי קפה'`)).rows[0]!.id;
  const first = await setCategory(ctx, ids[0]!, cafe, 'web', { similar: 'preview' });
  assert.equal(first.similar?.count, 2);
  const applied = await setCategory(ctx, ids[0]!, cafe, 'web', { similar: 'apply', similarToken: first.similar!.token });
  assert.equal(applied.similar?.count, 2);
  const cats = (await db.query<{ category_id: string; category_source: string }>(`SELECT category_id, category_source FROM transactions WHERE id = ANY($1::uuid[])`, [ids.slice(0, 3)])).rows;
  assert.ok(cats.every((c) => c.category_id === cafe && c.category_source === 'manual'));
  const second = await setCategory(ctx, ids[1]!, cafe, 'web');
  assert.ok(second.ruleProposal, 'rule proposed after 2 consistent manual choices');
  await assert.rejects(setCategory(ctx, ids[0]!, cafe, 'web', { similar: 'apply', similarToken: 'stale' }), /השתנתה/);
});

test('reclassify preview → apply with token → undo batch restores', async () => {
  await db.query(`UPDATE transactions SET category_id = (SELECT id FROM categories WHERE system_key='fees'), category_source='legacy' WHERE id=$1`, [ids[3]]);
  const p = await reclassifyPreview(ctx, 'all');
  assert.ok(p.changes.some((c) => c.txnId === ids[3]));
  await assert.rejects(reclassifyApply(ctx, 'all', 'wrong', 'web'), /השתנתה/);
  const r = await reclassifyApply(ctx, 'all', p.token, 'web');
  assert.ok(r.changed >= 1);
  const u = await undoAudit(ctx, { batchId: r.batchId }, 'web');
  assert.ok(u.restored >= 1);
  const back = (await db.query<{ system_key: string }>(`SELECT c.system_key FROM transactions t JOIN categories c ON c.id=t.category_id WHERE t.id=$1`, [ids[3]])).rows[0]!;
  assert.equal(back.system_key, 'fees');
});

test('custom amortization must add up; detail explains ledger', async () => {
  await assert.rejects(setAmortization(ctx, ids[3]!, [{ month: '2026-10', amount: -100 }], 'web'), /חייב להיות שווה/);
  await setAmortization(ctx, ids[3]!, [{ month: '2026-10', amount: -600 }, { month: '2026-12', amount: -300 }, { month: '2027-03', amount: -300 }], 'web');
  await rebuildLedger(ctx);
  const d = await getTxnDetail(ctx, ids[3]!);
  assert.equal(d!.ledger.length, 3);
  assert.ok(d!.classification, 'trace present');
  assert.ok(d!.history.length > 0);
});

test('FinQL through the service with verification', async () => {
  const r = await runFinql(ctx, db, `metric "קפה" where category = "בתי קפה" value sum(spend) period all`, { verify: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (r.ok) {
    assert.equal(r.metrics[0]!.verified, true);
    assert.equal(r.metrics[0]!.rows[0]!.value, 165);
  }
  const bad = await runFinql(ctx, db, `metric "x" where category = "קפה" value sum(spend)`);
  assert.equal(bad.ok, false);
});

test('pairing and confirm codes', async () => {
  const { code } = await createPairingCode(ctx, 'telegram');
  const { token } = await pairDevice(ctx, code, 'טלפון', 'test');
  assert.ok(await verifyDevice(ctx, token));
  assert.equal(await verifyDevice(ctx, 'x'.repeat(40)), null);
  await assert.rejects(pairDevice(ctx, code, 'שוב', null), /לא תקין/);
  const c = await createConfirmCode(ctx, 'hard_delete', { id: 'a' });
  await assert.rejects(verifyConfirmCode(ctx, c.id, c.code, 'hard_delete', { id: 'b' }), /אחרת/);
  await assert.rejects(verifyConfirmCode(ctx, c.id, '000000' === c.code ? '111111' : '000000', 'hard_delete', { id: 'a' }), /שגוי/);
  await verifyConfirmCode(ctx, c.id, c.code, 'hard_delete', { id: 'a' });
  await assert.rejects(verifyConfirmCode(ctx, c.id, c.code, 'hard_delete', { id: 'a' }), /פג/);
});

test('credentials envelope: public encrypts, only private decrypts', () => {
  const k = generateCredentialKeys();
  const sealed = sealCredentials(k.publicPem, { username: 'u', password: 'p@ss' });
  assert.ok(!sealed.includes('p@ss'));
  assert.deepEqual(openCredentials(k.privatePem, sealed), { username: 'u', password: 'p@ss' });
  assert.throws(() => openCredentials(generateCredentialKeys().privatePem, sealed));
});
