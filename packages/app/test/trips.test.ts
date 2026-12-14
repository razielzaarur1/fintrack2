import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { ingestLogin, loadCatalogs, processTransactions, rebuildLedger, setTripTransactions, silentLogger, tripCandidates, updateTxnFields, type AppContext } from '../src/index.ts';

let db: Db;
let ctx: AppContext;
let trip: string;
let ids: string[];

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('d'.repeat(64))), userId, log: silentLogger, now: () => new Date('2026-11-23T10:00:00Z') };
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c','x') RETURNING id`, [userId])).rows[0]!.id;
  const row = (date: string, amount: number, description: string, extra: Record<string, unknown> = {}) => ({ date, processedDate: '2026-11-10', chargedAmount: amount, originalAmount: amount, originalCurrency: 'ILS', description, status: 'completed', ...extra });
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1', txns: [
    row('2026-08-20', -2400, 'אל על'),                                          // flights, two months ahead, in shekels
    row('2026-09-02', -900, 'BOOKING.COM'),
    row('2026-09-15', -300, 'שופרסל'),                                           // ordinary shopping before the trip
    row('2026-10-21', -250, 'מסעדת הנמל'),
    row('2026-10-22', -180, 'GYG ATTRACTION', { originalAmount: -45, originalCurrency: 'EUR' }),
    row('2026-10-23', -120, 'עיריית אריאל ארנונה'),
  ] }], (await loadCatalogs(db, userId)).lexicon);
  ids = r.changedTxnIds;
  await processTransactions(ctx, ids);
  await rebuildLedger(ctx);
  trip = (await db.query<{ id: string }>(`INSERT INTO trips(user_id, name, start_date, end_date) VALUES ($1,'יוון','2026-10-20','2026-10-27') RETURNING id`, [userId])).rows[0]!.id;
});
after(async () => { await db.close(); });

const byName = async () => new Map((await tripCandidates(ctx, trip, 90)).items.map((x) => [x.merchant!, x]));

test('suggests bookings made months ahead and spending during the trip, not ordinary bills', async () => {
  const m = await byName();
  assert.equal(m.get('אל על')?.suggestion, 'strong');
  assert.equal(m.get('אל על')?.when, 'before');
  assert.equal(m.get('BOOKING.COM')?.suggestion, 'strong');
  assert.equal(m.get('שופרסל')?.suggestion, null, 'listed, so it can be added by hand, but not suggested');
  assert.equal(m.get('מסעדת הנמל')?.suggestion, 'likely');
  assert.equal(m.get('GYG ATTRACTION')?.suggestion, 'strong');
  assert.equal(m.get('עיריית אריאל ארנונה')?.suggestion, null);
  assert.equal((await tripCandidates(ctx, trip, 30)).items.some((x) => x.merchant === 'אל על'), false, 'the look-back window is respected');
});

test('add and remove; what was removed stays out; the total follows the statistics', async () => {
  const m = await byName();
  await setTripTransactions(ctx, trip, ['אל על', 'מסעדת הנמל', 'GYG ATTRACTION'].map((n) => m.get(n)!.id), [], 'web');
  await rebuildLedger(ctx);
  assert.equal((await tripCandidates(ctx, trip, 90)).spent, 2830);
  const gyg = m.get('GYG ATTRACTION')!.id;
  await setTripTransactions(ctx, trip, [], [gyg], 'web');
  await processTransactions(ctx, ids);   // a later scrape or reclassification must not bring it back
  await rebuildLedger(ctx);
  const now = await tripCandidates(ctx, trip, 90);
  assert.equal(now.items.find((x) => x.id === gyg)!.selected, false);
  assert.equal(now.spent, 2650);
  // Removing it from the transaction window is remembered the same way.
  await updateTxnFields(ctx, m.get('אל על')!.id, { trip_id: null }, 'web');
  assert.equal(Number((await db.query<{ n: string }>('SELECT count(*)::text AS n FROM trip_exclusions WHERE trip_id=$1', [trip])).rows[0]!.n), 2);
  await setTripTransactions(ctx, trip, [gyg], [], 'web');
  assert.equal((await byName()).get('GYG ATTRACTION')!.selected, true);
});
