import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { afterDataChange, ingestLogin, loadCatalogs, runFinql, silentLogger, SYSTEM_WIDGETS, type AppContext } from '../src/index.ts';

test('every built-in widget runs and verifies (SQL == independent JS)', async () => {
  const db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  const ctx: AppContext = { db, cipher: new FieldCipher(parseDataKey('b2'.repeat(32))), userId, log: silentLogger, now: () => new Date('2026-11-23T09:00:00Z') };
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c','x') RETURNING id`, [userId])).rows[0]!.id;
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1', balance: 100, txns: [
    { date: '2026-10-05', processedDate: '2026-11-10', chargedAmount: -120, description: 'WOLT', status: 'completed' },
    { date: '2026-11-05', processedDate: '2026-12-10', chargedAmount: -350, originalAmount: -100, originalCurrency: 'USD', description: 'HOTEL', status: 'completed' },
    { date: '2026-11-07', processedDate: '2026-12-10', chargedAmount: -300, description: 'KSP', status: 'completed', installments: { number: 1, total: 3 } },
  ] }], (await loadCatalogs(db, userId)).lexicon);
  await afterDataChange(ctx, r.changedTxnIds);
  for (const w of SYSTEM_WIDGETS) {
    const res = await runFinql(ctx, db, w.source, { verify: true });
    assert.equal(res.ok, true, `${w.key}: ${JSON.stringify(res)}`);
    if (res.ok) assert.notEqual(res.metrics[0]!.verified, false, `${w.key} verification: ${res.metrics[0]!.differences.join(',')}`);
  }
  await db.close();
});
