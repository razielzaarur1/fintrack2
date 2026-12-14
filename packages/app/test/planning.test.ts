import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { computeForecast, detectAndStoreRecurring, ingestLogin, loadCatalogs, monitorAndAlert, patchSettings, processTransactions, runChecks, refreshExchangeRates, renderNotice, type Notice, silentLogger, type AppContext, type ScrapedTxn } from '../src/index.ts';

let db: Db;
let ctx: AppContext;
const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString();
const tx = (date: string, amount: number, description: string, posted = date, extra: Partial<ScrapedTxn> = {}): ScrapedTxn =>
  ({ date: iso(date), processedDate: iso(posted), chargedAmount: amount, originalAmount: amount, description, status: 'completed', ...extra });

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('c'.repeat(64))), userId, log: silentLogger, now: () => new Date('2026-11-23T09:00:00Z') };
  await patchSettings(ctx, { recurring: { requireApproval: false }, forecast: { alertDaysBeforeCharge: 10 }, notifications: { quietHours: { enabled: false } } }, 'system');
});
after(async () => { await db.close(); });

test('recurring detection, price-up alert, card > balance alert with salary after the charge', async () => {
  const bankLogin = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'leumi','b','x') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const cardLogin = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'visaCal','c','x') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const lex = (await loadCatalogs(db, ctx.userId)).lexicon;
  const bankTx = [
    ...['2026-08', '2026-09', '2026-10', '2026-11'].map((m) => tx(`${m}-05`, -5500, 'NETFLIX.COM')),
    ...['2026-08', '2026-09', '2026-10'].map((m) => tx(`${m}-07`, 1200000, 'משכורת חברה בע"מ')),
  ];
  bankTx[3] = tx('2026-11-05', -6000, 'NETFLIX.COM'); // price up this month
  const b = await ingestLogin(ctx, bankLogin, [{ accountNumber: '1', balance: 3000, txns: bankTx }], lex);
  const c = await ingestLogin(ctx, cardLogin, [{ accountNumber: '9', txns: [tx('2026-11-15', -8000, 'IKEA', '2026-12-02')] }], lex);
  await processTransactions(ctx, [...b.changedTxnIds, ...c.changedTxnIds]);

  const r = await detectAndStoreRecurring(ctx);
  assert.ok(r.created >= 2, JSON.stringify(r));
  // netflix history before this month is 55 → mark last seen from October so the November 60 is an increase
  await db.query(`UPDATE recurring_items SET last_seen_amount = 5500, last_seen_date='2026-10-05' WHERE kind='standing_order'`);
  await db.query(`UPDATE expected_income SET last_seen_date='2026-10-07'`);
  const alerts = await monitorAndAlert(ctx);
  assert.ok(alerts >= 1);
  const types = (await db.query<{ type: string }>('SELECT type FROM notifications_outbox')).rows.map((x) => x.type);
  assert.ok(types.includes('recurring_price_up'), types.join(','));
  assert.ok(types.includes('salary_missing'), types.join(','));

  const f = await computeForecast(ctx, { alert: true });
  assert.equal(f.length, 1);
  const kinds = f[0]!.alerts.map((a) => a.type);
  assert.ok(kinds.includes('card_over_balance'), JSON.stringify(f[0]!.alerts));
  const n = (await db.query<{ payload: Notice }>(`SELECT payload FROM notifications_outbox WHERE type='card_over_balance'`)).rows[0]!;
  const sent = await renderNotice(ctx, 'card_over_balance', n.payload);
  assert.ok('lines' in sent);
  assert.match(sent.lines.join('\n'), /חסרים לכיסוי: ₪/);
  assert.match(sent.lines.join('\n'), /הכנסה שנכנסת רק אחרי החיוב: /);

  const ch = await runChecks(ctx);
  assert.ok(ch.created >= 0);
});

test('forecast: a warning is never worse than the chart; averages stay in months where the card already lists instalments', async () => {
  const own = await createTestDb();
  try {
    const userId = await own.tx((q) => bootstrap(q));
    const c2: AppContext = { ...ctx, db: own, userId };
    const bankLogin = (await own.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'leumi','b','x') RETURNING id`, [userId])).rows[0]!.id;
    const cardLogin = (await own.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c','x') RETURNING id`, [userId])).rows[0]!.id;
    const lex = (await loadCatalogs(own, userId)).lexicon;
    // A salary that was detected but not approved yet, and a large fixed debit.
    await ingestLogin(c2, bankLogin, [{ accountNumber: '1', balance: 5000, txns: ['2026-08', '2026-09', '2026-10'].map((m) => tx(`${m}-09`, 20000, 'משכורת חברה בע"מ')) }], lex);
    const acc = (await own.query<{ id: string }>(`SELECT id FROM accounts WHERE kind='checking'`)).rows[0]!.id;
    await own.query(`UPDATE accounts SET overdraft_limit=10000 WHERE id=$1`, [acc]);
    await own.query(`INSERT INTO expected_income(user_id, account_id, merchant_signature, display_name_enc, day_from, day_to, amount_typical, confidence, status) VALUES ($1,$2,'s',$3,9,9,20000,0.9,'pending')`, [userId, acc, c2.cipher.encrypt('משכורת')]);
    await own.query(`INSERT INTO recurring_items(user_id, account_id, merchant_signature, display_name_enc, kind, direction, frequency, day_of_month, amount_typical, source, status) VALUES ($1,$2,'r',$3,'standing_order','debit','monthly',15,6000,'manual','active')`, [userId, acc, c2.cipher.encrypt('שכר דירה')]);
    // Three past bills of 3,000 on the 10th, a known next bill, and a later date that lists only an instalment.
    const bill = (m: string) => [1, 2, 3].map((i) => tx(`${m}-0${i}`, -1000, `קניה ${m} ${i}`, `${m}-10`));
    await ingestLogin(c2, cardLogin, [{ accountNumber: '9', txns: [...bill('2026-09'), ...bill('2026-10'), ...bill('2026-11'),
      tx('2026-11-20', -500, 'קניה קרובה', '2026-12-10'),
      tx('2026-06-01', -200, 'מקרר', '2027-01-10', { type: 'installments', installments: { number: 8, total: 12 } })] }], lex);
    await own.query(`UPDATE accounts SET funding_account_id=$1, billing_day=10 WHERE kind='credit_card'`, [acc]);

    const f = (await computeForecast(c2, { horizonDays: 180 }))[0]!;
    assert.deepEqual(f.alerts.filter((a) => a.type !== 'card_over_balance'), [], JSON.stringify(f.alerts));
    for (const a of f.alerts) assert.ok(f.lowest.balance <= 0, JSON.stringify(a));
    const jan = f.days.flatMap((d) => d.events).filter((e) => e.date.startsWith('2027-01') && (e.source === 'card' || e.source === 'card_estimate'));
    const total = -jan.reduce((s, e) => s + e.amount, 0);
    assert.equal(total, 20000 + 300000 - 0, JSON.stringify(jan));
  } finally { await own.close(); }
});

test('exchange rates: an old trip is backfilled in short blocks; a currency without a rate is reported', async () => {
  const own = await createTestDb();
  try {
    const userId = await own.tx((q) => bootstrap(q));
    const c2: AppContext = { ...ctx, db: own, userId };
    const login = (await own.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c','x') RETURNING id`, [userId])).rows[0]!.id;
    const lex = (await loadCatalogs(own, userId)).lexicon;
    const abroad = (date: string, cur: string) => tx(date, -370, `ABROAD ${cur} ${date}`, date, { originalAmount: -100, originalCurrency: cur, chargedCurrency: 'ILS' });
    await ingestLogin(c2, login, [{ accountNumber: '9', txns: [abroad('2024-10-20', 'THB'), abroad('2025-01-10', 'THB'), abroad('2024-11-05', 'LKR'), abroad('2026-01-08', 'EUR')] }], lex);
    const asked: string[] = [];
    const fake = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('boi.org.il')) return new Response('{"exchangeRates":[]}');
      asked.push(u);
      const m = /app\/(\d{4}-\d\d-\d\d)\.\.(\d{4}-\d\d-\d\d)\?from=(\w+)/.exec(u)!;
      assert.ok(Date.parse(m[2]!) - Date.parse(m[1]!) <= 75 * 86400_000, u);
      if (m[3] === 'LKR') return new Response('{}', { status: 404 });
      const rates: Record<string, { ILS: number }> = {};
      for (let t = Date.parse(m[1]!); t <= Date.parse(m[2]!); t += 86400_000) rates[new Date(t).toISOString().slice(0, 10)] = { ILS: 3.5 };
      return new Response(JSON.stringify({ rates }));
    }) as typeof fetch;
    const r = await refreshExchangeRates(c2, fake);
    assert.equal(r.applied, 3, JSON.stringify({ r, asked }));
    assert.deepEqual(r.missing, { LKR: 1 });
  } finally { await own.close(); }
});
