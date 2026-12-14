/** The reported case: a card purchase and its refund, and the two bank lines that pay and return them. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { decideLink, getTxnDetail, ingestLogin, loadCatalogs, processTransactions, rebuildLedger, setCategory, silentLogger, type AppContext, type ScrapedTxn } from '../src/index.ts';

let db: Db;
let ctx: AppContext;
let ids: Record<'buy' | 'back' | 'bankOut' | 'bankIn' | 'salaryLike', string>;

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('a'.repeat(64))), userId, log: silentLogger, now: () => new Date('2026-11-25T10:00:00Z') };
  const login = async (code: string) => (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,$2,$2,'x') RETURNING id`, [userId, code])).rows[0]!.id;
  const row = (date: string, posted: string, amount: number, description: string): ScrapedTxn => ({ date, processedDate: posted, chargedAmount: amount, originalAmount: amount, originalCurrency: 'ILS', description, status: 'completed' });
  const lex = (await loadCatalogs(db, userId)).lexicon;
  // Both card rows share one charge date, next to another purchase – so no statement total equals the bank lines.
  const card = await ingestLogin(ctx, await login('max'), [{ accountNumber: '9324', txns: [
    row('2026-10-15', '2026-10-18', -180.97, 'ALIEXPRESS LUXEMBOURG LU'),
    row('2026-10-15', '2026-10-18', 180.97, 'ALIEXPRESS LUXEMBOURG LU'),
    row('2026-10-14', '2026-10-18', -55, 'חנות אחרת'),
  ] }], lex);
  const bank = await ingestLogin(ctx, await login('otsarHahayal'), [{ accountNumber: '7705', txns: [
    row('2026-10-18', '2026-10-18', -180.97, 'מקס איט פיננסים'),
    row('2026-10-20', '2026-10-20', 180.97, 'מקס איט פיננסים'),
    row('2026-10-20', '2026-10-20', 999, 'מקס איט פיננסים'),          // no card credit of this amount: must stay as it is
  ] }], lex);
  await processTransactions(ctx, [...card.changedTxnIds, ...bank.changedTxnIds]);
  await rebuildLedger(ctx);
  const find = async (kind: string, amount: number) => (await db.query<{ id: string }>(
    'SELECT t.id FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.kind=$1 AND t.amount=$2', [kind, amount])).rows[0]!.id;
  ids = { buy: await find('credit_card', -180.97), back: await find('credit_card', 180.97), bankOut: await find('checking', -180.97), bankIn: await find('checking', 180.97), salaryLike: await find('checking', 999) };
});
after(async () => { await db.close(); });

const txn = async (id: string) => (await db.query<{ tx_kind: string; category_id: string; category_source: string }>('SELECT tx_kind, category_id, category_source FROM transactions WHERE id=$1', [id])).rows[0]!;
const counted = async (id: string) => Number((await db.query<{ n: string }>('SELECT count(*)::text AS n FROM ledger_entries WHERE txn_id=$1', [id])).rows[0]!.n) > 0;
const link = async (type: string, a: string, b: string) => (await db.query<{ status: string }>('SELECT status FROM transaction_links WHERE type=$1 AND a_id=$2 AND b_id=$3', [type, a, b])).rows[0]?.status;

test('all four are linked: each bank line to its card row, and the refund to the purchase', async () => {
  assert.equal(await link('settles_statement', ids.bankOut, ids.buy), 'confirmed');
  assert.equal(await link('settles_statement', ids.bankIn, ids.back), 'confirmed');
  assert.equal(await link('refund_of', ids.back, ids.buy), 'confirmed');
});

test('the card rows are counted, the two bank lines are not – so nothing is counted twice or as income', async () => {
  assert.deepEqual([await counted(ids.buy), await counted(ids.back), await counted(ids.bankOut), await counted(ids.bankIn)], [true, true, false, false]);
  assert.equal((await txn(ids.bankIn)).tx_kind, 'card_settlement');
  const net = (await db.query<{ s: string }>('SELECT COALESCE(sum(amount_ils),0)::text AS s FROM ledger_entries WHERE txn_id = ANY($1::uuid[])', [[ids.buy, ids.back, ids.bankOut, ids.bankIn]])).rows[0]!.s;
  assert.equal(Number(net), 0);
});

test('a card-company credit with no matching card credit is left alone', async () => {
  assert.equal((await txn(ids.salaryLike)).tx_kind, 'income');
  assert.equal(await counted(ids.salaryLike), true);
});

test('the refund shares the purchase category, also after you change it, and re-processing keeps everything', async () => {
  assert.equal((await txn(ids.back)).category_id, (await txn(ids.buy)).category_id);
  const target = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE name='קניות אונליין'`)).rows[0]!.id;
  await setCategory(ctx, ids.buy, target, 'web');
  assert.equal((await txn(ids.back)).category_id, target);
  await processTransactions(ctx, 'all');
  await processTransactions(ctx, []);
  await rebuildLedger(ctx);
  assert.equal((await txn(ids.bankIn)).tx_kind, 'card_settlement', 'kind detection must not turn it back into income');
  assert.equal((await txn(ids.back)).category_id, target);
  assert.equal(Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM transaction_links WHERE status='confirmed'`)).rows[0]!.n), 3, 'no duplicate links');
});

test('any one of the four shows the whole group, and which of them are counted', async () => {
  const d = (await getTxnDetail(ctx, ids.bankIn))!;
  assert.deepEqual(d.linkGroup.map((x) => [x.id, x.counted]).sort(), [[ids.buy, true], [ids.back, true], [ids.bankOut, false], [ids.bankIn, false]].sort());
});

test('disconnecting a bank credit makes it income again, and it is not reconnected', async () => {
  const id = (await db.query<{ id: string }>(`SELECT id FROM transaction_links WHERE type='settles_statement' AND a_id=$1`, [ids.bankIn])).rows[0]!.id;
  await decideLink(ctx, id, 'rejected', 'web');
  await rebuildLedger(ctx);
  await processTransactions(ctx, []);
  assert.equal((await txn(ids.bankIn)).tx_kind, 'income');
  assert.equal(await link('settles_statement', ids.bankIn, ids.back), 'rejected');
});
