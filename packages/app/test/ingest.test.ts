/** The bank's reference number is not unique: it must never make one transaction overwrite another. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { currencyCode, ingestLogin, loadCatalogs, rebuildLedger, silentLogger, type AppContext, type ScrapedTxn } from '../src/index.ts';

let db: Db;
let ctx: AppContext;
let login: string;

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('c'.repeat(64))), userId, log: silentLogger, now: () => new Date('2026-11-23T10:00:00Z') };
  login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'otsarHahayal','עו"ש','x') RETURNING id`, [userId])).rows[0]!.id;
});
after(async () => { await db.close(); });

const row = (amount: number, description: string, identifier: number, extra: Partial<ScrapedTxn> = {}): ScrapedTxn =>
  ({ date: '2026-11-10', processedDate: '2026-11-10', chargedAmount: amount, originalAmount: amount, description, identifier, status: 'completed', ...extra });
const scrape = async (accountNumber: string, txns: ScrapedTxn[]) => ingestLogin(ctx, login, [{ accountNumber, txns }], (await loadCatalogs(db, ctx.userId)).lexicon);
const stored = async (accountNumber: string) => (await db.query<{ amount: string; merchant_enc: string }>(
  `SELECT t.amount::text, t.merchant_enc FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.last4=$1`, [accountNumber])).rows
  .map((r) => `${ctx.cipher.decrypt(r.merchant_enc)} ${Number(r.amount)}`).sort();

test('same reference, same day, different transactions: all are kept, and re-scraping changes nothing', async () => {
  const txns = [row(-7000, 'מקס איט פיננסים', 99012), row(-360, 'ישראכרט', 99012), row(-120, 'ישראכרט', 99012)];
  const first = await scrape('1001', txns);
  assert.equal(first.newCount, 3);
  assert.equal(first.updatedCount, 0);
  assert.deepEqual(await stored('1001'), ['ישראכרט -120', 'ישראכרט -360', 'מקס איט פיננסים -7000']);
  for (const order of [txns, [...txns].reverse()]) {
    const again = await scrape('1001', order);
    assert.deepEqual([again.newCount, again.updatedCount], [0, 0]);
  }
});

test('two identical rows stay two rows', async () => {
  const txns = [row(-10, 'עמלה', 5), row(-10, 'עמלה', 5)];
  assert.equal((await scrape('1002', txns)).newCount, 2);
  assert.equal((await scrape('1002', txns)).newCount, 0);
});

test('a row overwritten by the old bug is repaired and the lost one comes back', async () => {
  // The old bug left exactly this: the first row's name carrying the second row's amount.
  await scrape('1003', [row(-7000, 'מקס איט פיננסים', 99012)]);
  await db.query(`UPDATE transactions SET amount=-360 WHERE account_id IN (SELECT id FROM accounts WHERE last4='1003')`);
  const healed = await scrape('1003', [row(-7000, 'מקס איט פיננסים', 99012), row(-360, 'ישראכרט', 99012)]);
  assert.deepEqual([healed.newCount, healed.updatedCount], [1, 1]);
  assert.deepEqual(await stored('1003'), ['ישראכרט -360', 'מקס איט פיננסים -7000']);
});

test('a corrected amount or a renamed row updates the same transaction', async () => {
  await scrape('1004', [row(-100, 'WOLT', 7)]);
  const corrected = await scrape('1004', [row(-104.5, 'WOLT', 7)]);
  assert.deepEqual([corrected.newCount, corrected.updatedCount], [0, 1]);
  const renamed = await scrape('1004', [row(-104.5, 'WOLT ISRAEL', 7)]);
  assert.equal(renamed.newCount, 0);
  assert.equal((await stored('1004')).length, 1);
});

const statuses = async (last4: string) => (await db.query<{ merchant_enc: string; status: string }>(
  `SELECT t.merchant_enc, t.status FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.last4=$1`, [last4])).rows.map((r) => `${ctx.cipher.decrypt(r.merchant_enc)} ${r.status}`).sort();
const POSTED = row(-3000, 'כספומט בינלאומי אריאל', 77);
const PENDING = row(-3000, 'כספומט', 0, { identifier: null, status: 'pending' });
/** What the old matching left behind: the pending withdrawal and the posted one as two rows. */
const twoRows = async (last4: string) => {
  await scrape(last4, [PENDING]);
  await db.query(`UPDATE transactions SET status='voided' WHERE account_id IN (SELECT id FROM accounts WHERE last4=$1)`, [last4]);
  await scrape(last4, [POSTED]);
  await db.query(`UPDATE transactions SET status='pending' WHERE status='voided' AND account_id IN (SELECT id FROM accounts WHERE last4=$1)`, [last4]);
  assert.deepEqual(await statuses(last4), ['כספומט pending', 'כספומט בינלאומי אריאל posted']);
};

test('a withdrawal already stored twice, pending and posted, is counted once after the next scrape and keeps what the user added', async () => {
  await twoRows('1005');
  const pending = (await db.query<{ id: string }>(`SELECT t.id FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.last4='1005' AND t.status='pending'`)).rows[0]!.id;
  const cat = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE parent_id IS NOT NULL LIMIT 1`)).rows[0]!.id;
  await db.query(`UPDATE transactions SET category_id=$2, category_source='manual', is_excluded=true WHERE id=$1`, [pending, cat]);
  await db.query(`INSERT INTO notes(txn_id, body_enc) VALUES ($1,'x')`, [pending]);
  await db.query(`INSERT INTO transaction_splits(txn_id, amount) VALUES ($1,-1000),($1,-2000)`, [pending]);
  assert.equal((await scrape('1005', [POSTED])).updatedCount, 1);
  assert.deepEqual(await statuses('1005'), ['כספומט voided', 'כספומט בינלאומי אריאל posted']);
  const kept = (await db.query(`SELECT t.category_id, t.category_source, t.is_excluded, (SELECT count(*)::int FROM notes n WHERE n.txn_id=t.id) AS notes, (SELECT count(*)::int FROM transaction_splits s WHERE s.txn_id=t.id) AS splits
    FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.last4='1005' AND t.status='posted'`)).rows[0];
  assert.deepEqual(kept, { category_id: cat, category_source: 'manual', is_excluded: false, notes: 1, splits: 2 });
  assert.equal((await scrape('1005', [POSTED])).updatedCount, 0);
});

test('a second, real withdrawal that the bank still lists as pending is kept', async () => {
  await twoRows('1006');
  await scrape('1006', [POSTED, PENDING]);
  assert.deepEqual(await statuses('1006'), ['כספומט pending', 'כספומט בינלאומי אריאל posted']);
});

test('a posted charge that was pending itself never takes another pending one with it', async () => {
  await scrape('1007', [PENDING]);
  await scrape('1007', [POSTED]);
  assert.deepEqual(await statuses('1007'), ['כספומט בינלאומי אריאל posted']);
  await scrape('1007', [POSTED, PENDING]);
  await scrape('1007', [POSTED]);
  assert.deepEqual(await statuses('1007'), ['כספומט pending', 'כספומט בינלאומי אריאל posted']);
});

test('a currency given as a sign (Cal) is stored as its code, and the books can be rebuilt', async () => {
  await scrape('7070', [
    row(-18.9, 'בית קפה', 7071, { chargedCurrency: '₪', originalCurrency: '₪' }),
    row(-40, 'חנות בחו"ל', 7072, { chargedCurrency: '₪', originalCurrency: '$', originalAmount: -11 }),
  ]);
  const rows = (await db.query<{ currency: string; original_currency: string | null }>(
    `SELECT t.currency, t.original_currency FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.last4='7070' ORDER BY t.amount DESC`)).rows;
  assert.deepEqual(rows.map((r) => [r.currency.trim(), r.original_currency?.trim() ?? null]), [['ILS', null], ['ILS', 'USD']]);
  await db.query(`INSERT INTO fx_rates(date, currency, rate_to_ils, source) VALUES ('2026-11-01','USD',3.7,'test') ON CONFLICT DO NOTHING`);
  await rebuildLedger(ctx);
  assert.deepEqual([currencyCode(' nis '), currencyCode('€'), currencyCode('usd'), currencyCode(''), currencyCode(null)], ['ILS', 'EUR', 'USD', null, null]);
});

test('signs stored before the fix become codes, and the amounts stay as they were', async () => {
  const fs = await import('node:fs');
  const account = (await db.query<{ id: string }>(`SELECT a.id FROM accounts a WHERE a.last4='7070'`)).rows[0]!.id;
  await db.query(`INSERT INTO transactions(account_id, external_id, txn_date, amount, currency, original_amount, original_currency, merchant_enc, status)
    VALUES ($1,'sign-1','2026-11-11',-18.9,'₪',-18.9,'₪',$2,'posted'), ($1,'sign-2','2026-11-12',-40,'₪',-11,'$',$2,'posted'), ($1,'sign-3','2026-11-13',-50,'ILS',-50,'ILS',$2,'posted')`, [account, ctx.cipher.encrypt('x')]);
  await db.query(fs.readFileSync(new URL('../../db/migrations/028_currency_codes.sql', import.meta.url), 'utf8'));
  const rows = (await db.query<{ amount: string; currency: string; original_amount: string | null; original_currency: string | null }>(
    `SELECT amount::text, currency, original_amount::text, original_currency FROM transactions WHERE account_id=$1 AND txn_date IN ('2026-11-11','2026-11-12','2026-11-13') ORDER BY txn_date`, [account])).rows;
  assert.deepEqual(rows.map((r) => [r.amount, r.currency.trim(), r.original_amount, r.original_currency?.trim() ?? null]), [['-18.90', 'ILS', null, null], ['-40.00', 'ILS', '-11.00', 'USD'], ['-50.00', 'ILS', '-50.00', 'ILS']], 'a row without a sign is left as it was');
  await rebuildLedger(ctx);
});
