import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, generateCredentialKeys, openCredentials, parseDataKey } from '@fintrack/crypto';
import { createConfirmCode, createMcpToken, createPairingCode, ingestLogin, loadCatalogs, pairDevice, patchSettings, processTransactions, rebuildLedger, setSecret, silentLogger, type AppContext } from '@fintrack/app';
import { buildServer } from '../src/server.ts';
import { buildTmaServer } from '../src/tma.ts';
import type { ApiDeps } from '../src/deps.ts';

let db: Db;
let ctx: AppContext;
let api: FastifyInstance;
let tma: FastifyInstance;
let cookie: string;
let txnIds: string[] = [];
const telegramSent: string[] = [];
const BOT = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef1234';
const keys = generateCredentialKeys();

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('1'.repeat(64))), userId, log: silentLogger, now: () => new Date() };
  const deps: ApiDeps = { ctx, readonly: db, credsPublicPem: keys.publicPem, serviceToken: 'svc-token-1234567890', uploadsDir: '/tmp/ft2-test-uploads', secureCookies: false, sendTelegram: async (t) => { telegramSent.push(t); return true; } };
  api = await buildServer(deps);
  tma = await buildTmaServer(deps, null);
  await db.query(`INSERT INTO telegram_identity(user_id, telegram_user_id, chat_id) VALUES ($1,'42','42')`, [userId]);
  await setSecret(ctx, 'telegram_bot_token', BOT);
  await setSecret(ctx, 'setup_completed', 'yes');
  const { code } = await createPairingCode(ctx, 'cli');
  const { token } = await pairDevice(ctx, code, 'test', 'node');
  cookie = `ft_dev=${token}`;
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c','x') RETURNING id`, [userId])).rows[0]!.id;
  const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString();
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1', txns: [
    { date: iso('2026-11-05'), processedDate: iso('2026-12-10'), chargedAmount: -120, description: 'WOLT', status: 'completed' },
    { date: iso('2026-11-06'), processedDate: iso('2026-12-10'), chargedAmount: -80, description: 'חנות לא מוכרת', status: 'completed' },
  ] }], (await loadCatalogs(db, userId)).lexicon);
  txnIds = r.changedTxnIds;
  await processTransactions(ctx, txnIds);
  await rebuildLedger(ctx);
});
after(async () => { await api.close(); await tma.close(); await db.close(); });

test('everything requires a paired device', async () => {
  assert.equal((await api.inject({ url: '/api/settings' })).statusCode, 401);
  assert.equal((await api.inject({ url: '/api/settings', headers: { cookie: 'ft_dev=bogus-token-value-xxxxxxxxxxxx' } })).statusCode, 401);
  assert.equal((await api.inject({ url: '/health' })).statusCode, 200);
  assert.equal((await api.inject({ url: '/api/settings', headers: { cookie } })).statusCode, 200);
  assert.equal((await api.inject({ url: '/api/setup/status' })).json().setupRequired, false);
  assert.equal((await api.inject({ method: 'POST', url: '/api/setup/complete' })).statusCode, 400, 'setup is closed after completion');
});

test('settings patch validates', async () => {
  const ok = await api.inject({ method: 'PATCH', url: '/api/settings', headers: { cookie }, payload: { general: { monthStartDay: 10 } } });
  assert.equal(ok.json().general.monthStartDay, 10);
  const bad = await api.inject({ method: 'PATCH', url: '/api/settings', headers: { cookie }, payload: { general: { monthStartDay: 45 } } });
  assert.equal(bad.statusCode, 400);
});

test('transactions list/search/detail + category change with similar preview', async () => {
  const l = await api.inject({ url: '/api/transactions?q=wolt', headers: { cookie } });
  assert.equal(l.json().total, 1);
  const d = await api.inject({ url: `/api/transactions/${txnIds[0]}`, headers: { cookie } });
  assert.ok(d.json().classification.decidedBy);
  const cat = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE name='מסעדות ופאבים'`)).rows[0]!.id;
  const r = await api.inject({ method: 'PUT', url: `/api/transactions/${txnIds[0]}/category`, headers: { cookie }, payload: { categoryId: cat, similar: 'preview' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().similar.count, 0);
});

test('the review filter lists only what carries the review mark', async () => {
  const list = async (q: string) => (await api.inject({ url: `/api/transactions${q}`, headers: { cookie } })).json() as { total: number; items: { id: string; needsReview: boolean }[] };
  const marked = (await list('')).items.filter((x) => x.needsReview).map((x) => x.id).sort();
  assert.ok(marked.length, 'the unknown shop is in the review queue');
  const filtered = await list('?needsReview=true');
  assert.deepEqual(filtered.items.map((x) => x.id).sort(), marked);
  await db.query(`UPDATE review_items SET status='dismissed' WHERE txn_id=$1`, [marked[0]]);
  assert.equal((await list('?needsReview=true')).total, marked.length - 1);
});

test('adding bank credentials requires a Telegram code bound to the request', async () => {
  const payload = { institution: 'leumi', displayName: 'לאומי', credentials: { username: 'u', password: 'p' } };
  const no = await api.inject({ method: 'POST', url: '/api/logins', headers: { cookie }, payload });
  assert.equal(no.statusCode, 403);
  const req = await api.inject({ method: 'POST', url: '/api/confirm/request', headers: { cookie }, payload: { action: 'bank_credentials', payload: { institution: 'leumi', displayName: 'לאומי' } } });
  assert.equal(req.json().sent, true);
  const code = /<code>(\d{6})<\/code>/.exec(telegramSent.at(-1)!)![1];
  const yes = await api.inject({ method: 'POST', url: '/api/logins', headers: { cookie }, payload: { ...payload, confirmId: req.json().confirmId, confirmCode: code } });
  assert.equal(yes.statusCode, 200, yes.body);
  const stored = (await db.query<{ credentials_enc: string }>(`SELECT credentials_enc FROM account_logins WHERE institution_code='leumi'`)).rows[0]!;
  assert.ok(stored.credentials_enc.startsWith('env1:') && !stored.credentials_enc.includes('"p"'));
  const list = await api.inject({ url: '/api/logins', headers: { cookie } });
  assert.ok(!list.body.includes('env1:'), 'credentials never returned');
});

test('updated bank details: every field is required, and what a phone adds unseen is removed', async () => {
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc, is_active) SELECT user_id, 'visaCal', 'כאל לדוגמה', 'x', false FROM account_logins LIMIT 1 RETURNING id`)).rows[0]!.id;
  const put = (payload: Record<string, unknown>) => api.inject({ method: 'PUT', url: `/api/logins/${login}/credentials`, headers: { cookie }, payload });
  assert.match((await put({ credentials: { username: ' \u200f', password: 'p' } })).body, /חסרים שדות: username/);
  const credentials = { username: '\u202aDana12\u202c ', password: ' aB3!x ' };
  assert.equal((await put({ credentials })).statusCode, 403);
  const req = await api.inject({ method: 'POST', url: '/api/confirm/request', headers: { cookie }, payload: { action: 'bank_credentials', payload: { loginId: login } } });
  const confirmCode = /<code>(\d{6})<\/code>/.exec(telegramSent.at(-1)!)![1];
  const ok = await put({ credentials, confirmId: req.json().confirmId, confirmCode });
  assert.equal(ok.statusCode, 200, ok.body);
  const stored = (await db.query<{ credentials_enc: string }>('SELECT credentials_enc FROM account_logins WHERE id=$1', [login])).rows[0]!.credentials_enc;
  assert.deepEqual(openCredentials(keys.privatePem, stored), { username: 'Dana12', password: ' aB3!x ' });
  await db.query('DELETE FROM account_logins WHERE id=$1', [login]);
});

test('a voucher card shows what is left on it, and stays out of the statistics when asked', async () => {
  const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => { const r = await api.inject({ method, url, headers: { cookie }, payload }); assert.equal(r.statusCode, 200, `${url} → ${r.body}`); return r.json(); };
  const get = (url: string) => call('GET', url);
  const send = (method: 'POST' | 'PATCH', url: string, payload: object) => call(method, url, payload);
  const id = (await send('POST', '/api/accounts', { kind: 'prepaid', displayName: 'שובר לדוגמה' })).id as string;
  const balance = async () => (await get('/api/accounts') as { id: string; balance: { balance_actual: string } | null; openingBalanceDate: string | null }[]).find((a) => a.id === id)!;
  assert.equal((await balance()).balance, null, 'no amount yet: no balance');
  await send('PATCH', `/api/accounts/${id}`, { openingBalance: 5000, openingBalanceDate: '2026-11-01', includeInStats: false });
  for (const [date, amount, external] of [['2026-10-20', -999, 'v0'], ['2026-11-02', -120.5, 'v1'], ['2026-11-03', 20, 'v2'], ['2026-11-04', -300, 'v3']] as const) {
    await db.query(`INSERT INTO transactions(account_id, external_id, txn_date, amount, merchant_enc, status) VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, external, date, amount, ctx.cipher.encrypt('x'), external === 'v3' ? 'voided' : 'posted']);
  }
  const a = await balance();
  assert.equal(Number(a.balance!.balance_actual), 4899.5, 'before the date and voided rows do not count; a refund adds back');
  assert.equal(a.openingBalanceDate, '2026-11-01');
  await send('PATCH', `/api/accounts/${id}`, { openingBalanceDate: null });
  assert.equal(Number((await balance()).balance!.balance_actual), 3900.5, 'no date: every purchase on the card');
  await db.query('DELETE FROM transactions WHERE account_id=$1', [id]);
  await db.query('DELETE FROM accounts WHERE id=$1', [id]);
});

test('FinQL run + explain via API', async () => {
  const r = await api.inject({ method: 'POST', url: '/api/finql/run', headers: { cookie }, payload: { source: 'metric "x" where bucket = expense value sum(spend) period all', verify: true } });
  assert.equal(r.json().ok, true, r.body);
  assert.equal(r.json().metrics[0].verified, true);
  const e = await api.inject({ method: 'POST', url: '/api/finql/explain', headers: { cookie }, payload: { source: 'metric "x" where bucket = expense value sum(spend) period all' } });
  assert.equal(e.json().count, 2);
  const defs = await api.inject({ url: '/api/finql/definitions', headers: { cookie } });
  assert.ok(defs.json().length >= 10);
});

test('MCP gateway: token, read-only, permission groups, full audit of reads', async () => {
  const { token } = await createMcpToken(ctx, 'claude-laptop', null);
  const call = (tool: string, args: unknown, tok = token) => api.inject({ method: 'POST', url: '/api/mcp/call', headers: { authorization: `Bearer ${tok}` }, payload: { tool, args } });
  assert.equal((await call('search_transactions', {})).statusCode, 403, 'disabled by default');
  await patchSettings(ctx, { mcp: { enabled: true } }, 'web');
  assert.equal((await call('search_transactions', {}, 'ftmcp_wrong')).statusCode, 401);
  const s = await call('search_transactions', { q: 'wolt' });
  assert.equal(s.statusCode, 200);
  const cat = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE name='בתי קפה'`)).rows[0]!.id;
  assert.equal((await call('set_category', { id: txnIds[1], categoryId: cat })).statusCode, 403, 'read-only by default');
  assert.equal((await call('list_logins_or_credentials', {})).statusCode, 404, 'no such tool exists');
  const logRow = (await db.query<{ kind: string; viewed_ids: string[]; viewed_fields: string[]; status: string }>(`SELECT kind, viewed_ids, viewed_fields, status FROM mcp_audit_log WHERE tool='search_transactions' AND status='ok'`)).rows[0]!;
  assert.equal(logRow.kind, 'read');
  assert.ok(logRow.viewed_ids.includes(txnIds[0]!), 'read is logged with the returned record ids');
  assert.ok(logRow.viewed_fields.includes('merchant'));
  await patchSettings(ctx, { mcp: { readOnly: false, groups: { editTransactions: true } } }, 'web');
  assert.equal((await call('set_category', { id: txnIds[1], categoryId: cat })).statusCode, 200);
  assert.equal((await call('patch_settings', { patch: { mcp: { readOnly: true } } })).statusCode, 403, 'settings group not granted');
});

test('TMA only works with valid Telegram initData of the owner', async () => {
  const mk = (userId: number, bot = BOT, age = 0) => {
    const fields: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000) - age), user: JSON.stringify({ id: userId }) };
    const dc = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(bot).digest();
    return new URLSearchParams({ ...fields, hash: crypto.createHmac('sha256', secret).update(dc).digest('hex') }).toString();
  };
  assert.equal((await tma.inject({ url: `/tma/api/t/${txnIds[0]}` })).statusCode, 401, 'no initData (browser)');
  assert.equal((await tma.inject({ url: `/tma/api/t/${txnIds[0]}`, headers: { 'x-telegram-init-data': mk(7) } })).statusCode, 401, 'other telegram user');
  assert.equal((await tma.inject({ url: `/tma/api/t/${txnIds[0]}`, headers: { 'x-telegram-init-data': mk(42, '999:other') } })).statusCode, 401, 'forged signature');
  assert.equal((await tma.inject({ url: `/tma/api/t/${txnIds[0]}`, headers: { 'x-telegram-init-data': mk(42, BOT, 7200) } })).statusCode, 401, 'expired');
  const ok = await tma.inject({ url: `/tma/api/t/${txnIds[0]}`, headers: { 'x-telegram-init-data': mk(42) } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().raw, undefined, 'no raw bank data in TMA');
  assert.equal((await tma.inject({ url: '/api/settings' })).statusCode, 404, 'main API does not exist on the TMA port');
});

test('similar transactions + the Mini App has the full drawer (except hard delete / raw)', async () => {
  const login = (await db.query<{ id: string }>(`SELECT id FROM account_logins LIMIT 1`)).rows[0]!.id;
  const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString();
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1', txns: [{ date: iso('2026-11-12'), processedDate: iso('2026-12-10'), chargedAmount: -95, description: 'WOLT', status: 'completed' }] }], (await loadCatalogs(db, ctx.userId)).lexicon);
  await processTransactions(ctx, r.changedTxnIds);
  const wolts = (await api.inject({ url: '/api/transactions?q=wolt', headers: { cookie } })).json().items as { id: string }[];
  assert.equal(wolts.length, 2);
  const [a, b] = wolts.map((x) => x.id) as [string, string];
  const sim = (await api.inject({ url: `/api/transactions?similarTo=${a}`, headers: { cookie } })).json().items as { id: string }[];
  assert.deepEqual(sim.map((x) => x.id), [b], 'same merchant, not itself');

  const mk = (userId: number) => {
    const fields: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId }) };
    const dc = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT).digest();
    return new URLSearchParams({ ...fields, hash: crypto.createHmac('sha256', secret).update(dc).digest('hex') }).toString();
  };
  const H = { 'x-telegram-init-data': mk(42) };
  const t = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) => tma.inject({ method, url, headers: H, payload: payload as object });
  assert.deepEqual((await t('GET', `/tma/api/t/${a}/similar`)).json().map((x: { id: string }) => x.id), [b]);
  assert.equal((await t('GET', `/tma/api/t/${a}/candidates?q=wolt`)).json().length, 1);
  assert.equal((await t('PATCH', `/tma/api/t/${a}`, { kind: 'purchase', effectiveDate: '2026-12-01' })).statusCode, 200);
  assert.equal((await api.inject({ url: `/api/transactions/${a}`, headers: { cookie } })).json().effectiveDate, '2026-12-01');
  assert.equal((await t('GET', '/tma/api/trips')).statusCode, 200);
  const note = (await t('POST', `/tma/api/t/${a}/notes`, { body: 'x' })).json().id as string;
  assert.equal((await t('DELETE', `/tma/api/t/${b}/notes/${note}`)).statusCode, 404, 'a note is only reachable through its own transaction');
  assert.equal((await t('DELETE', `/tma/api/t/${a}/notes/${note}`)).statusCode, 200);
  const link = (await t('POST', `/tma/api/t/${a}/links`, { type: 'related', otherId: b })).json().id as string;
  assert.equal((await t('PATCH', `/tma/api/t/${txnIds[1]}/links/${link}`, { decision: 'rejected' })).statusCode, 404, 'link scoped to its transactions');
  assert.equal((await t('PATCH', `/tma/api/t/${b}/links/${link}`, { decision: 'rejected' })).statusCode, 200);
  const amt = (await t('GET', `/tma/api/t/${a}`)).json().amount as number;
  assert.equal((await t('PUT', `/tma/api/t/${a}/amortization`, { entries: [{ month: '2026-11', amount: amt / 2 }, { month: '2026-12', amount: amt / 2 }] })).statusCode, 200);
  assert.equal((await t('DELETE', `/tma/api/t/${a}`)).statusCode, 404, 'no permanent delete in the Mini App');
  assert.equal((await t('POST', `/tma/api/t/${b}/void`, { reason: 'test' })).statusCode, 200);
  assert.equal((await api.inject({ url: `/api/transactions/${b}`, headers: { cookie } })).json().status, 'voided');
});

test('internal routes need the service token', async () => {
  assert.equal((await api.inject({ url: '/api/internal/status' })).statusCode, 401);
  const r = await api.inject({ url: '/api/internal/status', headers: { 'x-service-token': 'svc-token-1234567890' } });
  assert.equal(r.statusCode, 200);
});

test('hard delete requires confirmation; void is soft', async () => {
  const del = await api.inject({ method: 'DELETE', url: `/api/transactions/${txnIds[1]}`, headers: { cookie }, payload: {} });
  assert.equal(del.statusCode, 403);
  const c = await createConfirmCode(ctx, 'hard_delete', { txnId: txnIds[1] });
  const ok = await api.inject({ method: 'DELETE', url: `/api/transactions/${txnIds[1]}`, headers: { cookie }, payload: { confirmId: c.id, confirmCode: c.code } });
  assert.equal(ok.statusCode, 200, ok.body);
  const v = await api.inject({ method: 'POST', url: `/api/transactions/${txnIds[0]}/void`, headers: { cookie }, payload: { reason: 'test' } });
  assert.equal(v.statusCode, 200);
  const undo = (await db.query<{ id: number }>(`SELECT id FROM audit_log WHERE action='void' ORDER BY id DESC LIMIT 1`)).rows[0]!;
  const u = await api.inject({ method: 'POST', url: '/api/undo', headers: { cookie }, payload: { auditId: undo.id } });
  assert.equal(u.json().restored, 1);
});

test('security review fixes (2026-11-24)', async () => {
  // 1. Removing a Telegram-code protection itself needs a code (bound to the removed actions).
  const rm = await api.inject({ method: 'PATCH', url: '/api/settings', headers: { cookie }, payload: { security: { telegramConfirmFor: ['danger_zone'] } } });
  assert.equal(rm.statusCode, 403, rm.body);
  assert.equal(rm.json().error, 'confirm_required');
  const cur = (await api.inject({ url: '/api/settings', headers: { cookie } })).json().security.telegramConfirmFor as string[];
  const removed = cur.filter((a) => a !== 'danger_zone').sort();
  const c = await createConfirmCode(ctx, 'danger_zone', { removeConfirm: removed });
  const ok = await api.inject({ method: 'PATCH', url: '/api/settings', headers: { cookie, 'x-confirm-id': c.id, 'x-confirm-code': c.code }, payload: { security: { telegramConfirmFor: ['danger_zone'] } } });
  assert.equal(ok.statusCode, 200, ok.body);
  const back = await api.inject({ method: 'PATCH', url: '/api/settings', headers: { cookie }, payload: { security: { telegramConfirmFor: cur } } });
  assert.equal(back.statusCode, 200, 'adding protections back is free');

  // 2. The MCP token list is not under the token-authenticated MCP prefix any more.
  assert.equal((await api.inject({ url: '/api/mcp/tokens-admin' })).statusCode, 401);
  assert.equal((await api.inject({ url: '/api/mcp-tokens' })).statusCode, 401);
  assert.equal((await api.inject({ url: '/api/mcp-tokens', headers: { cookie } })).statusCode, 200);

  // 3. Wrong pairing codes are counted globally; at the limit every open code is burned.
  const { code: good } = await createPairingCode(ctx, 'cli');
  for (let i = 0; i < 20; i++) await assert.rejects(pairDevice(ctx, `0000-${String(i).padStart(4, '0')}`, 'x', null));
  await assert.rejects(pairDevice(ctx, good, 'x', null), /קוד חיבור/);

  // 4. The bot stays idle while no owner is identified (so "identify me" can read getUpdates).
  const svc = { 'x-service-token': 'svc-token-1234567890' };
  assert.equal((await api.inject({ url: '/api/internal/bot-token', headers: svc })).json().token, BOT);
  const owner = (await db.query<{ telegram_user_id: string; chat_id: string }>('SELECT telegram_user_id, chat_id FROM telegram_identity')).rows[0]!;
  await db.query('DELETE FROM telegram_identity');
  assert.equal((await api.inject({ url: '/api/internal/bot-token', headers: svc })).json().token, null);
  await db.query(`INSERT INTO telegram_identity(user_id, telegram_user_id, chat_id) VALUES ($1,$2,$3)`, [ctx.userId, owner.telegram_user_id, owner.chat_id]);

  // 6. CSV export neutralizes spreadsheet formulas in text cells.
  const live = (await api.inject({ url: '/api/transactions', headers: { cookie } })).json().items[0].id as string;
  const pd = await api.inject({ method: 'PATCH', url: `/api/transactions/${live}`, headers: { cookie }, payload: { userDescription: '=HYPERLINK("http://x")' } });
  assert.equal(pd.statusCode, 200, pd.body);
  const csv = await api.inject({ url: '/api/transactions.csv?from=2026-01-01&to=2026-12-31', headers: { cookie } });
  assert.equal(csv.statusCode, 200, csv.body);
  assert.ok(csv.body.includes(`"'=HYPERLINK(""http://x"")"`), `formula is prefixed with a quote:\n${csv.body.slice(0, 600)}`);
  assert.ok(!/,"=HYPERLINK/.test(csv.body));
});

test('month navigation: FinQL "this month" as of another month + ledger-month transaction filter', async () => {
  const src = 'metric "x" where bucket = expense value sum(spend) period this month';
  const now = await api.inject({ method: 'POST', url: '/api/finql/run', headers: { cookie }, payload: { source: src } });
  assert.equal(now.json().ok, true, now.body);
  const thisMonth = now.json().metrics[0].period?.months?.[0] ?? null;
  const past = await api.inject({ method: 'POST', url: '/api/finql/run', headers: { cookie }, payload: { source: src, asOf: '2020-01' } });
  assert.equal(past.json().ok, true, past.body);
  assert.equal(past.json().metrics[0].rows[0]?.value ?? 0, 0, 'nothing was spent in 2020-01');
  assert.notEqual(thisMonth, '2020-01');
  const bad = await api.inject({ method: 'POST', url: '/api/finql/run', headers: { cookie }, payload: { source: src, asOf: '2020-1' } });
  assert.equal(bad.statusCode, 400);
  // Transactions of a financial month = exactly the ledger rows of that month.
  const months = (await db.query<{ month_key: string; n: number }>('SELECT month_key, count(DISTINCT txn_id)::int AS n FROM ledger_entries GROUP BY 1 ORDER BY 1 DESC LIMIT 1')).rows[0]!;
  const l = await api.inject({ url: `/api/transactions?month=${months.month_key}`, headers: { cookie } });
  assert.equal(l.statusCode, 200, l.body);
  assert.equal(l.json().total, months.n);
  assert.equal((await api.inject({ url: '/api/transactions?month=2020-01', headers: { cookie } })).json().total, 0);
});

test('watchdog alert explains what happened and whether it was a system service', async () => {
  const { watchdogText } = await import('../src/routes/internal.ts');
  const oneOff = watchdogText({ action: 'attach', container: 'cool_aryabhata', image: 'ft2/worker:local', at: '2026-11-25T07:42:18Z', service: null });
  assert.match(oneOff, /קונטיינר זמני חדש בשם cool_aryabhata/);
  assert.match(oneOff, /ft2\/worker:local/);
  const exec = watchdogText({ action: 'exec_start: /nodejs/bin/node -e x', container: 'ft2-api-1', image: 'ft2/api:local', at: '2026-11-25T07:42:18Z', service: 'api' });
  assert.match(exec, /הורצה פקודה בתוך הקונטיינר: \/nodejs\/bin\/node -e x/);
  assert.match(exec, /שירות המערכת "api"/);
});

test('watchdog: access to real data → severe alert (always) + critical finding', async () => {
  const svc = { 'x-service-token': 'svc-token-1234567890' };
  await patchSettings(ctx, { security: { watchdogAlerts: false } }, 'web');
  const r = await api.inject({ method: 'POST', url: '/api/internal/watchdog', headers: svc, payload: { action: 'volume_mount: ft2_pgdata → /x', container: 'evil_container', image: null, at: '2026-11-25T08:00:00Z', service: null, dataAccess: true } });
  assert.equal(r.statusCode, 200, r.body);
  const out = (await db.query<{ payload: { title: string; body: string } }>(`SELECT payload FROM notifications_outbox WHERE dedupe_key LIKE 'watchdog-data:evil_container:%'`)).rows[0];
  assert.ok(out, 'alert queued even with watchdog alerts turned off');
  assert.match(JSON.stringify(out.payload), /גישה לנתונים האמיתיים/);
  const f = (await db.query<{ severity: string; check_key: string }>(`SELECT severity, check_key FROM findings WHERE dedupe_key LIKE 'watchdog-data:evil_container:%'`)).rows[0];
  assert.equal(f?.severity, 'critical');
  assert.equal(f?.check_key, 'security_data_access');
  await patchSettings(ctx, { security: { watchdogAlerts: true } }, 'web');
});

test('installments: monthly payments of one purchase form ONE plan; finished plan closes; regroup merges old duplicates', async () => {
  const { regroupInstallmentPlans } = await import('@fintrack/app');
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c2','x') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString();
  const pay = (d: string, n: number, amount = -290) => ({ date: iso(d), processedDate: iso(d), chargedAmount: amount, description: 'איחוד הצלה', status: 'completed', installments: { number: n, total: 3 } });
  const r = await ingestLogin(ctx, login, [{ accountNumber: '77', txns: [pay('2026-09-15', 1, -290.5), pay('2026-10-15', 2), pay('2026-11-15', 3)] }], (await loadCatalogs(db, ctx.userId)).lexicon);
  await processTransactions(ctx, r.changedTxnIds);
  const plans = (await db.query<{ id: string; status: string; deal_date: string }>(`SELECT DISTINCT p.id, p.status, p.deal_date::text FROM installment_plans p JOIN transactions t ON t.installment_plan_id = p.id WHERE t.id = ANY($1::uuid[])`, [r.changedTxnIds])).rows;
  assert.equal(plans.length, 1, 'one plan for the whole purchase');
  assert.equal(plans[0]!.deal_date, '2026-09-15');
  assert.equal(plans[0]!.status, 'done', 'all 3 of 3 paid');
  // Simulate the old bug: split the payments into separate plans, then repair.
  const acc = (await db.query<{ account_id: string }>('SELECT account_id FROM transactions WHERE id=$1', [r.changedTxnIds[0]])).rows[0]!.account_id;
  for (const [i, id] of r.changedTxnIds.slice(1).entries()) {
    const np = (await db.query<{ id: string }>(`INSERT INTO installment_plans(account_id, merchant_signature, deal_date, original_amount, installments_total, installment_amount) SELECT account_id, merchant_signature, $2::date, 870, 3, 290 FROM transactions WHERE id=$1 RETURNING id`, [id, `2026-1${i}-15`])).rows[0]!.id;
    await db.query('UPDATE transactions SET installment_plan_id=$2 WHERE id=$1', [id, np]);
  }
  assert.equal((await db.query('SELECT 1 FROM installment_plans WHERE account_id=$1', [acc])).rowCount, 3);
  const fixed = await regroupInstallmentPlans(ctx);
  assert.ok(fixed.merged >= 2);
  assert.equal((await db.query('SELECT 1 FROM installment_plans WHERE account_id=$1', [acc])).rowCount, 1);
});

test('Claude guard hook alert: only with the alert-only token; raises a severe alert + critical finding', async () => {
  const { sha256: h } = await import('@fintrack/crypto');
  process.env.CLAUDE_ALERT_TOKEN_SHA256 = h('alert-token-for-test');
  const payload = { reason: 'blocked test attempt', command: 'example-command 1234567890123', at: '2026-11-25T09:00:00Z' };
  assert.equal((await api.inject({ method: 'POST', url: '/api/alert/claude', payload })).statusCode, 401);
  assert.equal((await api.inject({ method: 'POST', url: '/api/alert/claude', headers: { 'x-alert-token': 'wrong' }, payload })).statusCode, 401);
  const ok = await api.inject({ method: 'POST', url: '/api/alert/claude', headers: { 'x-alert-token': 'alert-token-for-test' }, payload });
  assert.equal(ok.statusCode, 200, ok.body);
  const out = (await db.query<{ payload: unknown }>(`SELECT payload FROM notifications_outbox WHERE dedupe_key='claude-blocked:2026-11-25T09:00:00Z'`)).rows[0];
  assert.ok(out);
  assert.match(JSON.stringify(out.payload), /Claude ניסה לגשת/);
  assert.ok(!JSON.stringify(out.payload).includes('1234567890123'), 'long numbers masked');
  assert.equal((await db.query(`SELECT 1 FROM findings WHERE dedupe_key='claude-blocked:2026-11-25T09:00:00Z' AND severity='critical'`)).rowCount, 1);
  delete process.env.CLAUDE_ALERT_TOKEN_SHA256;
  assert.equal((await api.inject({ method: 'POST', url: '/api/alert/claude', headers: { 'x-alert-token': 'alert-token-for-test' }, payload })).statusCode, 401, 'off when not configured');
});

test('every newer endpoint runs against the real schema, including a full AI scan end to end', async () => {
  const get = async (url: string) => { const r = await api.inject({ url, headers: { cookie } }); assert.equal(r.statusCode, 200, `${url} → ${r.body}`); return r.json(); };
  const send = async (method: 'POST' | 'PATCH', url: string, payload: object = {}) => { const r = await api.inject({ method, url, headers: { cookie }, payload }); assert.equal(r.statusCode, 200, `${method} ${url} → ${r.body}`); return r.json(); };

  // A checking account with a balance + past income, so the forecast and income projection have data.
  const userId = ctx.userId;
  const bankLogin = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'hapoalim','b','x') RETURNING id`, [userId])).rows[0]!.id;
  const day = (offset: number) => new Date(Date.now() + offset * 864e5).toISOString();
  const bank = await ingestLogin(ctx, bankLogin, [{ accountNumber: '77', balance: 4000, txns: [
    ...[95, 65, 35].map((d) => ({ date: day(-d), processedDate: day(-d), chargedAmount: 12000, description: 'משכורת חברה בע"מ', status: 'completed' as const })),
    ...[90, 60, 30].map((d) => ({ date: day(-d), processedDate: day(-d), chargedAmount: -600, description: 'משיכת מזומן כספומט', status: 'completed' as const })),
    { date: day(-10), processedDate: day(-10), chargedAmount: -90, description: 'עסק לבדיקת הסבר', status: 'completed' as const },
  ] }], (await loadCatalogs(db, userId)).lexicon);
  await processTransactions(ctx, bank.changedTxnIds);
  await rebuildLedger(ctx);

  // Fake Gemini: a confident answer for a category far from whatever you chose manually.
  const cats = (await db.query<{ id: string; name: string }>('SELECT id, name FROM categories')).rows;
  const idOf = (n: string) => cats.find((c) => c.name === n)!.id;
  // It is overloaded on the first model, and the first time round it never answers about one transaction.
  const asked: { id: string; date: string; merchant: string }[][] = [];
  const modelsTried: string[] = [];
  let silentAbout: string | null = '2';
  ctx.sleep = async () => {};
  ctx.ai = {
    async generate(req) {
      modelsTried.push(req.model);
      if (req.model === 'gemini-2.5-flash') throw new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}');
      const body = JSON.parse(req.prompt) as { items?: { id: string; date: string; merchant: string }[]; categories: { id: string; name: string }[] };
      const items = body.items ?? [];
      asked.push(items);
      const code = (n: string) => body.categories.find((c) => c.name === n)!.id;
      const unanswered = silentAbout ? items[items.length === 1 ? 0 : Number(silentAbout) - 1] : undefined;
      const json = { results: items.filter((it) => it !== unanswered).map((it) => ({ id: it.id, candidates: [{ categoryId: code('בגדים והנעלה'), p: 0.9 }, { categoryId: code('סופר ומכולת'), p: 0.05 }], reason: 'בדיקה' })) };
      return { text: JSON.stringify(json), json, usage: { model: req.model, inputTokens: 1, outputTokens: 1, costUsd: 0 }, sources: [] };
    },
    async listModels() { return ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro']; },
  };
  await patchSettings(ctx, { ai: { enabled: true } }, 'web');

  // One transaction you classified yourself, in a category Gemini will disagree with.
  const mine = (await db.query<{ id: string }>(`SELECT id FROM transactions WHERE id = ANY($1::uuid[]) AND amount = -90`, [bank.changedTxnIds])).rows[0]!.id;
  const put = await api.inject({ method: 'PUT', url: `/api/transactions/${mine}/category`, headers: { cookie }, payload: { categoryId: idOf('מסעדות ופאבים') } });
  assert.equal(put.statusCode, 200, put.body);

  const router = await get('/api/ai/router');
  assert.ok(router.tasks.length >= 5 && router.models.length === 3);

  const finished = async () => { let s = await get('/api/ai/scan'); for (let i = 0; i < 200 && s.status?.state === 'running'; i++) { await new Promise((r) => setTimeout(r, 50)); s = await get('/api/ai/scan'); } return s; };
  await send('POST', '/api/ai/scan', { monthsBack: null });
  let scan = await finished();
  // Overload did not stop it: it moved to another model. One transaction stayed unanswered → "partial".
  assert.ok(modelsTried.includes('gemini-2.5-flash') && modelsTried.some((m) => m !== 'gemini-2.5-flash'));
  assert.equal(scan.status.state, 'partial', scan.status.error);
  assert.equal(scan.status.done, scan.status.total - 1);
  // The whole list is sent, one line per transaction (the same business appears once per transaction), with dates.
  assert.equal(asked[0]!.length, scan.status.total);
  assert.ok(asked[0]!.filter((x) => x.merchant?.includes('משכורת')).length >= 3, 'same business is not merged');
  assert.ok(asked[0]!.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date)), 'dates are not masked');
  const firstResults = Object.values(scan.status.counts as Record<string, number>).reduce((a, b) => a + b, 0);
  assert.ok(firstResults > 0, 'answered transactions are already reported');
  // Resume asks only about what is missing and keeps the earlier results.
  silentAbout = null;
  asked.length = 0;
  await send('POST', '/api/ai/scan', { resume: true });
  scan = await finished();
  assert.equal(scan.status.state, 'done', scan.status.error);
  assert.deepEqual(asked.map((a) => a.length), [1]);
  assert.equal(scan.status.done, scan.status.total);
  assert.ok(Object.values(scan.open as Record<string, number>).reduce((a, b) => a + b, 0) >= firstResults);
  // The manual classification is reported, never changed.
  assert.ok(scan.open.manual_mismatch >= 1, JSON.stringify(scan.open));
  const manual = (await db.query<{ category_id: string; category_source: string }>('SELECT category_id, category_source FROM transactions WHERE id=$1', [mine])).rows[0]!;
  assert.equal(manual.category_source, 'manual');
  assert.equal(manual.category_id, idOf('מסעדות ופאבים'));
  const mismatch = (await get('/api/ai/scan/results?kind=manual_mismatch'))[0];
  await send('POST', `/api/ai/scan/results/${mismatch.id}`, { action: 'accept_ai' });
  scan = await get('/api/ai/scan');
  for (const kind of Object.keys(scan.open)) {
    const rows = await get(`/api/ai/scan/results?kind=${kind}`);
    assert.ok(rows.length >= 1);
    await send('POST', `/api/ai/scan/results/${rows[0].id}`, { action: 'keep' });
  }

  // A transaction you classified yourself still shows what the AI said and how it would be scored – read-only.
  const detail = await get(`/api/transactions/${mine}`);
  assert.ok(detail.classification);
  assert.equal(detail.categorySource, 'manual');
  assert.ok(detail.aiOpinion?.candidates.length, 'the AI answer is shown for manual transactions too');
  assert.ok(detail.today?.evidence.some((e: { source: string }) => e.source === 'ai'), 'live scoring includes the AI');
  assert.equal((await get(`/api/transactions/${mine}`)).categoryId, detail.categoryId, 'looking changes nothing');
  // Apply today's scoring to one automatic transaction.
  const auto = (await db.query<{ id: string }>(`SELECT id FROM transactions WHERE id = ANY($1::uuid[]) AND category_source <> 'manual' AND status <> 'voided' LIMIT 1`, [bank.changedTxnIds])).rows[0]!.id;
  const pre = await send('POST', '/api/reclassify/preview', { scope: [auto] });
  await send('POST', '/api/reclassify/apply', { scope: [auto], token: pre.token });
  assert.ok(!(await get(`/api/transactions/${auto}`)).today, 'after applying, the stored explanation is current');
  await get('/api/stats/overview');
  assert.ok((await get('/api/stats/overview')).incomeProjection);
  const accounts = await get('/api/accounts');
  assert.ok(accounts.some((a: { upcoming: unknown[] }) => Array.isArray(a.upcoming)));
  const fc = await get('/api/forecast?days=180');
  assert.ok(fc.length >= 1 && fc[0].days.length > 150);
  assert.equal((await get(`/api/transactions?ids=${bank.changedTxnIds.join(',')}`)).total, bank.changedTxnIds.length);
  await get(`/api/transactions?month=${new Date().toISOString().slice(0, 7)}&limit=5000`);
  await get('/api/review');
  await get('/api/logins');
  await get('/api/coach');
  await send('POST', `/api/logins/${bankLogin}/backfill`, { months: 60 });

  const bankAcc = accounts.find((a: { loginId: string }) => a.loginId === bankLogin);
  await send('PATCH', `/api/accounts/${bankAcc.id}`, { displayName: 'שם חדש', overdraftLimit: 5000 });

  const rec = (await db.query<{ id: string }>(`INSERT INTO recurring_items(user_id, account_id, kind, direction, amount_typical, day_of_month, status, source) VALUES ($1,$2,'subscription','debit',50,5,'active','manual') RETURNING id`, [userId, bankAcc.id])).rows[0]!.id;
  await get(`/api/recurring/${rec}/alerts`);
  await get(`/api/transactions?recurring=${rec}`);
  await get('/api/recurring');

  const finding = (await db.query<{ id: string }>(`SELECT id FROM findings WHERE user_id=$1 LIMIT 1`, [userId])).rows[0];
  if (finding) { await send('POST', `/api/findings/${finding.id}/resolve`); await send('POST', `/api/findings/${finding.id}/reopen`); }
  ctx.ai = null;
  ctx.sleep = undefined;
});

test('whatever you click, the list behind it adds up to the number you clicked', async () => {
  const post = async (url: string, payload: object) => { const r = await api.inject({ method: 'POST', url, headers: { cookie }, payload }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  // Give one group a negative total (a credit bigger than its purchases) and leave one transaction without a category.
  const some = (await db.query<{ id: string }>(`SELECT txn_id AS id FROM ledger_entries WHERE bucket='expense' LIMIT 2`)).rows;
  await db.query('UPDATE ledger_entries SET category_id = NULL WHERE txn_id = $1', [some[0]!.id]);
  await db.query(`UPDATE ledger_entries SET amount_ils = abs(amount_ils) + 1000 WHERE txn_id = $1`, [some[1]!.id]);
  const round = (x: number) => Math.round(x * 100) / 100;
  for (const by of ['category', 'parent_category', 'essentiality', 'is_fixed', 'merchant', 'account', 'weekday', 'date']) {
    const source = `metric "x" where bucket = expense value sum(spend) by ${by} period all`;
    const run = await post('/api/finql/run', { source });
    assert.equal(run.ok, true, JSON.stringify(run));
    const rows = run.metrics[0].rows as { key: string | null; value: number }[];
    assert.ok(rows.length > 0, by);
    for (const row of rows) {
      const e = await post('/api/finql/explain', { source, keys: [row.key] });
      assert.equal(e.totals.spend, round(row.value), `${by} = ${row.key}`);
    }
    // A folded "other" is several groups: its list is exactly those, never everything.
    if (rows.length > 2) {
      const folded = rows.slice(1);
      const e = await post('/api/finql/explain', { source, keys: folded.map((r) => r.key) });
      assert.equal(e.totals.spend, round(folded.reduce((a, r) => a + r.value, 0)), `${by}: folded`);
    }
    const all = await post('/api/finql/explain', { source });
    assert.equal(all.totals.spend, round(rows.reduce((a, r) => a + r.value, 0)), `${by}: everything`);
  }
});

test('how-calculated: the steps shown reproduce the number on screen, for every built-in widget', async () => {
  const post = async (url: string, payload: unknown) => { const r = await api.inject({ method: 'POST', url, headers: { cookie }, payload: payload as object }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const defs = (await api.inject({ url: '/api/finql/definitions', headers: { cookie } })).json() as { name: string; source_text: string }[];
  const sources = [...defs.map((d) => d.source_text),
    'metric "יחס" value sum(spend where bucket = expense) / (sum(earn) + 100) * 100 period all by month',
    'metric "ממוצע" where bucket = expense value avg(spend) - count(id) period all by category'];
  const close = (a: number | null, b: number | null, what: string) => assert.ok(a === b || (a !== null && b !== null && Math.abs(a - b) < 0.01), `${what}: ${a} vs ${b}`);
  for (const source of sources) {
    const run = await post('/api/finql/run', { source });
    assert.equal(run.ok, true, source);
    const e = await post('/api/finql/explain', { source });
    assert.equal(e.ok, true, source);
    const calc = e.calc;
    const rows = run.metrics[0].rows as { label: string | null; month: string | null; value: number | null }[];
    if (!run.metrics[0].by && !run.metrics[0].byMonth) close(calc.result ?? 0, rows[0]?.value ?? 0, source);
    for (const g of calc.groups as { label: string | null; month: string | null; result: number | null }[]) {
      const shown = rows.find((r) => r.label === g.label && (r.month ?? null) === g.month);
      if (shown) close(g.result ?? 0, shown.value ?? 0, `${source} ${g.label} ${g.month}`);
    }
    // The written formula uses exactly the steps that are listed.
    const used = (calc.formula as { t: string; i?: number }[]).filter((t) => t.t === 'step').map((t) => t.i);
    assert.deepEqual(used, calc.steps.map((_: unknown, i: number) => i), source);
    for (const s of calc.steps as { fn: string; value: number | null; plus: { sum: number }; minus: { sum: number } }[]) if (s.fn === 'sum') close(s.value, s.plus.sum + s.minus.sum, 'plus + minus');
  }
  const brackets = await post('/api/finql/explain', { source: sources.at(-2) });
  assert.deepEqual((brackets.calc.formula as { t: string; v?: string }[]).filter((t) => t.t === 'op').map((t) => t.v), ['/', '(', '+', ')', '*']);
});

test('sub-categories can be reordered inside their parent only', async () => {
  const cats = (await api.inject({ url: '/api/categories', headers: { cookie } })).json() as { id: string; parent_id: string | null }[];
  const parent = cats.find((c) => !c.parent_id)!.id;
  const kids = cats.filter((c) => c.parent_id === parent).map((c) => c.id);
  const send = (ids: string[]) => api.inject({ method: 'POST', url: '/api/categories/reorder', headers: { cookie }, payload: { parentId: parent, ids } });
  assert.equal((await send([...kids].reverse())).statusCode, 200);
  const after = (await api.inject({ url: '/api/categories', headers: { cookie } })).json() as { id: string; parent_id: string | null }[];
  assert.deepEqual(after.filter((c) => c.parent_id === parent).map((c) => c.id), [...kids].reverse());
  const other = cats.find((c) => c.parent_id && c.parent_id !== parent)!.id;
  assert.notEqual((await send([other])).statusCode, 200);
});

test('every new or changed endpoint answers: budgets, coach, trips, AI question, essentiality', async () => {
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => { const r = await api.inject({ method, url, headers: { cookie }, ...(payload ? { payload: payload as object } : {}) }); assert.equal(r.statusCode, 200, `${method} ${url}: ${r.body}`); return r.json(); };
  const plan = await call('GET', '/api/budgets/suggestions?savings=10&income=20000');
  assert.equal(plan.income, 20000);
  await call('GET', '/api/budgets/suggestions');
  await call('POST', '/api/budgets/check', { plan: [], income: 100 });
  const any = (await call('GET', '/api/categories') as { id: string; stats_behavior: string; parent_id: string | null }[]).find((c) => c.stats_behavior === 'expense' && c.parent_id)!.id;
  const made = await call('POST', '/api/budgets', { name: 'בדיקה', categoryIds: [any], amount: 100 });
  assert.equal(typeof (await call('GET', '/api/budgets') as { spent: number }[])[0]!.spent, 'number');
  await call('DELETE', `/api/budgets/${made.id}`);
  await call('GET', '/api/coach');

  const { id } = await call('POST', '/api/trips', { name: 'טיול', startDate: '2026-11-05', endDate: '2026-11-06' });
  assert.ok((await call('GET', '/api/trips')).some((t: { id: string; count: number; start_date: string }) => t.id === id && t.count === 0 && t.start_date === '2026-11-05'));
  const view = await call('GET', `/api/trips/${id}/transactions?lookback=30`);
  assert.ok(view.items.length >= 2, JSON.stringify(view));
  await call('PUT', `/api/trips/${id}/transactions`, { add: [view.items[0].id] });
  assert.equal((await call('GET', '/api/trips')).find((t: { id: string }) => t.id === id).count, 1);
  await call('PUT', `/api/trips/${id}/transactions`, { remove: [view.items[0].id] });
  await call('PUT', `/api/trips/${id}`, { name: 'שם חדש', startDate: '2026-11-04', endDate: '2026-11-06' });
  await call('DELETE', `/api/trips/${id}`);

  await patchSettings(ctx, { ai: { enabled: true, models: { finql: 'gemini-x-flash', coach: 'gemini-x-flash' } } }, 'system');
  const replies: unknown[] = [{ finql: 'metric "סה״כ" where bucket = expense value sum(spend) period all', explanation: 'כל ההוצאות' }, { items: [{ categoryId: 'c1', essentiality: 'flexible' }] }];
  ctx.ai = { async generate(req) { const json = replies.shift(); return { text: JSON.stringify(json), json, usage: { model: req.model, inputTokens: 1, outputTokens: 1, costUsd: 0 }, sources: [] }; }, async listModels() { return ['gemini-x-flash']; } };
  try {
    const asked = await call('POST', '/api/finql/ai', { request: 'כמה הוצאתי?' });
    assert.equal(asked.ok, true);
    assert.equal(asked.result.ok, true);
    assert.equal(asked.result.metrics[0].verified, true);
    assert.ok((await call('POST', '/api/essentiality/suggest'))[0].name);
  } finally { delete ctx.ai; await patchSettings(ctx, { ai: { enabled: false } }, 'system'); }
  // Statistics without transactions behind their rows must still explain themselves.
  const noTxns = await call('POST', '/api/finql/explain', { source: 'metric "יתרה" from balances value sum(balance) period all' });
  assert.equal(noTxns.ok, true);
});

test('budget pins are saved, change the plan, and can be removed', async () => {
  const call = async (method: 'GET' | 'PUT' | 'DELETE', url: string, payload?: unknown) => api.inject({ method, url, headers: { cookie }, ...(payload ? { payload: payload as object } : {}) });
  const cats = (await call('GET', '/api/categories')).json() as { id: string; name: string; stats_behavior: string; parent_id: string | null }[];
  const daycare = cats.find((c) => c.name === 'גן ובית ספר')!.id;
  assert.equal((await call('PUT', `/api/budgets/pins/${daycare}`, { amount: 3300 })).statusCode, 200);
  const item = async () => ((await call('GET', '/api/budgets/suggestions?income=20000')).json() as { items: { categoryId: string; suggested: number; pinned: boolean; monthly: { month: string; amount: number }[] }[] }).items.find((x) => x.categoryId === daycare);
  const pinned = (await item())!;
  assert.deepEqual([pinned.suggested, pinned.pinned], [3300, true]);
  assert.ok(Array.isArray(pinned.monthly));
  await call('PUT', `/api/budgets/pins/${daycare}`, { amount: 3450.5 });
  assert.equal((await item())!.suggested, 3450.5);
  assert.notEqual((await call('PUT', `/api/budgets/pins/${cats.find((c) => c.stats_behavior === 'income' && c.parent_id)!.id}`, { amount: 1 })).statusCode, 200, 'only spending can be pinned');
  assert.equal((await call('DELETE', `/api/budgets/pins/${daycare}`)).statusCode, 200);
  assert.equal(await item(), undefined, 'without history the line disappears with the pin');
  const sorted = await call('GET', `/api/transactions?categories=${daycare}&categoryTree=false&sort=amount_desc&limit=1000`);
  assert.equal(sorted.statusCode, 200, sorted.body);
});

test('the month screen lists exactly the rows behind the month totals', async () => {
  const get = async (url: string) => { const r = await api.inject({ url, headers: { cookie } }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  type E = { bucket: string; amount: number; title: string };
  let seen = 0;
  for (const { month_key: m } of (await db.query<{ month_key: string }>('SELECT DISTINCT month_key FROM ledger_entries')).rows) {
    const [d, o] = [await get(`/api/stats/month?month=${m}`), await get(`/api/stats/overview?month=${m}`)];
    const sum = (b: string) => Math.round((d.entries as E[]).filter((e) => e.bucket === b).reduce((a, e) => a + e.amount, 0) * 100) / 100;
    assert.deepEqual([sum('income'), sum('expense')], [o.current.income, o.current.expense], m);
    assert.deepEqual(d.current, o.current);
    assert.ok((d.entries as E[]).every((e) => e.title));
    // What the next month calls "previous" is this month, category by category.
    const next = await get(`/api/stats/month?month=${m.endsWith('-12') ? `${Number(m.slice(0, 4)) + 1}-01` : `${m.slice(0, 5)}${String(Number(m.slice(5)) + 1).padStart(2, '0')}`}`);
    const prev = (next.usual as { bucket: string; previous: number }[]).filter((u) => u.bucket === 'expense').reduce((a, u) => a + u.previous, 0);
    assert.equal(Math.round(prev * 100) / 100, d.current.expense);
    seen += d.entries.length;
  }
  assert.ok(seen > 0);
  assert.deepEqual((await get('/api/stats/month?month=2001-01')).entries, []);
  assert.equal((await api.inject({ url: '/api/stats/month?month=2026-13', headers: { cookie } })).statusCode, 400);
  assert.equal((await api.inject({ url: '/api/stats/month' })).statusCode, 401);
});

test('the Telegram channel (bot token, owner) changes only with a code from the bot in use', async () => {
  const put = await api.inject({ method: 'PUT', url: '/api/secrets/telegram_bot_token', headers: { cookie }, payload: { value: '999999:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvu9999' } });
  assert.equal(put.statusCode, 403);
  assert.equal(put.json().error, 'confirm_required');
  const clear = await api.inject({ method: 'PUT', url: '/api/secrets/telegram_bot_token', headers: { cookie }, payload: { value: null } });
  assert.equal(clear.json().error, 'confirm_required', 'removing the bot is a change of the channel too');
  const detect = await api.inject({ method: 'POST', url: '/api/telegram/detect', headers: { cookie }, payload: {} });
  assert.equal(detect.json().error, 'confirm_required');
  const { id } = await createConfirmCode(ctx, 'danger_zone', { telegram: 'change' });
  const wrong = await api.inject({ method: 'POST', url: '/api/telegram/detect', headers: { cookie }, payload: { confirmId: id, confirmCode: '000000x' } });
  assert.equal(wrong.json().error, 'confirm_wrong');
  // Nothing changed.
  assert.equal((await db.query('SELECT 1 FROM telegram_identity')).rowCount, 1);
  assert.equal((await db.query(`SELECT 1 FROM secrets WHERE name='telegram_bot_token'`)).rowCount, 1);
});

test('each internal caller opens only its own routes', async () => {
  const s = await buildServer({ ctx, readonly: db, credsPublicPem: keys.publicPem, serviceToken: 'bot-token-1234567890', watchdogToken: 'wd-token-1234567890', uploadsDir: '/tmp/ft2-test-uploads', secureCookies: false, sendTelegram: async () => true });
  try {
    const as = (tok: string, url: string, method: 'GET' | 'POST' = 'GET') => s.inject({ method, url, headers: { 'x-service-token': tok }, ...(method === 'POST' ? { payload: {} } : {}) });
    assert.equal((await as('bot-token-1234567890', '/api/internal/status')).statusCode, 200);
    assert.equal((await as('wd-token-1234567890', '/api/internal/status')).statusCode, 401, 'the watchdog cannot read status');
    assert.equal((await as('wd-token-1234567890', '/api/internal/pairing-code', 'POST')).statusCode, 401, 'the watchdog cannot mint a pairing code');
    assert.equal((await as('bot-token-1234567890', '/api/internal/watchdog', 'POST')).statusCode, 401, 'the bot cannot raise or fake watchdog events');
    assert.notEqual((await as('wd-token-1234567890', '/api/internal/watchdog', 'POST')).statusCode, 401);
  } finally { await s.close(); }
});

test('a new install is set up only from the link the server prints', async () => {
  const fresh = await createTestDb();
  try {
    const userId = await fresh.tx((q) => bootstrap(q));
    const c: AppContext = { db: fresh, cipher: new FieldCipher(parseDataKey('2'.repeat(64))), userId, log: silentLogger, now: () => new Date() };
    const s = await buildServer({ ctx: c, readonly: fresh, credsPublicPem: keys.publicPem, serviceToken: null, setupToken: 'setup-link-token-123', uploadsDir: '/tmp/ft2-test-uploads', secureCookies: false, sendTelegram: async () => false });
    try {
      assert.equal((await s.inject({ url: '/api/setup/status' })).json().setupRequired, true);
      const no = await s.inject({ method: 'POST', url: '/api/setup/general', payload: { monthStartDay: 5 } });
      assert.equal(no.json().error, 'setup_token');
      const wrong = await s.inject({ method: 'POST', url: '/api/setup/complete', headers: { 'x-setup-token': 'guess' }, payload: { skipTelegram: true } });
      assert.equal(wrong.json().error, 'setup_token');
      const ok = await s.inject({ method: 'POST', url: '/api/setup/general', headers: { 'x-setup-token': 'setup-link-token-123' }, payload: { monthStartDay: 5 } });
      assert.equal(ok.statusCode, 200);
    } finally { await s.close(); }
  } finally { await fresh.close(); }
});
