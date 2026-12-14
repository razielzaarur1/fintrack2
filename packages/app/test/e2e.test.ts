import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { getTxnDetail, updateTxnFields, ingestLogin, loadCatalogs, patchSettings, processTransactions, rebuildLedger, silentLogger, undoAudit, type AppContext, type ScrapedTxn } from '../src/index.ts';

let db: Db;
let ctx: AppContext;
let bankLogin: string;
let cardLogin: string;

const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString(); // scraper style: local midnight as instant

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('b'.repeat(64))), userId, log: silentLogger, now: () => new Date('2026-11-23T10:00:00Z') };
  bankLogin = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'otsarHahayal','עו"ש','x') RETURNING id`, [userId])).rows[0]!.id;
  cardLogin = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','מקס','x') RETURNING id`, [userId])).rows[0]!.id;
  await patchSettings(ctx, { general: { monthStartDay: 10 } }, 'system');
});

after(async () => { await db.close(); });

const card = (date: string, posted: string, amount: number, description: string, extra: Partial<ScrapedTxn> = {}): ScrapedTxn =>
  ({ date: iso(date), processedDate: iso(posted), chargedAmount: amount, originalAmount: amount, originalCurrency: 'ILS', description, status: 'completed', ...extra });
const bank = (date: string, amount: number, description: string, extra: Partial<ScrapedTxn> = {}): ScrapedTxn =>
  ({ date: iso(date), processedDate: iso(date), chargedAmount: amount, originalAmount: amount, description, status: 'completed', ...extra });

test('full pipeline: scrape → link → classify → ledger counts every shekel once', async () => {
  const lex = (await loadCatalogs(db, ctx.userId)).lexicon;
  const c = await ingestLogin(ctx, cardLogin, [{ accountNumber: '4321', txns: [
    card('2026-10-12', '2026-11-10', -100, 'WOLT'),
    card('2026-10-20', '2026-11-10', -400, 'שופרסל דיל 123'),
    card('2026-10-25', '2026-11-10', -250, 'KSP', { installments: { number: 1, total: 3 } }),
    card('2026-11-01', '2026-11-10', 50, 'ביטול עסקה WOLT'),
    card('2026-11-15', '2026-11-15', -30, 'פנגו'),                     // immediate mid-month charge
    card('2026-11-18', '2026-12-10', -200, 'מסעדת טאבון', { status: 'pending' }),
  ] }], lex);
  assert.equal(c.newCount, 6);
  const b = await ingestLogin(ctx, bankLogin, [{ accountNumber: '111-222', balance: 15000, txns: [
    bank('2026-11-06', 12000, 'משכורת אקמה בע"מ'),
    bank('2026-11-10', -700, 'מקס איט פיננסים'),                   // settles the 10/11 statement: 100+400+250-50
    bank('2026-11-14', -1900, 'הראל פנסיה וגמל'),
    bank('2026-11-16', -500, 'משיכת מזומן כספומט'),
  ] }], lex);
  assert.equal(b.newCount, 4);

  const p = await processTransactions(ctx, [...c.changedTxnIds, ...b.changedTxnIds]);
  assert.ok(p.links.linked >= 1, JSON.stringify(p.links));
  const settle = (await db.query<{ status: string; reason: { explanation: string } }>(`SELECT status, reason FROM transaction_links WHERE type='settles_statement'`)).rows;
  assert.equal(settle.length, 1);
  assert.equal(settle[0]!.status, 'confirmed');

  const refundLink = (await db.query<{ status: string }>(`SELECT status FROM transaction_links WHERE type='refund_of'`)).rows;
  assert.equal(refundLink.length, 1);

  const l = await rebuildLedger(ctx);
  assert.deepEqual(l.problems, []);
  const totals = (await db.query<{ month_key: string; bucket: string; s: string }>(`SELECT month_key, bucket, sum(amount_ils)::text AS s FROM ledger_entries GROUP BY 1,2 ORDER BY 1,2`)).rows;
  const get = (m: string, bk: string) => Number(totals.find((t) => t.month_key === m && t.bucket === bk)?.s ?? 0);
  // October fin. month (10/10–9/11): wolt -100, shufersal -400, ksp -250, refund +50 → -700 ; salary 6/11 is in October too
  assert.equal(get('2026-10', 'expense'), -700);
  assert.equal(get('2026-10', 'income'), 12000);
  // November: pango -30, pending -200, pension -1900, cash -500 ; the -700 bank charge is NOT counted
  assert.equal(get('2026-11', 'expense'), -2630);

  // real balance stored (no overdraft limit configured)
  const bal = (await db.query<{ balance_actual: string }>('SELECT balance_actual FROM balances')).rows[0]!;
  assert.equal(Number(bal.balance_actual), 15000);

  // Classification explained
  const wolt = (await db.query<{ category_id: string; classification_trace_id: string }>(`SELECT category_id, classification_trace_id FROM transactions WHERE amount = -100`)).rows[0]!;
  const trace = (await db.query<{ trace_enc: string }>('SELECT trace_enc FROM classification_traces WHERE id=$1', [wolt.classification_trace_id])).rows[0]!;
  const tr = ctx.cipher.decryptJson<{ decidedBy: string; evidence: unknown[] }>(trace.trace_enc)!;
  assert.match(tr.decidedBy, /ראיות/);
  assert.ok(tr.evidence.length > 0);
});

test('pending becomes posted on the same row and keeps manual edits', async () => {
  const lex = (await loadCatalogs(db, ctx.userId)).lexicon;
  const pend = (await db.query<{ id: string }>(`SELECT id FROM transactions WHERE status='pending'`)).rows[0]!;
  const cat = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE name='בתי קפה'`)).rows[0]!.id;
  await db.query(`UPDATE transactions SET category_id=$2, category_source='manual' WHERE id=$1`, [pend.id, cat]);
  const r = await ingestLogin(ctx, cardLogin, [{ accountNumber: '4321', txns: [
    card('2026-11-18', '2026-12-10', -205, 'מסעדת טאבון', { identifier: 'X99' }),
  ] }], lex);
  assert.deepEqual(r.changedTxnIds, [pend.id]);
  const row = (await db.query<{ status: string; amount: string; category_id: string; category_source: string }>('SELECT status, amount, category_id, category_source FROM transactions WHERE id=$1', [pend.id])).rows[0]!;
  assert.equal(row.status, 'posted');
  assert.equal(Number(row.amount), -205);
  assert.equal(row.category_source, 'manual');
  assert.equal(row.category_id, cat);
  const count = (await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM transactions`)).rows[0]!;
  assert.equal(Number(count.n), 10, 'no duplicate row');
});

test('re-scraping the same data changes nothing', async () => {
  const lex = (await loadCatalogs(db, ctx.userId)).lexicon;
  const r = await ingestLogin(ctx, bankLogin, [{ accountNumber: '111-222', txns: [bank('2026-11-06', 12000, 'משכורת אקמה בע"מ')] }], lex);
  assert.equal(r.newCount, 0);
  assert.equal(r.updatedCount, 0);
});

test('reclassification run can be undone as a batch', async () => {
  const before = (await db.query<{ id: string; category_id: string }>(`SELECT id, category_id FROM transactions ORDER BY id`)).rows;
  const batchId = (await db.query<{ id: string }>(`INSERT INTO change_batches(user_id, kind) VALUES ($1,'test') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const fees = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE system_key='fees'`)).rows[0]!.id;
  for (const t of before) {
    await db.query(`INSERT INTO audit_log(user_id, actor, action, entity, entity_id, before, after, batch_id) VALUES ($1,'system','classify','transaction',$2,$3,$4,$5)`,
      [ctx.userId, t.id, JSON.stringify({ category_id: t.category_id }), JSON.stringify({ category_id: fees }), batchId]);
    await db.query(`UPDATE transactions SET category_id=$2 WHERE id=$1`, [t.id, fees]);
  }
  const u = await undoAudit(ctx, { batchId }, 'web');
  assert.equal(u.restored, before.length);
  const after = (await db.query<{ id: string; category_id: string }>(`SELECT id, category_id FROM transactions ORDER BY id`)).rows;
  assert.deepEqual(after, before);
});

test('a card bill link shows what is on both sides', async () => {
  const bankLine = (await db.query<{ a_id: string }>(`SELECT a_id FROM transaction_links WHERE type='settles_statement'`)).rows[0]!.a_id;
  const d = (await getTxnDetail(ctx, bankLine))!;
  const st = d.links.find((l) => l.type === 'settles_statement')!.statement!;
  assert.ok(st.items.length >= 3 && st.items.every((i) => i.id && i.merchant && i.date), JSON.stringify(st));
  assert.equal(st.bankTxn?.id, bankLine);
  const fromCard = (await getTxnDetail(ctx, st.items[0]!.id))!;
  assert.equal(fromCard.chargedIn?.bankTxn?.id, bankLine, 'a card purchase leads back to the bank line that paid for it');
});

test('marking as reviewed closes the question in the review queue, and it stays closed', async () => {
  const id = (await db.query<{ id: string }>(`SELECT id FROM transactions WHERE category_source <> 'manual' AND status <> 'voided' LIMIT 1`)).rows[0]!.id;
  await db.query(`INSERT INTO review_items(user_id, kind, dedupe_key, txn_id, data) VALUES ($1,'low_confidence',$2,$3,'{}') ON CONFLICT (dedupe_key) DO UPDATE SET status='open'`, [ctx.userId, `classify:${id}`, id]);
  await updateTxnFields(ctx, id, { is_reviewed: true }, 'web');
  await processTransactions(ctx, [id]);
  const open = (await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM review_items WHERE txn_id=$1 AND status='open'`, [id])).rows[0]!.n;
  assert.equal(open, '0');
});
