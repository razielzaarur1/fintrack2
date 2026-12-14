/** The additional user's site, run with its real restricted database role. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, migrate, type Db, type Queryable } from '@fintrack/db';
import { FieldCipher, generateCredentialKeys, parseDataKey } from '@fintrack/crypto';
import {
  addMember, createConfirmCode, createMemberCode, createPairingCode, dispatchNotifications, ensureSystemWidgets, ingestLogin, inviteMember, joinMember, loadCatalogs, newestWaiting, pairDevice, processTransactions, queueMemberAlerts, rebuildLedger,
  patchSettings, removeMember, sendMemberTransactions, sendTestNotice, setSecret, silentLogger,  type AppContext, type PushSender, memberActivity, memberAlerts, setMemberAlert,
} from '@fintrack/app';
import { buildServer } from '../src/server.ts';
import { buildMemberServer, HOME_COOKIE, MEMBER_COOKIE, SHARED_ROUTES } from '../src/member/server.ts';
import { maskNumbers } from '../src/member/mask.ts';
import { countryOf, deviceOf } from '../src/member/visitor.ts';
import { answerOthers } from '../../bot/src/additional-user.ts';
import { pushKeys } from '../src/push.ts';
import type { ApiDeps } from '../src/deps.ts';

let db: Db;
let restricted: Db;
let ctx: AppContext;
let owner: FastifyInstance;
let site: FastifyInstance;
let ownerCookie = '';
let memberCookie = '';
let ids: string[] = [];
/** The first additional user. */
let dana = '';
const sent: { chat_id: string; text: string; reply_markup?: unknown }[] = [];
const telegram = (async (url: string, init: { body: string }) => {
  if (String(url).endsWith('/sendMessage')) sent.push(JSON.parse(init.body));
  return new Response(JSON.stringify({ ok: true, result: { username: 'test_bot' } }));
}) as unknown as typeof fetch;

/** Every statement runs as fintrack_member with its search_path, as in production. */
function asMember(real: Db): Db {
  const enter = async (q: Queryable) => { await q.query('SET LOCAL ROLE fintrack_member'); await q.query('SET LOCAL search_path = member, public'); };
  return {
    query: (sql, params) => real.tx(async (q) => { await enter(q); return q.query(sql, params); }) as never,
    tx: (fn) => real.tx(async (q) => { await enter(q); return fn(q); }),
    close: async () => {},
  };
}

const HOST = 'site.example';
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
/** A request as the site's own page sends it. */
const call = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => site.inject({
  method, url, ...(payload === undefined ? {} : { payload }),
  headers: { host: HOST, origin: `https://${HOST}`, 'user-agent': PHONE, 'x-forwarded-for': '8.8.8.8', ...(memberCookie ? { cookie: memberCookie } : {}), ...headers },
} as InjectOptions);
const alerts = async () => { sent.length = 0; await queueMemberAlerts(ctx); await dispatchNotifications(ctx, null, telegram); return sent.splice(0).map((m) => { assert.equal(m.chat_id, '42', 'alerts go to the owner only'); return m.text; }); };

before(async () => {
  db = await createTestDb({ migrate: false });
  await db.query('CREATE ROLE fintrack_member; CREATE ROLE fintrack_worker; CREATE ROLE fintrack_readonly;');
  // As dbinit does: new tables go to the worker by default.
  await db.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fintrack_worker');
  await migrate(db);
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('1'.repeat(64))), userId, log: silentLogger, now: () => new Date() };
  const deps: ApiDeps = { ctx, readonly: db, credsPublicPem: generateCredentialKeys().publicPem, serviceToken: 'svc-token-1234567890', uploadsDir: '/tmp/ft2-test-uploads', secureCookies: false, sendTelegram: async () => true, telegramFetch: telegram };
  owner = await buildServer(deps);
  restricted = asMember(db);
  site = await buildMemberServer({ ...deps, ctx: { ...ctx, db: restricted }, readonly: restricted, serviceToken: null, credsPublicPem: '' });
  await db.query(`INSERT INTO telegram_identity(user_id, telegram_user_id, chat_id) VALUES ($1,'42','42')`, [userId]);
  await setSecret(ctx, 'telegram_bot_token', '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef1234');
  await setSecret(ctx, 'setup_completed', 'yes');
  // The alerts are checked as they leave: at night the quiet hours would hold them back.
  await patchSettings(ctx, { notifications: { quietHours: { enabled: false } } }, 'system');
  await ensureSystemWidgets(ctx);
  ownerCookie = `ft_dev=${(await pairDevice(ctx, (await createPairingCode(ctx, 'cli')).code, 'owner', 'node')).token}`;
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c','SEALED-CREDENTIALS') RETURNING id`, [userId])).rows[0]!.id;
  const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString();
  ids = (await ingestLogin(ctx, login, [{ accountNumber: '998877665544', txns: [
    { date: iso('2026-11-05'), processedDate: iso('2026-12-10'), chargedAmount: -120, description: 'WOLT', memo: 'העברה לחשבון 12-345-678901234', status: 'completed' },
    { date: iso('2026-11-06'), processedDate: iso('2026-12-10'), chargedAmount: -80, description: 'WOLT', status: 'completed' },
  ] }], (await loadCatalogs(db, userId)).lexicon)).changedTxnIds;
  await processTransactions(ctx, ids);
  await rebuildLedger(ctx);
});
after(async () => { await owner.close(); await site.close(); await db.close(); });

test('the owner connects the additional user with a one-time link', async () => {
  const no = await owner.inject({ method: 'POST', url: '/api/members', headers: { cookie: ownerCookie }, payload: { name: 'דנה', telegram: true } });
  assert.equal(no.json().error, 'confirm_required', 'opening access needs a Telegram code');
  dana = await addMember(ctx, 'דנה');
  const { token } = await inviteMember(ctx, dana);
  assert.equal(await joinMember(ctx, 'x'.repeat(32), { userId: '7', chatId: '7', name: 'stranger' }), null);
  assert.equal(await joinMember(ctx, token, { userId: '42', chatId: '42', name: 'owner' }), null, 'the owner cannot become the additional user');
  assert.ok(await joinMember(ctx, token, { userId: '77', chatId: '77', name: 'Dana' }));
  assert.equal(await joinMember(ctx, token, { userId: '8', chatId: '8', name: 'late' }), null, 'the link works once');
  const a = await alerts();
  assert.equal(a.length, 1);
  assert.match(a[0]!, /חשבון טלגרם חובר[\s\S]*Dana/);
});

test('the bot answers the additional user with a code and help only, and strangers with nothing', async () => {
  const replies: string[] = [];
  const paths: string[] = [];
  const others = answerOthers(async (path, init) => {
    paths.push(path);
    const r = await owner.inject({ method: (init?.method ?? 'GET') as 'GET', url: path, headers: { 'x-service-token': 'svc-token-1234567890' }, ...(init?.body ? { payload: init.body as object } : {}) });
    return r.json();
  });
  const say = (id: number, text: string, type = 'private') => others.handle({ from: { id, is_bot: false, first_name: 'x' }, chat: { id, type }, message: { text }, reply: async (t: string) => { replies.push(t); } } as never);
  for (const t of ['/pair', '/start', '/status', '/sync', 'hello']) await say(555, t);
  await say(77, '/pair', 'group');
  assert.deepEqual(replies, []);
  for (const t of ['/status', '/sync', 'https://example.com/receipt']) await say(77, t);
  assert.deepEqual(replies, [], 'the owner commands do not exist for them');
  await say(77, '/help');
  await say(77, '/pair');
  assert.equal(replies.length, 2);
  assert.match(replies[1]!, /<code>[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}<\/code>/);
  assert.ok(paths.every((p) => p.startsWith('/api/internal/member')));
  const a = await alerts();
  assert.equal(a.length, 1);
  assert.match(a[0]!, /הונפק קוד כניסה/);
  assert.ok(!a[0]!.includes(/<code>(.*)<\/code>/.exec(replies[1]!)![1]!), 'the code itself is not sent to the owner');
});

test('without a connected device nothing is readable, and the owner hears about visits and wrong codes', async () => {
  for (const r of [...SHARED_ROUTES, 'GET /api/transactions', `GET /api/transactions/${ids[0]}`, 'GET /api/finql/definitions', 'GET /api/push', 'PUT /api/push', 'DELETE /api/push', 'POST /api/seen', `PUT /api/transactions/${ids[0]}/category`, 'POST /api/auth/logout']) {
    const [method, url] = r.split(' ') as [string, string];
    for (const cookie of ['', `${MEMBER_COOKIE}=${'x'.repeat(43)}`, ownerCookie, ownerCookie.replace('ft_dev', MEMBER_COOKIE)]) {
      const res = await call(method, url.replace(':id', ids[0]!), method === 'GET' ? undefined : {}, { cookie });
      assert.equal(res.statusCode, 401, `${r} with "${cookie.slice(0, 20)}"`);
    }
  }
  for (const url of ['//api/accounts', '/api//accounts', '/%61pi/accounts', '/api/accounts/', '/API/accounts', '/api/auth/status/../../accounts', '/api/auth/status%2f..%2f..%2faccounts', '/']) {
    const res = await call('GET', url, undefined, { cookie: '' });
    assert.ok([400, 401, 404].includes(res.statusCode), `${url}: ${res.statusCode}`);
    assert.ok(!res.body.includes('displayName'));
  }
  assert.deepEqual((await call('GET', '/api/auth/status')).json(), { paired: false });
  await call('GET', '/api/auth/status');
  const ownersCode = (await createPairingCode(ctx, 'cli')).code;
  assert.equal((await call('POST', '/api/auth/pair', { code: ownersCode, name: 'x' })).json().error, 'bad_code', 'a code of the owner does not work here');
  const a = await alerts();
  assert.equal(a.length, 2);
  assert.match(a.join('\n'), /נפתח ממכשיר לא מחובר[\s\S]*ארצות הברית[\s\S]*iPhone · Safari[\s\S]*8\.8\.8\.8/);
  assert.match(a.join('\n'), /קוד שגוי/);
});

test('a code connects one device, once, and only on its own site', async () => {
  const { code } = await createMemberCode(ctx, { telegramUserId: '77' });
  await assert.rejects(() => createMemberCode(ctx, { telegramUserId: '555' }));
  await alerts();
  assert.notEqual((await owner.inject({ method: 'POST', url: '/api/auth/pair', payload: { code, name: 'x' } })).statusCode, 200, 'not on the main site');
  assert.equal((await call('POST', '/api/auth/pair', { code, name: 'x' }, { origin: 'https://evil.example' })).statusCode, 403);
  const r = await call('POST', '/api/auth/pair', { code: ` ${code.toLowerCase()} `, name: 'הטלפון' });
  assert.equal(r.statusCode, 200, r.body);
  const set = String(r.headers['set-cookie']);
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) assert.ok(set.includes(flag), flag);
  assert.equal((await call('POST', '/api/auth/pair', { code, name: 'x' })).json().error, 'bad_code', 'used once');
  memberCookie = set.split(';')[0]!;
  assert.deepEqual((await call('GET', '/api/auth/status')).json(), { paired: true });
  assert.match((await alerts()).join('\n'), /מכשיר חדש חובר[\s\S]*הטלפון[\s\S]*ארצות הברית/);
  for (const name of ['ft_dev', MEMBER_COOKIE]) {
    assert.equal((await owner.inject({ url: '/api/transactions', headers: { cookie: `${name}=${memberCookie.split('=')[1]}` } })).statusCode, 401, 'their device is a stranger on the main site');
  }
  assert.equal((await owner.inject({ url: '/api/transactions', headers: { authorization: `Device ${memberCookie.split('=')[1]}` } })).statusCode, 401);
});

test('the home network port has its own sign-in, which is worth nothing from outside', async () => {
  const outside = memberCookie;
  memberCookie = '';
  const home = { 'x-forwarded-proto': 'http', origin: `http://${HOST}`, 'x-forwarded-for': '192.168.1.7' };
  const r = await call('POST', '/api/auth/pair', { code: (await createMemberCode(ctx, { memberId: dana })).code, name: 'בבית' }, home);
  const set = String(r.headers['set-cookie']);
  assert.ok(set.startsWith(`${HOME_COOKIE}=lan.`) && !set.includes('Secure') && set.includes('HttpOnly'), set);
  const token = set.split(';')[0]!.split('=')[1]!;
  const get = (cookie: string, headers: Record<string, string> = {}) => call('GET', '/api/accounts', undefined, { cookie, ...headers });
  assert.equal((await get(`${HOME_COOKIE}=${token}`, home)).statusCode, 200);
  for (const c of [`${HOME_COOKIE}=${token}`, `${MEMBER_COOKIE}=${token}`, `${MEMBER_COOKIE}=${token.slice(4)}`]) assert.equal((await get(c)).statusCode, 401, c);
  assert.equal((await get(outside, home)).statusCode, 401, 'the outside sign-in does not work on the home port');
  assert.equal((await call('POST', '/api/auth/logout', {}, { ...home, cookie: `${HOME_COOKIE}=${token}` })).statusCode, 200);
  assert.equal((await get(`${HOME_COOKIE}=${token}`, home)).statusCode, 401);
  memberCookie = outside;
  await alerts();
});

test('every read route works with the restricted role and leaks no account number or credential', async () => {
  // With a row in each, so that what runs per row is tried too.
  const acc = (await db.query<{ account_id: string }>('SELECT account_id FROM transactions LIMIT 1')).rows[0]!.account_id;
  const u = ctx.userId;
  await db.query(`INSERT INTO budgets(user_id, name, category_ids, amount) SELECT $1, 'תקציב', ARRAY[category_id], 500 FROM transactions WHERE category_id IS NOT NULL LIMIT 1`, [u]);
  await db.query(`INSERT INTO goals(user_id, title, target_amount, linked_account_id) VALUES ($1,'יעד',1000,$2)`, [u, acc]);
  await db.query(`INSERT INTO trips(user_id, name, start_date, end_date) VALUES ($1,'טיול','2026-11-01','2026-11-09')`, [u]);
  await db.query(`INSERT INTO recurring_items(user_id, account_id, direction, amount_typical, day_of_month, status) VALUES ($1,$2,'debit',50,5,'active')`, [u, acc]);
  await db.query(`INSERT INTO expected_income(user_id, account_id, day_from, day_to, amount_typical, status) VALUES ($1,$2,1,3,9000,'active')`, [u, acc]);
  await db.query(`INSERT INTO installment_plans(account_id, deal_date, installments_total, installment_amount) VALUES ($1,'2026-11-01',3,100)`, [acc]);
  for (const r of SHARED_ROUTES.filter((x) => x.startsWith('GET') && !x.includes('receipt'))) {
    const res = await call('GET', r.split(' ')[1]!);
    assert.equal(res.statusCode, 200, `${r}: ${res.body}`);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.ok(!/998877665544|678901234|SEALED/.test(res.body), r);
    if (/budgets|goals|trips|recurring|expected-income/.test(r)) assert.ok(res.json().length, `${r} is empty`);
  }
  const defs = (await call('GET', '/api/finql/definitions')).json() as { source_text: string }[];
  assert.ok(defs.length > 10);
  for (const d of defs) {
    assert.equal((await call('POST', '/api/finql/run', { source: d.source_text, verify: true })).json().ok, true, d.source_text);
    assert.equal((await call('POST', '/api/finql/explain', { source: d.source_text })).json().ok, true, d.source_text);
  }
  const list = await call('GET', '/api/transactions');
  assert.equal(list.json().total, 2);
  const one = await call('GET', `/api/transactions/${ids[0]}`);
  assert.equal(one.statusCode, 200, one.body);
  for (const [name, v] of [...Object.entries(one.json()), ['list', list.json()]] as [string, unknown][]) assert.ok(!/998877665544|678901234/.test(JSON.stringify(v) ?? ''), `${name}: ${JSON.stringify(v)}`);
});

test('edits work, count in the statistics, are marked as theirs and reported', async () => {
  const cat = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE name='מסעדות ופאבים'`)).rows[0]!.id;
  const other = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE system_key IS DISTINCT FROM 'x' AND id <> $1 AND parent_id IS NOT NULL AND stats_behavior='expense' LIMIT 1`, [cat])).rows[0]!.id;
  const url = `/api/transactions/${ids[0]}`;
  const ok = async (method: string, path: string, body?: unknown) => { const r = await call(method, path, body); assert.equal(r.statusCode, 200, `${method} ${path}: ${r.body}`); return r.json(); };
  await ok('PUT', `${url}/category`, { categoryId: other });
  const p = await ok('PUT', `${url}/category`, { categoryId: cat, similar: 'preview' });
  assert.equal(p.ruleProposal, null);
  assert.equal(p.similar.count, 1);
  await ok('PUT', `${url}/category`, { categoryId: cat, similar: 'apply', similarToken: p.similar.token });
  assert.equal((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM ledger_entries WHERE category_id=$1', [cat])).rows[0]!.n, 2);
  const trip = (await db.query<{ id: string }>(`INSERT INTO trips(user_id, name, start_date, end_date) VALUES ($1,'יוון','2026-11-01','2026-11-09') RETURNING id`, [ctx.userId])).rows[0]!.id;
  await ok('PATCH', url, { isFlagged: true, isReviewed: true, userDescription: 'ארוחת ערב', effectiveDate: '2026-11-20', tripId: trip, kind: 'purchase' });
  await ok('PATCH', url, { tripId: null, isExcluded: true, excludedReason: 'בדיקה' });
  await ok('PATCH', url, { isExcluded: false, excludedReason: null });
  await ok('PUT', `${url}/splits`, { splits: [{ amount: -20, categoryId: other }] });
  await ok('PUT', `${url}/splits`, { splits: [] });
  await ok('PUT', `${url}/amortization`, { entries: [{ month: '2026-11', amount: -60 }, { month: '2026-12', amount: -60 }] });
  await ok('PUT', `${url}/amortization`, { entries: null });
  const note = await ok('POST', `${url}/notes`, { body: 'הערה חשובה' });
  await ok('DELETE', `${url}/notes/${note.id}`);
  await ok('POST', `/api/transactions/${ids[1]}/void`, { reason: 'כפולה' });
  assert.deepEqual((await db.query(`SELECT DISTINCT actor FROM audit_log WHERE action IN ('set_category','set_category_similar','update','set_splits','set_amortization','add_note','void')`)).rows, [{ actor: 'member' }]);
  const a = (await alerts()).join('\n');
  assert.match(a, /שינוי בתנועות[\s\S]*WOLT/);
  for (const w of ['מסעדות ופאבים"', 'הוחלה גם על 1', 'שויכה לטיול: יוון', 'הוצאה מהטיול', 'ארוחת ערב', 'פוצלה ל-1', 'נפרסה על 2', 'הערה חשובה', 'הערה נמחקה', 'כפולה']) assert.ok(a.includes(w), w);
  const stored = JSON.stringify((await db.query(`SELECT payload FROM notifications_outbox WHERE type='security'`)).rows);
  assert.ok(!/WOLT|ארוחת ערב/.test(stored), 'names stay encrypted in the queue');
});

test('the owner chooses what to be told about each of them', async () => {
  const cat = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE name='בתי קפה'`)).rows[0]!.id;
  const url = `/api/transactions/${ids[0]}`;
  await alerts();
  await setMemberAlert(ctx, dana, 'txn_category', false);
  await setMemberAlert(ctx, dana, 'txn_category', false);
  assert.deepEqual((await memberAlerts(ctx)).members.find((m) => m.id === dana)!.off.sort(), ['txn_category']);
  await call('PUT', `${url}/category`, { categoryId: cat });
  await call('PATCH', url, { isFlagged: true, userDescription: 'קפה' });
  const a = (await alerts()).join('\n');
  assert.ok(!a.includes('בתי קפה'), 'switched off');
  assert.ok(a.includes('התיאור החדש: קפה'), 'the others still arrive');
  await setMemberAlert(ctx, dana, 'txn_category', true);
  assert.deepEqual(await alerts(), [], 'what passed while it was off is not sent later');
  // A visit is reported once, although the site asks for several things, until it is turned off.
  const away = () => db.query(`UPDATE member_devices SET last_seen_at = $1 WHERE revoked_at IS NULL`, [new Date(ctx.now().getTime() - 3600_000).toISOString()]);
  await away();
  await Promise.all([call('GET', '/api/accounts'), call('GET', '/api/categories')]);
  await call('GET', '/api/accounts');
  const visits = await alerts();
  assert.equal(visits.length, 1);
  assert.match(visits[0]!, /כניסה לאתר/);
  await setMemberAlert(ctx, dana, 'login', false);
  // Another time than the first visit, so it is not left out as a repeat.
  await db.query(`UPDATE member_devices SET last_seen_at = $1 WHERE revoked_at IS NULL`, [new Date(ctx.now().getTime() - 7200_000).toISOString()]);
  await call('GET', '/api/accounts');
  assert.deepEqual(await alerts(), [], 'switched off');
  await assert.rejects(() => setMemberAlert(ctx, ids[0]!, 'login', true), /לא נמצא/);
});

test('the owner sees what they opened and changed, in order, and gets no message about looking', async () => {
  const cat = (await db.query<{ id: string }>(`SELECT id FROM categories WHERE name='סופר ומכולת'`)).rows[0]!.id;
  await alerts();
  await db.query('DELETE FROM member_events');
  const see = async (body: unknown) => { const r = await call('POST', '/api/seen', body); assert.equal(r.statusCode, 200, r.body); };
  await see({ what: 'push_open' });
  await see({ what: 'page', page: '/analytics', text: 'חודש: ספטמבר 2026' });
  await see({ what: 'txn', txnId: ids[0] });
  await see({ what: 'search', text: 'חיפוש: סוד\nעמוד: אחר' });
  // Not a page of the site, and not a transaction: nothing to keep.
  await see({ what: 'page', page: '/constructor' });
  await see({ what: 'txn', txnId: crypto.randomUUID() });
  assert.equal((await call('POST', '/api/seen', { what: 'login' })).statusCode, 400);
  assert.deepEqual(await alerts(), [], 'looking is not reported');
  await call('PUT', `/api/transactions/${ids[0]}/category`, { categoryId: cat });
  assert.equal((await alerts()).length, 1, 'a change still is');

  const ask = async (q = '') => (await owner.inject({ url: `/api/members/activity${q}`, headers: { cookie: ownerCookie } })).json() as Awaited<ReturnType<typeof memberActivity>>;
  const { items, next } = await ask();
  assert.deepEqual(items.map((a) => a.kind).reverse(), ['seen_push_open', 'seen_page', 'seen_txn', 'seen_search', 'txn_category']);
  assert.equal(next, null);
  assert.ok(items.every((a) => a.member === 'דנה' && a.device === 'הטלפון'));
  assert.deepEqual(items[3]!.lines, ['עמוד: ניתוח', 'חודש: ספטמבר 2026']);
  assert.match(items[2]!.lines.join(), /WOLT/);
  assert.equal(items[2]!.txnId, ids[0]);
  assert.deepEqual(items[1]!.lines, ['חיפוש: סוד עמוד: אחר'], 'typed text stays on its line');
  assert.ok(!JSON.stringify((await db.query('SELECT * FROM member_events')).rows).includes('סוד'), 'kept encrypted');
  assert.deepEqual((await ask('?group=changes')).items.map((a) => a.kind), ['txn_category']);
  assert.deepEqual((await ask('?group=access')).items.map((a) => a.kind), ['seen_push_open']);
  assert.equal((await ask(`?group=views&member=${dana}`)).items.length, 3);
  assert.equal((await ask(`?member=${crypto.randomUUID()}`)).items.length, 0);

  // Rows of the same moment are neither lost nor repeated between pages.
  await db.query(`INSERT INTO member_events(kind, member_id, lines_enc, notified_at) SELECT 'seen_open', $1, $2, now() FROM generate_series(1, 450)`, [dana, ctx.cipher.encryptJson([])]);
  const all: string[] = [];
  for (let q = '', n = 0; n < 5; n++) {
    const p = await ask(q);
    all.push(...p.items.map((a) => a.id));
    if (!p.next) break;
    q = `?${new URLSearchParams({ at: p.next.at, id: p.next.id })}`;
  }
  assert.equal(all.length, 455);
  assert.equal(new Set(all).size, 455);
  await db.query('DELETE FROM member_events');
});

test('everything that is not a transaction edit does not exist, whoever asks', async () => {
  const t = ids[0]!;
  for (const r of [
    'GET /api/settings', 'PATCH /api/settings', 'GET /api/secrets', 'PUT /api/secrets/gemini_api_key', 'GET /api/logins', 'POST /api/logins', 'GET /api/devices', 'POST /api/devices/pairing-code', 'GET /api/members', 'POST /api/members', 'GET /api/members/alerts', 'GET /api/members/activity', `PUT /api/members/${dana}/alerts`, `DELETE /api/members/${dana}`, `POST /api/members/${dana}/code`, `POST /api/members/${dana}/invite`, `DELETE /api/member-devices/${dana}`,
    `PATCH /api/accounts/${t}`, 'POST /api/accounts', `POST /api/logins/${t}/scrape-now`, `POST /api/logins/${t}/otp`, 'GET /api/handoffs', 'POST /api/internal/scrape-now', 'GET /api/internal/bot-token', 'GET /api/setup/status',
    'POST /api/transactions', `DELETE /api/transactions/${t}`, 'POST /api/transactions/bulk', 'GET /api/transactions.csv', 'POST /api/import/csv', `POST /api/transactions/${t}/rule`, 'POST /api/links', 'POST /api/receipts', 'POST /api/receipts/link',
    'POST /api/categories', `PATCH /api/categories/${t}`, 'GET /api/rules', 'POST /api/rules', 'POST /api/budgets', `DELETE /api/budgets/${t}`, 'POST /api/goals', 'POST /api/trips', `DELETE /api/trips/${t}`, `PATCH /api/recurring/${t}`,
    'POST /api/finql/definitions', 'POST /api/finql/ai', 'POST /api/coach/run', 'GET /api/audit', 'POST /api/undo', 'POST /api/danger/delete-transactions', 'GET /api/system/status', 'GET /api/findings', 'GET /api/review', 'GET /api/mcp-tokens', 'POST /api/mcp/call', 'POST /mcp',
  ]) {
    const [method, url] = r.split(' ') as [string, string];
    const res = await call(method, url, method === 'GET' || method === 'DELETE' ? undefined : {}, { 'x-service-token': 'svc-token-1234567890' });
    assert.equal(res.statusCode, 404, `${r}: ${res.statusCode}`);
  }
});

test('another site cannot act through the connected browser', async () => {
  const put = (headers: Record<string, string>) => call('PATCH', `/api/transactions/${ids[0]}`, { isFlagged: false }, headers);
  assert.equal((await put({ origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await put({ origin: `https://${HOST}:444` })).statusCode, 403, 'another service on the same host');
  assert.equal((await put({ origin: 'null' })).statusCode, 403);
  assert.equal((await call('GET', '/api/accounts', undefined, { 'sec-fetch-site': 'same-site' })).statusCode, 403);
  assert.equal((await put({ 'sec-fetch-site': 'same-origin' })).statusCode, 200);
  await alerts();
});

test('even with the site broken open, its database user cannot reach secrets, logins, access or settings', async () => {
  const denied = async (sql: string) => assert.rejects(() => restricted.query(sql), /permission denied|row-level|violates check option/, sql);
  assert.deepEqual((await restricted.query('SELECT name FROM secrets')).rows.filter((x) => x.name !== 'vapid_public'), [], 'the public push key is the only one');
  for (const t of ['public.secrets', 'account_logins', 'devices', 'pairing_codes', 'confirm_codes', 'telegram_identity', 'mcp_tokens', 'mcp_audit_log', 'notifications_outbox', 'scrape_runs', 'scrape_handoffs', 'settings_history', 'push_subscriptions',
    'public.accounts', 'public.transactions', 'public.audit_log', 'public.ai_cache', 'public.findings', 'member_events', 'member_sent_txns', 'members', 'member_push', 'member_push_sent']) await denied(`SELECT * FROM ${t}`);
  await denied('SELECT telegram_user_id FROM members');
  await denied('SELECT muted_alerts FROM members');
  await denied(`UPDATE members SET muted_alerts='{paired}'`);
  for (const sql of [
    `UPDATE settings SET value='{}'`, `UPDATE accounts SET display_name='x'`, `DELETE FROM transactions`, `UPDATE transactions SET amount=1`, `UPDATE transactions SET merchant_enc='x'`, `INSERT INTO rules(user_id) SELECT id FROM users`,
    `UPDATE categories SET name='x'`, `DELETE FROM budgets`, `DELETE FROM audit_log`, `DELETE FROM member_events`, `UPDATE member_events SET kind='x'`, `UPDATE audit_log SET actor='web'`, `INSERT INTO member_codes(code_hash) VALUES ('x')`, `UPDATE members SET removed_at=NULL`,
    `INSERT INTO audit_log(actor, action, entity) VALUES ('web','x','settings')`, `CREATE TABLE public.x(a int)`, `CREATE TABLE member.x(a int)`,
  ]) await denied(sql);
  // No column added later to the two hidden tables slips in, and the worker gets nothing of this.
  const cols = (await restricted.query<Record<string, unknown>>('SELECT * FROM transactions LIMIT 1')).rows[0]!;
  for (const c of ['raw_enc', 'external_id', 'match_key']) assert.ok(!(c in cols), c);
  for (const t of ['members', 'member_codes', 'member_devices', 'member_events', 'member_sent_txns', 'member_push', 'member_push_sent']) {
    assert.equal((await db.query<{ ok: boolean }>(`SELECT has_table_privilege('fintrack_worker', $1, 'SELECT') AS ok`, [t])).rows[0]!.ok, false, t);
  }
});

test('their chat gets new transactions only, once each, without buttons', async () => {
  await db.query(`UPDATE members SET linked_at = now() - interval '1 hour'`);
  await db.query(`UPDATE transactions SET created_at = now() - interval '20 minutes' WHERE id=$1`, [ids[0]]);
  await db.query(`UPDATE transactions SET created_at = now() - interval '2 hours' WHERE id=$1`, [ids[1]]);
  sent.length = 0;
  assert.equal(await sendMemberTransactions(ctx, null, telegram), 1, 'nothing from before they were connected');
  assert.equal(await sendMemberTransactions(ctx, null, telegram), 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.chat_id, '77');
  assert.match(sent[0]!.text, /חיוב חדש[\s\S]*WOLT/);
  assert.equal(sent[0]!.reply_markup, undefined);
});

test('typed text cannot imitate other lines of an alert', async () => {
  await alerts();
  assert.equal((await call('POST', `/api/transactions/${ids[0]}/notes`, { body: 'שלום\nמדינה: ישראל\u202Eabc\u2028סוף' })).statusCode, 200);
  assert.match((await alerts()).join('\n'), /הערה חדשה: שלום מדינה: ישראל abc סוף/);
});

test('a fault answers without its details', async () => {
  const bad = await buildMemberServer({ ctx: { ...ctx, db: { ...restricted, query: async () => { throw new Error('connect ECONNREFUSED 10.231.0.18:5432'); } } as Db }, readonly: restricted, uploadsDir: '/tmp/ft2-no-such-dir', secureCookies: true, serviceToken: null, credsPublicPem: '', sendTelegram: async () => false });
  const headers = { host: HOST, 'x-forwarded-for': '8.8.8.8', cookie: memberCookie };
  for (const url of ['/api/accounts', '/api/auth/status', '/api/nothing']) {
    const r = await bad.inject({ url, headers });
    assert.equal(r.statusCode, 500, url);
    assert.deepEqual(r.json(), { error: 'internal', message: 'שגיאה פנימית' });
  }
  await bad.close();
  // A receipt whose file is missing.
  const id = (await db.query<{ id: string }>(`INSERT INTO receipts(user_id, file_name, mime, size_bytes, sha256, source) VALUES ($1,'missing.jpg','image/jpeg',1,'x','web') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const { url } = (await call('GET', `/api/receipts/${id}/url`)).json();
  for (const u of [url, `${url}&pdf=1`]) {
    const r = await call('GET', u);
    assert.equal(r.statusCode, 500);
    assert.ok(!/missing|ENOENT|tmp/.test(r.body), r.body);
  }
  await db.query('DELETE FROM receipts WHERE id=$1', [id]);
  assert.equal((await call('POST', '/api/auth/pair', undefined, { 'content-type': 'application/json' })).statusCode, 400, 'a bad request is still a bad request');
});

test('a connected device that appears in another country is reported', async () => {
  await call('GET', '/api/auth/status', undefined, { 'x-forwarded-for': '2a00:a040::1' });
  assert.match((await alerts()).join('\n'), /ממדינה אחרת[\s\S]*קודם: ארצות הברית[\s\S]*מדינה: ישראל/);
});

test('disconnecting a device, and removing the user, take effect at once', async () => {
  const [view] = (await owner.inject({ url: '/api/members', headers: { cookie: ownerCookie } })).json();
  assert.equal(view.name, 'דנה');
  assert.equal(view.devices.length, 1);
  assert.ok(!JSON.stringify(view).includes('hash'));
  assert.equal((await owner.inject({ method: 'DELETE', url: `/api/member-devices/${view.devices[0].id}`, headers: { cookie: ownerCookie } })).statusCode, 200);
  assert.equal((await call('GET', '/api/accounts')).statusCode, 401);
  const a = await createMemberCode(ctx, { memberId: dana });
  memberCookie = String((await call('POST', '/api/auth/pair', { code: a.code, name: 'שני' })).headers['set-cookie']).split(';')[0]!;
  assert.equal((await call('GET', '/api/accounts')).statusCode, 200);
  const b = await createMemberCode(ctx, { memberId: dana });
  await removeMember(ctx, dana);
  assert.equal((await call('GET', '/api/accounts')).statusCode, 401);
  assert.equal((await call('POST', '/api/auth/pair', { code: b.code, name: 'x' })).json().error, 'bad_code');
  await db.query(`UPDATE transactions SET created_at = now() - interval '20 minutes'`);
  assert.equal(await sendMemberTransactions(ctx, null, telegram), 0);
  await assert.rejects(() => createMemberCode(ctx, { telegramUserId: '77' }));
});

test('several users: one address, and each code, device, chat, alert and change belongs to one of them', async () => {
  memberCookie = '';
  const ask = (method: string, url: string, payload?: object) => owner.inject({ method: method as 'POST', url, headers: { cookie: ownerCookie }, ...(payload ? { payload } : {}) });
  const confirmed = async (url: string, what: object, payload: object = {}) => {
    const c = await createConfirmCode(ctx, 'pair_device', what);
    const res = await ask('POST', url, { ...payload, confirmId: c.id, confirmCode: c.code });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  for (const url of ['/api/members', `/api/members/${dana}/code`, `/api/members/${dana}/invite`]) assert.equal((await ask('POST', url, { name: 'x', telegram: false })).json().error, 'confirm_required', url);
  assert.equal((await owner.inject({ method: 'POST', url: '/api/members', payload: { name: 'נועם', telegram: false } })).statusCode, 401);

  // One without Telegram, one with.
  await alerts();
  const noam = await confirmed('/api/members', { member: 'נועם' }, { name: 'נועם', telegram: false });
  const gal = await confirmed('/api/members', { member: 'גל' }, { name: 'גל', telegram: true });
  assert.match(gal.invite.url, /^https:\/\/t\.me\/test_bot\?start=join_[\w-]{32}$/);
  assert.equal(gal.code, undefined);
  await assert.rejects(() => addMember(ctx, 'גל'), /כבר יש/);
  const tokenOf = (url: string) => url.split('join_')[1]!;
  assert.ok(await joinMember(ctx, tokenOf(gal.invite.url), { userId: '90', chatId: '90', name: 'Gal' }));
  const again = await confirmed(`/api/members/${noam.id}/invite`, { invite: noam.id });
  assert.equal(await joinMember(ctx, tokenOf(again.url), { userId: '90', chatId: '90', name: 'Gal' }), 'taken', 'a Telegram account belongs to one of them');
  assert.equal(await newestWaiting(ctx) > Date.now() - 60_000, true, 'an alert is seen at once, not in the next round');
  await alerts();

  // A new code of one does not cancel the other's.
  const galCode = await createMemberCode(ctx, { telegramUserId: '90' });
  const connect = async (code: string, name: string) => {
    const res = await call('POST', '/api/auth/pair', { code, name });
    assert.equal(res.statusCode, 200, res.body);
    return String(res.headers['set-cookie']).split(';')[0]!;
  };
  const noamCookie = await connect(noam.code.code, 'המחשב');
  const galCookie = await connect(galCode.code, 'הטלפון');
  const paired = (await alerts()).filter((t) => t.includes('מכשיר חדש חובר'));
  assert.equal(paired.length, 2);
  assert.ok(paired.some((t) => /נועם[\s\S]*המחשב/.test(t) && !t.includes('הטלפון')) && paired.some((t) => /גל[\s\S]*הטלפון/.test(t) && !t.includes('המחשב')));

  // Both change the same transaction: separate alerts, and names in the history, on both sites.
  for (const [cookie, text] of [[noamCookie, 'תיאור ראשון'], [galCookie, 'תיאור שני']] as const) assert.equal((await call('PATCH', `/api/transactions/${ids[0]}`, { userDescription: text }, { cookie })).statusCode, 200);
  const changes = await alerts();
  assert.equal(changes.length, 2);
  assert.ok(changes.some((t) => t.includes('(נועם)') && t.includes('תיאור ראשון') && !t.includes('תיאור שני')) && changes.some((t) => t.includes('(גל)') && t.includes('תיאור שני')));
  for (const res of [await call('GET', `/api/transactions/${ids[0]}`, undefined, { cookie: galCookie }), await ask('GET', `/api/transactions/${ids[0]}`)]) {
    const h = res.json().history as { actor: string; actorName: string | null }[];
    assert.deepEqual(h.slice(0, 2).map((x) => [x.actor, x.actorName]), [['member', 'גל'], ['member', 'נועם']]);
  }

  // New transactions: every connected chat gets its own, and one that fails does not hold back the next.
  assert.ok(await joinMember(ctx, tokenOf(again.url), { userId: '91', chatId: '91', name: 'Noam' }), 'Telegram can be connected later');
  assert.equal((await call('GET', '/api/accounts', undefined, { cookie: noamCookie })).statusCode, 200, 'and the devices stay');
  await db.query(`UPDATE members SET linked_at = now() - interval '1 hour' WHERE removed_at IS NULL`);
  await db.query(`UPDATE transactions SET created_at = CASE WHEN id=$1 THEN now() - interval '20 minutes' ELSE now() - interval '2 hours' END`, [ids[0]]);
  const chats: string[] = [];
  const blocked = (async (_url: string, init: { body: string }) => {
    const chat = JSON.parse(init.body).chat_id;
    if (chat === '91') return new Response(JSON.stringify({ ok: false, error_code: 403, description: 'bot was blocked by the user' }), { status: 403 });
    chats.push(chat);
    return new Response(JSON.stringify({ ok: true, result: {} }));
  }) as unknown as typeof fetch;
  assert.equal(await sendMemberTransactions(ctx, null, blocked), 1);
  assert.deepEqual(chats, ['90']);

  // Removing one leaves the other as it was.
  assert.equal((await ask('DELETE', `/api/members/${noam.id}`)).statusCode, 200);
  assert.equal((await call('GET', '/api/accounts', undefined, { cookie: noamCookie })).statusCode, 401);
  assert.equal((await call('GET', '/api/accounts', undefined, { cookie: galCookie })).statusCode, 200);
  assert.deepEqual(((await ask('GET', '/api/members')).json() as { name: string; devices: { name: string }[] }[]).map((m) => [m.name, m.devices.map((d) => d.name)]), [['גל', ['הטלפון']]]);
  await assert.rejects(() => createMemberCode(ctx, { telegramUserId: '91' }));
  await alerts();
});

test('push messages about new transactions: each device for itself, and only to real push services', async () => {
  const one = await addMember(ctx, 'רוני');
  const connect = async () => String((await call('POST', '/api/auth/pair', { code: (await createMemberCode(ctx, { memberId: one })).code, name: 'x' })).headers['set-cookie']).split(';')[0]!;
  const [phone, tablet] = [await connect(), await connect()];
  const key = (await pushKeys(ctx)).publicKey;
  const state = async (cookie: string) => (await call('GET', '/api/push', undefined, { cookie })).json();
  assert.deepEqual(await state(phone), { on: false, publicKey: key });
  const keys = { p256dh: crypto.randomBytes(65).toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  const set = (cookie: string, endpoint: string, k: object = keys) => call('PUT', '/api/push', { endpoint, keys: k }, { cookie });
  for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://u@fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://evilpush.apple.com/x', 'https://postgres/x', 'https://192.168.1.10/x', 'https://[::1]/x', 'x']) {
    assert.equal((await set(phone, bad)).statusCode, 400, bad);
  }
  assert.equal((await set(phone, 'https://fcm.googleapis.com/fcm/send/a', { ...keys, auth: 'short' })).statusCode, 400);
  for (const [c, e] of [[phone, 'https://fcm.googleapis.com/fcm/send/a'], [phone, 'https://fcm.googleapis.com/fcm/send/b'], [tablet, 'https://web.push.apple.com/c']] as const) assert.equal((await set(c, e)).statusCode, 200, e);
  assert.equal((await state(phone)).on, true);

  const got: { endpoint: string; title: string; body: string; data: { txnId: string } }[] = [];
  let gone = '';
  const push: PushSender = { send: async (sub, payload) => { if (sub.endpoint === gone) return { gone: true }; got.push({ endpoint: sub.endpoint, ...JSON.parse(payload) }); return { gone: false }; } };
  await db.query(`UPDATE members SET removed_at=now() WHERE id<>$1 AND removed_at IS NULL`, [one]);
  await db.query(`UPDATE transactions SET created_at = now() - interval '20 minutes'`);
  assert.equal(await sendMemberTransactions(ctx, push, telegram), 0, 'nothing from before it was turned on');
  await db.query(`UPDATE member_push SET since = now() - interval '1 hour'`);
  await db.query(`UPDATE transactions SET created_at = now() - interval '2 hours' WHERE id<>$1`, [ids[0]]);
  assert.equal(await sendMemberTransactions(ctx, push, telegram), 2);
  assert.equal(await sendMemberTransactions(ctx, push, telegram), 0, 'once each');
  assert.deepEqual(got.map((g) => g.endpoint).sort(), ['https://fcm.googleapis.com/fcm/send/b', 'https://web.push.apple.com/c'], 'the newest address of each device');
  assert.match(got[0]!.title + got[0]!.body, /חיוב חדש[\s\S]*WOLT/);
  assert.equal(got[0]!.data.txnId, ids[0]);

  // Off, gone, disconnected: nothing more.
  const again = async () => { got.length = 0; await db.query('DELETE FROM member_push_sent'); await sendMemberTransactions(ctx, push, telegram); return got.map((g) => g.endpoint); };
  assert.equal((await call('DELETE', '/api/push', undefined, { cookie: phone })).statusCode, 200);
  assert.deepEqual(await again(), ['https://web.push.apple.com/c']);
  gone = 'https://web.push.apple.com/c';
  assert.deepEqual(await again(), []);
  assert.equal((await state(tablet)).on, false, 'an address the browser gave up is forgotten');
  await set(phone, 'https://fcm.googleapis.com/fcm/send/b');
  await db.query(`UPDATE member_push SET since = now() - interval '1 hour'`);
  assert.deepEqual(await again(), ['https://fcm.googleapis.com/fcm/send/b']);
  await call('POST', '/api/auth/logout', {}, { cookie: phone });
  assert.deepEqual(await again(), []);

  // A test message: every way that account is reached, and only that account.
  await set(tablet, 'https://web.push.apple.com/d');
  const results = await sendTestNotice(ctx, one, push, telegram);
  assert.deepEqual(results, [{ channel: 'push', device: 'x', ok: true }]);
  assert.deepEqual(got.at(-1)!.endpoint, 'https://web.push.apple.com/d');
  assert.match(got.at(-1)!.title + got.at(-1)!.body, /בדיקת התראה[\s\S]*אין תנועה חדשה/);
  const target = (await owner.inject({ method: 'GET', url: '/api/notifications/test', headers: { cookie: ownerCookie } })).json().find((t: { id: string }) => t.id === one);
  assert.deepEqual(target, { id: one, name: 'רוני', telegram: false, devices: ['x'] });
  sent.length = 0;
  const own = await owner.inject({ method: 'POST', url: '/api/notifications/test', headers: { cookie: ownerCookie }, payload: { to: 'owner' } });
  assert.deepEqual(own.json(), [{ channel: 'telegram', device: null, ok: true }]);
  assert.deepEqual(sent.splice(0).map((m) => m.chat_id), ['42']);
  gone = 'https://web.push.apple.com/d';
  assert.equal((await sendTestNotice(ctx, one, push, telegram))[0]!.ok, false);
  await assert.rejects(() => sendTestNotice(ctx, one, push, telegram), /אין לאן לשלוח/, 'an address the browser gave up is forgotten');
  assert.equal((await owner.inject({ method: 'POST', url: '/api/notifications/test', payload: { to: 'owner' } })).statusCode, 401);
  assert.equal((await call('POST', '/api/notifications/test', { to: 'owner' }, { cookie: tablet })).statusCode, 404, 'their site has no such thing');
  await removeMember(ctx, one);
  await alerts();
});

test('numbers are covered in texts, and what the page needs stays as it is', () => {
  const same = { id: '11111111-2222-3333-4444-555555555555', at: '2026-12-10T08:26:12.123456+02:00', color: '#123456', amount: '1234567.00', n: 1234567, key: '1234567890', userDescription: 'טלפון 0501234567', date: '2026-12-10' };
  assert.deepEqual(maskNumbers(same), same);
  assert.deepEqual(maskNumbers({ a: [{ description: 'לחשבון 12-345-678901' }], merchant: '123456' }), { a: [{ description: 'לחשבון ****' }], merchant: '****' });
  for (const [text, covered] of [
    ['כרטיס 1234-5678-9012-3456', 'כרטיס ****'], ['כרטיס 4580 1234 5678 9012.', 'כרטיס ****.'], ['לחשבון-12-345-67890', 'לחשבון-****'], ['12/345/67890 דנה', '**** דנה'],
  ]) assert.equal(maskNumbers(text), covered);
  for (const text of ['מ-2026-11-05 עד 2026-12-05', '05/11/2026-05/12/2026', '2026-2027', 'תשלום 3/12', '10-12-2026', 'cat:a11b1111-2222-3333-4444-55555c5555ab', '1,234.50 120 2026']) assert.equal(maskNumbers(text), text);
});

test('country and device names', () => {
  assert.equal(countryOf('192.168.1.7'), 'הרשת הפרטית');
  assert.equal(countryOf('::ffff:8.8.8.8'), 'ארצות הברית');
  assert.equal(countryOf('not an address'), 'לא ידועה');
  assert.equal(deviceOf('Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36'), 'Android (SM-S918B) · Chrome');
  assert.equal(deviceOf('<script>'), 'מכשיר לא מזוהה · דפדפן לא מזוהה');
});
