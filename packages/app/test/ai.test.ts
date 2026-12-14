import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { maskDigits, sanitizeRaw, sanitizeValue, assertSafePayload, extractJson, type AiProvider, type GenerateRequest } from '@fintrack/ai';
import { aiAudit, aiWriteFinql, runAiReview, ingestLogin, loadCatalogs, patchSettings, processTransactions, rebuildLedger, silentLogger, type AppContext } from '../src/index.ts';
import { classifyError } from '../src/ai-router.ts';

let db: Db;
let ctx: AppContext;
const calls: GenerateRequest[] = [];
let script: ((req: GenerateRequest) => unknown)[] = [];
const fake: AiProvider = {
  async generate(req) {
    calls.push(req);
    const fn = script.shift();
    const json = fn ? fn(req) : {};
    return { text: JSON.stringify(json), json, usage: { model: req.model, inputTokens: 100, outputTokens: 50, costUsd: 0.001 }, sources: [] };
  },
  async listModels() { return ['gemini-x-flash']; },
};
let ids: string[] = [];
let catId = (name: string) => '';

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('e'.repeat(64))), userId, log: silentLogger, now: () => new Date('2026-11-23T09:00:00Z'), ai: fake };
  await patchSettings(ctx, { ai: { enabled: true, models: { classify: 'gemini-x-flash', audit: 'gemini-x-flash', finql: 'gemini-x-flash' } } }, 'system');
  const login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','c','x') RETURNING id`, [userId])).rows[0]!.id;
  const lex = (await loadCatalogs(db, userId)).lexicon;
  const iso = (d: string) => new Date(`${d}T00:00:00+02:00`).toISOString();
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1', txns: [
    { date: iso('2026-11-02'), processedDate: iso('2026-12-10'), chargedAmount: -89, description: 'FACEBK ADS 123456789012', memo: 'card 4580123456789012', status: 'completed' },
    { date: iso('2026-11-03'), processedDate: iso('2026-12-10'), chargedAmount: -40, description: 'זארה', status: 'completed' },
  ] }], lex);
  ids = r.changedTxnIds;
  await processTransactions(ctx, ids);
  await rebuildLedger(ctx);
  const cats = (await db.query<{ id: string; name: string }>('SELECT id, name FROM categories')).rows;
  catId = (name) => cats.find((c) => c.name === name)!.id;
});
after(async () => { await db.close(); });

test('sanitizer masks long numbers and drops secret keys', () => {
  assert.equal(maskDigits('card 4580123456789012'), 'card ****9012');
  assert.deepEqual(sanitizeRaw({ description: 'x 123456789', password: 'p', chargedAmount: -5, accountNumber: '12345678' }), { description: 'x ****6789', chargedAmount: -5 });
  assert.throws(() => assertSafePayload({ a: '1234567890123' }, []));
  assert.deepEqual(extractJson('here:\n```json\n{"a":[1,{"b":"}"}]}\n```'), { a: [1, { b: '}' }] });
});

type Item = { id: string; merchant: string; amount: number; currency: string; foreignCurrency?: string };

test('AI review: uncertain transactions are sent, forbidden answers are not applied, nothing is asked twice', async () => {
  script = [(req) => {
    const p = JSON.parse(req.prompt) as { categories: { id: string; name: string }[]; items: Item[] };
    const code = (name: string) => p.categories.find((c) => c.name === name)!.id;
    assert.ok(!req.prompt.includes('4580123456789012'), 'card number never sent');
    assert.match(req.system!, /בכל תנועה שאל אם הסכום סביר/);
    assert.deepEqual(p.items.map((i) => i.currency), ['ILS', 'ILS']);
    return { results: p.items.map((it) => it.merchant?.includes('FACEBK')
      ? { id: it.id, candidates: [{ categoryId: code('שירותים מקצועיים'), p: 0.9 }], reason: 'פרסום בפייסבוק' }
      : { id: it.id, candidates: [{ categoryId: code('משכורת'), p: 0.99 }], reason: 'שגוי בכוונה' }) };
  }];
  assert.deepEqual(await runAiReview(ctx), { asked: 2, answered: 2 });
  const fb = (await db.query<{ category_source: string }>(`SELECT category_source FROM transactions WHERE id=$1`, [ids[0]])).rows[0]!;
  assert.equal(fb.category_source, 'ai');
  const salary = (await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM transactions WHERE category_id=$1`, [catId('משכורת')])).rows[0]!;
  assert.equal(salary.n, '0', 'income is not allowed on a charge');
  const review = (await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM review_items WHERE txn_id=$1 AND status='open'`, [ids[0]])).rows[0]!;
  assert.equal(review.n, '1', 'Gemini alone only suggests');
  const before = calls.length;
  assert.equal(await runAiReview(ctx), null, 'still uncertain, but Gemini has already answered');
  assert.equal(calls.length, before);
});

test('a model that cannot take instructions is skipped, not fatal', () => {
  assert.equal(classifyError(new Error('{"error":{"code":400,"message":"Developer instruction is not enabled for api version v1. Use api version v1beta instead.","status":"INVALID_ARGUMENT"}}')).kind, 'missing');
  assert.equal(classifyError(new Error('{"error":{"code":400,"message":"Request contains an invalid argument."}}')).kind, 'other');
});

test('AI audit stores only verifiable findings', async () => {
  script = [() => ({ findings: [
    { type: 'misclassification', severity: 'warning', txnIds: [ids[1]], title: 'זארה זו חנות בגדים', explanation: 'לפי חיפוש', suggestedCategoryId: catId('בגדים והנעלה') },
    { type: 'other', severity: 'critical', txnIds: ['00000000-0000-0000-0000-000000000000'], title: 'ממצא מומצא', explanation: 'x' },
  ] })];
  const r = await aiAudit(ctx);
  assert.equal(r.findings, 1);
  const f = (await db.query<{ source: string; suggestion: { action: string } }>(`SELECT source, suggestion FROM findings WHERE source='ai'`)).rows;
  assert.equal(f.length, 1);
  assert.equal(f[0]!.suggestion.action, 'set_category');
});

test('AI audit: numbers from the bank do not stop it, and a reply that is cut off or misshapen does not either', async () => {
  assert.doesNotThrow(() => assertSafePayload(sanitizeValue([{ raw: { chargedAmount: -33.300000000000004, identifier: 12345678901 }, why: 'העברה לחשבון 123456789012' }]), []));
  assert.equal(JSON.stringify(sanitizeValue([{ a: 12345678901, b: -120.5, c: 2026 }])), '[{"a":"****8901","b":-120.5,"c":2026}]');
  script = [(req) => { assert.ok(!/\d{9,}/.test(req.prompt.replace(/[0-9a-f-]{36}/g, ''))); return { findings: [null, { txnIds: 'x' }, { type: 'fee', severity: 'info', txnIds: [ids[0]] }] }; }];
  assert.equal((await aiAudit(ctx)).findings, 0);
  script = [() => ({ findings: 'none' })];
  assert.equal((await aiAudit(ctx)).findings, 0);
});

test('AI FinQL authoring retries with checker errors until valid', async () => {
  const bad = { finql: 'metric "x" where category = "בגדים" value sum(spend) period all', explanation: 'x' };
  const good = { finql: 'metric "בגדים" where category = "בגדים והנעלה" value sum(spend) period all', explanation: 'כל ההוצאות על בגדים' };
  script = [() => bad, (req) => { assert.match(req.prompt, /תקן/); return good; }];
  const r = await aiWriteFinql(ctx, 'כמה הוצאתי על בגדים?');
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.match(r.source ?? '', /בגדים והנעלה/);
});

test('model router: light model for one item, flash for bulk, pro for audit; quota error falls back', async () => {
  const { rankModels, routedGenerate } = await import('../src/index.ts');
  const models = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-flash-image', 'gemini-2.0-flash'];
  assert.equal(rankModels(models, 'classify_one')[0], 'gemini-2.5-flash-lite');
  assert.equal(rankModels(models, 'classify_bulk')[0], 'gemini-2.5-flash');
  assert.equal(rankModels(models, 'audit')[0], 'gemini-2.5-pro');
  assert.ok(!rankModels(models, 'audit').includes('gemini-2.5-flash-image'));
  let n = 0;
  const flaky: AiProvider = {
    async generate(req) { n++; if (req.model === 'gemini-2.5-flash') throw new Error('429 RESOURCE_EXHAUSTED: quota exceeded per day'); return { text: '{}', json: {}, usage: { model: req.model, inputTokens: 1, outputTokens: 1, costUsd: 0 }, sources: [] }; },
    async listModels() { return models; },
  };
  await db.query(`DELETE FROM ai_cache WHERE key LIKE 'router:%'`);
  const res = await routedGenerate({ ...ctx, ai: flaky }, flaky, 'classify_bulk', '', { system: 's', prompt: 'p' });
  assert.notEqual(res.usage.model, 'gemini-2.5-flash');
  assert.equal(n, 2);
  const blocked = (await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM ai_cache WHERE key='router:block:gemini-2.5-flash' AND expires_at > now()`)).rows[0]!;
  assert.equal(blocked.n, '1');
});

test('router waits and retries when every model is overloaded; a real error is not retried', async () => {
  const { routedGenerate, classifyError } = await import('../src/index.ts');
  const busy = '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary.","status":"UNAVAILABLE"}}';
  assert.equal(classifyError(new Error(busy)).kind, 'busy');
  assert.equal(classifyError(new Error('429 RESOURCE_EXHAUSTED quota')).kind, 'quota');
  assert.equal(classifyError(new Error('400 INVALID_ARGUMENT bad schema')).kind, 'other');
  let calls = 0;
  const waited: number[] = [];
  const p: AiProvider = {
    async generate(req) { calls++; if (calls <= 3) throw new Error(busy); return { text: '{}', json: {}, usage: { model: req.model, inputTokens: 1, outputTokens: 1, costUsd: 0 }, sources: [] }; },
    async listModels() { return ['gemini-2.5-flash', 'gemini-2.5-flash-lite']; },
  };
  const c = { ...ctx, ai: p, sleep: async (ms: number) => { waited.push(ms); } };
  await db.query(`DELETE FROM ai_cache WHERE key LIKE 'router:%'`);
  await routedGenerate(c, p, 'classify_bulk', '', { system: 's', prompt: 'p' }, { waitsMs: [1000, 2000] });
  assert.deepEqual(waited, [1000], 'both models busy → one pause → success on the next round');
  calls = 0;
  await db.query(`DELETE FROM ai_cache WHERE key LIKE 'router:%'`);
  await assert.rejects(routedGenerate(c, { ...p, async generate() { throw new Error(busy); } }, 'classify_bulk', '', { system: 's', prompt: 'p' }, { waitsMs: [1] }), /עמוסים/);
});

test('sanitizer keeps every item of the list and keeps dates, still masks identifiers', async () => {
  const { sanitizeValue } = await import('@fintrack/ai');
  const out = sanitizeValue(Array.from({ length: 450 }, (_, i) => ({ id: `t${i}`, date: '2026-11-05', description: 'העברה 4580123456789012' }))) as { date: string; description: string }[];
  assert.equal(out.length, 450);
  assert.equal(out[449]!.date, '2026-11-05');
  assert.ok(!out[0]!.description.includes('4580123456789012'));
});

test('coach: the model receives shekels, and today and the saving are computed here, not by the model', async () => {
  const { aiCoach } = await import('../src/index.ts');
  ctx.now = () => new Date('2026-12-23T09:00:00Z');
  let sent: { topFlexible: { name: string; avg: number }[]; expense: Record<string, number> } | null = null;
  script = [(req) => {
    sent = JSON.parse(req.prompt);
    return { summary: 's', recommendations: [
      { category: sent!.topFlexible[0]?.name ?? '-', suggested: 1, currentAvg: 999999, monthlySaving: 999999, why: 'w' },
      { category: 'קטגוריה שלא קיימת', suggested: 1, why: 'w' },
    ] };
  }];
  const flexible = catId('קניות אונליין');
  await db.query('UPDATE transactions SET category_id=$2, category_source=\'manual\' WHERE id=$1', [ids[0], flexible]);
  await rebuildLedger(ctx);
  const advice = (await aiCoach(ctx)) as { recommendations: { currentAvg: number; suggested: number; monthlySaving: number }[] };
  assert.equal(sent!.expense['2026-11'], 129, '89 + 40 shekels, not 12,900 agorot');
  assert.equal(advice.recommendations.length, 1, 'an invented category is dropped');
  const r = advice.recommendations[0]!;
  assert.equal(r.currentAvg, sent!.topFlexible[0]!.avg);
  assert.equal(r.monthlySaving, r.currentAvg - r.suggested);
  assert.ok(r.currentAvg <= 129);
});

test('essentiality suggestions come back with names, so they can be shown and applied', async () => {
  const { aiSuggestEssentiality } = await import('../src/index.ts');
  script = [(req) => { const cats = JSON.parse(req.prompt) as { id: string }[]; assert.equal(cats[0]!.id, 'c1'); return { items: [{ categoryId: 'c1', essentiality: 'flexible', why: 'w' }, { categoryId: 'c9999', essentiality: 'flexible' }] }; }];
  const r = await aiSuggestEssentiality(ctx);
  assert.equal(r.length, 1);
  assert.ok(r[0]!.name && r[0]!.categoryId && r[0]!.current);
});

test('a cut-off Gemini reply is reported in words', async () => {
  const { aiSuggestEssentiality } = await import('../src/index.ts');
  script = [() => { throw new SyntaxError('Unterminated string in JSON at position 4994'); }];
  await assert.rejects(aiSuggestEssentiality(ctx), /קטועה/);
});

test('every example in the AI instructions is valid FinQL', async () => {
  const { finqlSystem } = await import('@fintrack/ai');
  const { parse } = await import('@fintrack/finql');
  const examples = finqlSystem('', '').split('דוגמאות:')[1]!.split('מקורות ושדות')[0]!.split('\n').filter((l) => l.startsWith('metric'));
  assert.equal(examples.length, 3);
  for (const e of examples) parse(e);
});

test('AI review: certain ones wait for the daily time or travel with an uncertain one; approved ones never change', async () => {
  const login = (await db.query<{ id: string }>(`SELECT id FROM account_logins LIMIT 1`)).rows[0]!.id;
  const lex = (await loadCatalogs(db, ctx.userId)).lexicon;
  const add = async (rows: [string, number, string][]) => {
    const r = await ingestLogin(ctx, login, [{ accountNumber: '1', txns: rows.map(([d, amount, description]) => ({ date: `${d}T00:00:00+02:00`, processedDate: `${d}T00:00:00+02:00`, chargedAmount: amount, originalAmount: amount, description, status: 'completed' as const })) }], lex);
    await processTransactions(ctx, r.changedTxnIds);
    return r.changedTxnIds;
  };
  const row = async (id: string) => (await db.query<{ category_id: string; category_source: string; advisory: boolean | null }>(
    `SELECT t.category_id, t.category_source, o.advisory FROM transactions t LEFT JOIN ai_opinions o ON o.txn_id=t.id WHERE t.id=$1`, [id])).rows[0]!;
  const answerAll = (name: string) => (req: GenerateRequest) => {
    const p = JSON.parse(req.prompt) as { categories: { id: string; name: string }[]; items: Item[] };
    return { results: p.items.map((it) => ({ id: it.id, candidates: [{ categoryId: p.categories.find((c) => c.name === name)!.id, p: 0.95 }], reason: 'x' })) };
  };

  const [fuel, approved] = await add([['2026-11-10', -200, 'סונול תחנה'], ['2026-11-11', -150, 'פזומט']]);
  await db.query(`UPDATE transactions SET is_reviewed=true WHERE id=$1`, [approved]);
  const kept = (await row(approved!)).category_id;
  const before = calls.length;
  assert.equal(await runAiReview(ctx), null, 'nothing uncertain and it is 11:00');
  assert.equal(calls.length, before);

  const [vague] = await add([['2026-11-12', -33, 'QWZX LTD']]);
  script = [answerAll('סופר ומכולת')];
  const withIt = await runAiReview(ctx);
  assert.deepEqual(withIt, { asked: 3, answered: 3 }, 'the uncertain one takes the others along');
  assert.ok(vague && fuel);
  assert.equal((await row(approved!)).category_id, kept, 'approved: unchanged');
  assert.equal((await row(approved!)).advisory, true);
  await processTransactions(ctx, [approved!]);
  assert.equal((await row(approved!)).category_id, kept, 'and a later re-processing does not weigh that opinion either');

  const [late] = await add([['2026-11-13', -180, 'סונול דרום']]);
  assert.equal(await runAiReview(ctx), null);
  const c21 = { ...ctx, now: () => new Date('2026-11-23T19:30:00Z') }; // 21:30 in Israel
  script = [answerAll('דלק וטעינה')];
  assert.deepEqual(await runAiReview(c21), { asked: 1, answered: 1 }, 'the daily look');
  assert.ok(late);
  assert.equal(await runAiReview(c21), null, 'once a day');
});

test('AI review: when Gemini fails it waits, then tries again', async () => {
  const login = (await db.query<{ id: string }>(`SELECT id FROM account_logins LIMIT 1`)).rows[0]!.id;
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1', txns: [{ date: '2026-11-14T00:00:00+02:00', processedDate: '2026-11-14T00:00:00+02:00', chargedAmount: -12, originalAmount: -12, description: 'KJHG CO', status: 'completed' }] }], (await loadCatalogs(db, ctx.userId)).lexicon);
  await processTransactions(ctx, r.changedTxnIds);
  script = [() => { throw new Error('bad request: nope'); }];
  assert.deepEqual(await runAiReview(ctx), { asked: 0, answered: 0 });
  const n = calls.length;
  assert.equal(await runAiReview(ctx), null, 'no hammering');
  assert.equal(calls.length, n);
  script = [(req) => ({ results: (JSON.parse(req.prompt) as { items: Item[] }).items.map((it) => ({ id: it.id, candidates: [{ categoryId: 'c1', p: 0.4 }] })) })];
  const sixMinutesLater = new Date(ctx.now().getTime() + 6 * 60_000);
  assert.deepEqual(await runAiReview({ ...ctx, now: () => sixMinutesLater }), { asked: 1, answered: 1 });
});
