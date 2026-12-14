import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { compareWithLegacy, importLegacy, ingestLogin, loadCatalogs, processTransactions, rebuildLedger, silentLogger, type AppContext } from '../src/index.ts';

test('legacy import: dry run changes nothing; real import keeps ids, manual stays manual; first scrape adopts instead of duplicating', async () => {
  const old = await createTestDb({ migrate: false });
  await old.query(`
    CREATE TABLE bank_accounts (id uuid PRIMARY KEY, bank_company text, display_name text, account_number text, balance numeric, is_active boolean, billing_day int, include_in_expenses boolean, show_balance boolean, initial_balance numeric, last_scraped_at timestamptz);
    CREATE TABLE transactions (id uuid PRIMARY KEY, account_id uuid, external_id text, date date, processed_date date, effective_date date, amount numeric, currency text, original_currency text, status text,
      description text, merchant_name text, category text, is_manual_category boolean, is_reviewed boolean, is_flagged boolean, is_ignored boolean, is_cc_billing boolean, user_description text, amortization_months int, raw_data jsonb, created_at timestamptz);
    CREATE TABLE transaction_notes (id uuid PRIMARY KEY, transaction_id uuid, note text, created_at timestamptz);
    CREATE TABLE user_category_rules (id uuid PRIMARY KEY, merchant_pattern text, category text, sub_category text, match_type text, is_active boolean);
  `);
  await old.query(`INSERT INTO bank_accounts VALUES ('11111111-1111-1111-1111-111111111111','max','מקס','****4321',0,true,10,true,true,0,null)`);
  await old.query(`INSERT INTO transactions VALUES
    ('22222222-2222-2222-2222-222222222221','11111111-1111-1111-1111-111111111111','x1','2026-10-05',null,null,-120,'ILS',null,'completed','WOLT','WOLT','מסעדות ופאבים',true,true,false,false,false,null,1,null,null),
    ('22222222-2222-2222-2222-222222222222','11111111-1111-1111-1111-111111111111','x2','2026-10-07',null,null,-1200,'ILS',null,'completed','ביטוח שנתי','ביטוח שנתי','קטגוריה שנמחקה',false,false,false,false,false,null,12,null,null)`);
  await old.query(`INSERT INTO transaction_notes VALUES ('33333333-3333-3333-3333-333333333333','22222222-2222-2222-2222-222222222221','הערה ישנה',null)`);
  await old.query(`INSERT INTO user_category_rules VALUES ('44444444-4444-4444-4444-444444444444','שופרסל','קניות','סופר ומכולת','contains',true)`);

  const db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  const ctx: AppContext = { db, cipher: new FieldCipher(parseDataKey('a1'.repeat(32))), userId, log: silentLogger, now: () => new Date('2026-11-23T09:00:00Z') };

  const dry = await importLegacy(ctx, old, { dryRun: true });
  assert.equal(dry.transactions, 2);
  assert.equal((await db.query<{ n: string }>('SELECT count(*)::text AS n FROM transactions')).rows[0]!.n, '0', 'dry run wrote nothing');

  const rep = await importLegacy(ctx, old, { dryRun: false });
  assert.equal(rep.transactions, 2);
  assert.equal(rep.manualKept, 1);
  assert.deepEqual(rep.unknownCategories, { 'קטגוריה שנמחקה': 1 });
  assert.equal(rep.notes, 1);
  assert.equal(rep.rules, 1);
  const again = await importLegacy(ctx, old, { dryRun: false });
  assert.equal(again.transactions, 0, 'idempotent');
  const amort = (await db.query<{ entries: unknown[] }>('SELECT entries FROM amortization_schedules')).rows[0]!;
  assert.equal(amort.entries.length, 12);

  // A real login for the same card adopts the imported account and the imported transaction.
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','מקס','x') RETURNING id`, [userId])).rows[0]!.id;
  const lex = (await loadCatalogs(db, userId)).lexicon;
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1234-4321', txns: [{ date: '2026-10-05', chargedAmount: -120, description: 'WOLT', status: 'completed' }] }], lex);
  assert.equal(r.newCount, 0, 'no duplicate');
  assert.equal(r.accountIds[0], '11111111-1111-1111-1111-111111111111', 'imported account adopted');
  const t = (await db.query<{ category_source: string; external_id: string }>(`SELECT category_source, external_id FROM transactions WHERE id='22222222-2222-2222-2222-222222222221'`)).rows[0]!;
  assert.equal(t.category_source, 'manual');
  assert.ok(!t.external_id.startsWith('legacy:'), 'external id upgraded to the new scheme');

  await processTransactions(ctx, 'all');
  await rebuildLedger(ctx);
  const cmp = await compareWithLegacy(ctx, old, ['2026-10']);
  assert.equal(cmp[0]!.oldExpense, 1320);
  assert.ok(cmp[0]!.newExpense < 1320, 'amortized insurance spreads out of October');
  await old.close(); await db.close();
});
