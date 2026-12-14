/**
 * Gemini inside the site (plan §15.1): leftovers classification, periodic audit (with web
 * search), FinQL authoring, receipts, monthly coach, essentiality. Every call: enabled check →
 * budget check → sanitize → structured output → validate → record usage.
 */
import { AUDIT_SYSTEM, auditSchema, CLASSIFY_LIST_SYSTEM, classifySchema, COACH_SYSTEM, coachSchema, ESSENTIALITY_SYSTEM, essentialitySchema, finqlSystem, finqlTextSchema, geminiProvider, RECEIPT_SYSTEM, receiptSchema, sanitizeRaw, sanitizeValue, assertSafePayload, maskDigits, type AiProvider, type GenerateRequest, type GenerateResult } from '@fintrack/ai';
import { routedGenerate, routerStatus, type AiTask, type RouteOptions } from './ai-router.ts';
import { behaviorGuard, coachInput, coachInShekels, groundRecommendations, financialMonthKey, shiftMonthKey, todayIn, toAgorot, type ClassifyResult, type MonthlyCategoryTotals } from '@fintrack/core';
import { checkProgram, FinqlError, parse as parseFinql, SOURCES, type CheckIssue, type Program } from '@fintrack/finql';
import type { Settings } from '@fintrack/contracts';
import { loadCatalogs } from './catalog.ts';
import type { AppContext, Q } from './context.ts';
import { finqlCatalog } from './finql-service.ts';
import { upsertFinding } from './findings.ts';
import { enqueue } from './notify.ts';
import { UserError } from './ops.ts';
import { loadTxnsForAnalysis, processTransactions } from './process.ts';
import { loadSettings } from './settings.ts';

type Purpose = 'classify' | 'audit' | 'receipts' | 'finql' | 'coach';

export async function getSecret(ctx: AppContext, name: string): Promise<string | null> {
  const r = (await ctx.db.query<{ value_enc: string }>('SELECT value_enc FROM secrets WHERE name=$1', [name])).rows[0];
  return r ? ctx.cipher.decrypt(r.value_enc) : null;
}

export async function setSecret(ctx: AppContext, name: string, value: string | null): Promise<void> {
  if (value === null) await ctx.db.query('DELETE FROM secrets WHERE name=$1', [name]);
  else await ctx.db.query('INSERT INTO secrets(name, value_enc) VALUES ($1,$2) ON CONFLICT (name) DO UPDATE SET value_enc=EXCLUDED.value_enc, updated_at=now()', [name, ctx.cipher.encrypt(value)]);
}

async function provider(ctx: AppContext): Promise<AiProvider> {
  if (ctx.ai) return ctx.ai;
  const key = await getSecret(ctx, 'gemini_api_key');
  if (!key) throw new UserError('ai_not_configured', 'לא הוגדר מפתח Gemini');
  return geminiProvider(key);
}

type Gen = (task: AiTask, req: Omit<GenerateRequest, 'model'>, route?: RouteOptions) => Promise<GenerateResult>;

export async function prepare(ctx: AppContext, purpose: Purpose): Promise<{ s: Settings; p: AiProvider; gen: Gen }> {
  const s = await loadSettings(ctx.db, ctx.userId);
  if (!s.ai.enabled) throw new UserError('ai_disabled', 'ה-AI כבוי בהגדרות');
  const spent = (await ctx.db.query<{ day: string | null; month: string | null }>(
    `SELECT sum(cost_usd) FILTER (WHERE ts > now() - interval '1 day')::text AS day, sum(cost_usd) FILTER (WHERE ts > now() - interval '30 days')::text AS month FROM ai_usage`)).rows[0]!;
  if (Number(spent.day ?? 0) >= s.ai.dailyCostCapUsd) throw new UserError('ai_budget', 'הגעת לתקרת עלות ה-AI היומית');
  if (Number(spent.month ?? 0) >= s.ai.monthlyCostCapUsd) throw new UserError('ai_budget', 'הגעת לתקרת עלות ה-AI החודשית');
  const p = await provider(ctx);
  // The model is picked per call by the router (manual choice in settings first, then automatic by task + quota).
  return { s, p, gen: (task, req, route) => routedGenerate(ctx, p, task, s.ai.models[purpose] ?? '', req, route) };
}

async function record(q: Q, purpose: Purpose, u: { model: string; inputTokens: number; outputTokens: number; costUsd: number }): Promise<void> {
  await q.query('INSERT INTO ai_usage(purpose, model, input_tokens, output_tokens, cost_usd) VALUES ($1,$2,$3,$4,$5)', [purpose, u.model, u.inputTokens, u.outputTokens, u.costUsd]);
}

// ── classification: Gemini gives a probability distribution, the engine weighs it with everything else ──────

export interface AiOpinion { candidates: { categoryId: string; p: number }[]; reason: string | null }

/** One interactive request. A cut-off or refused reply becomes a message a person can act on, not a crash. */
async function askOnce(gen: Gen, task: Parameters<Gen>[0], req: Parameters<Gen>[1]): Promise<GenerateResult> {
  try {
    return await gen(task, req);
  } catch (e) {
    if (e instanceof UserError) throw e;
    const msg = (e as Error).message ?? String(e);
    if (e instanceof SyntaxError || /no JSON in reply|unterminated JSON/.test(msg)) throw new UserError('ai_bad_reply', 'התשובה של Gemini הגיעה קטועה. נסה שוב.');
    throw new UserError('ai_failed', `Gemini דחה את הבקשה: ${msg.slice(0, 160)}`);
  }
}

/** Results stored before the units fix are in the wrong units: a new key leaves them behind. */
export const COACH_CACHE = 'coach2:';

/** Accepts the distribution shape and the older single-answer shape; keeps only real categories, p in 0..1, Σp ≤ 1. */
export function normalizeOpinion(r: unknown, valid: (id: string) => boolean): AiOpinion | null {
  const x = r as { candidates?: { categoryId?: string; p?: number; probability?: number }[]; categoryId?: string; confidence?: number; reason?: string };
  let c = Array.isArray(x.candidates) ? x.candidates.map((k) => ({ categoryId: String(k.categoryId ?? ''), p: Number(k.p ?? k.probability ?? 0) }))
    : x.categoryId ? [{ categoryId: String(x.categoryId), p: Number(x.confidence ?? 0) }] : [];
  c = c.filter((k) => valid(k.categoryId) && Number.isFinite(k.p) && k.p > 0).map((k) => ({ ...k, p: Math.min(1, k.p) }));
  const merged = new Map<string, number>();
  for (const k of c) merged.set(k.categoryId, (merged.get(k.categoryId) ?? 0) + k.p);
  c = [...merged.entries()].map(([categoryId, p]) => ({ categoryId, p })).sort((a, b) => b.p - a.p).slice(0, 4);
  const sum = c.reduce((a, k) => a + k.p, 0);
  if (sum > 1) c = c.map((k) => ({ ...k, p: k.p / sum }));
  c = c.map((k) => ({ ...k, p: Number(k.p.toFixed(4)) }));
  return c.length ? { candidates: c, reason: x.reason ? String(x.reason).slice(0, 300) : null } : null;
}

type AnalysisTxn = Awaited<ReturnType<typeof loadTxnsForAnalysis>>[number];

// ── full-history scan (from settings): never changes manual classifications – it reports ─────────────────

export interface ScanStatus {
  scanId: string; state: 'running' | 'done' | 'partial' | 'failed'; startedAt: string; finishedAt?: string; phase: string;
  monthsBack: number | null; total: number; done: number; requests: number; unanswered?: number; counts?: Record<string, number>; error?: string;
}

async function setScanStatus(ctx: AppContext, st: ScanStatus): Promise<void> {
  await ctx.db.query(`INSERT INTO ai_cache(key, purpose, value) VALUES ('scan:status','scan',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, created_at=now()`, [JSON.stringify(st)]);
}
export async function aiScanStatus(ctx: AppContext): Promise<ScanStatus | null> {
  return (await ctx.db.query<{ value: ScanStatus }>(`SELECT value FROM ai_cache WHERE key='scan:status'`)).rows[0]?.value ?? null;
}

/** A restart kills a running scan; say so (otherwise it looks "running" forever) so it can be continued. */
export async function markInterruptedScan(ctx: AppContext): Promise<void> {
  const st = await aiScanStatus(ctx);
  if (st?.state !== 'running') return;
  await setScanStatus(ctx, { ...st, state: st.done > 0 ? 'partial' : 'failed', finishedAt: new Date().toISOString(), error: 'השרת הופעל מחדש באמצע הסריקה' });
}

export const TECH_KINDS = ['card_settlement', 'own_transfer', 'prepaid_load', 'credit_line', 'adjustment'];
export const SCAN_BATCH = 150;
/** Background work can afford to be patient with an overloaded model. */
const SCAN_WAITS = [20_000, 60_000, 150_000, 300_000];
const ACCOUNT_HE: Record<string, string> = { credit_card: 'כרטיס אשראי', checking: 'עו"ש', prepaid: 'כרטיס נטען', wallet: 'ארנק', savings: 'חיסכון', manual: 'ידני' };

type Cats = Awaited<ReturnType<typeof loadCatalogs>>;

/** Send these transactions as one list and get an answer per transaction. A cut-off reply splits the list. */
export async function askList(ctx: AppContext, gen: Gen, cat: Cats, batch: AnalysisTxn[], route: RouteOptions, onRequest: () => void): Promise<Map<string, { op: AiOpinion; model: string }>> {
  const real = [...cat.categories.values()].filter((c) => !c.archived && c.parentId);
  const codeToId = new Map(real.map((c, i) => [`c${i + 1}`, c.id]));
  const categories = real.map((c, i) => ({ id: `c${i + 1}`, name: c.name, parent: c.parentId ? cat.categories.get(c.parentId)?.name : null, behavior: c.behavior }));
  const items = batch.map((t, i) => ({
    id: `t${i + 1}`, date: t.txnDate, merchant: t.merchant, description: t.description && t.description !== t.merchant ? t.description : undefined, sector: t.sector ?? undefined,
    direction: t.amount < 0 ? 'חיוב' : 'זיכוי', amount: Math.abs(t.amount) / 100, currency: t.currency, foreignCurrency: t.originalCurrency && t.originalCurrency !== t.currency ? t.originalCurrency : undefined, kind: t.kind,
    account: ACCOUNT_HE[cat.accounts.get(t.accountId)?.kind ?? ''] ?? undefined, installments: t.installmentTotal && t.installmentTotal > 1 ? t.installmentTotal : undefined,
  }));
  const payload = { categories, items: sanitizeValue(items) };
  assertSafePayload(payload, []);
  let res: GenerateResult;
  try {
    res = await gen('classify_bulk', { system: CLASSIFY_LIST_SYSTEM, prompt: JSON.stringify(payload), schema: classifySchema as unknown as Record<string, unknown>, maxOutputTokens: 32000 }, route);
  } catch (e) {
    // A reply longer than the model allows arrives as broken JSON: ask again in two halves.
    if (batch.length > 10 && (e instanceof SyntaxError || /no JSON in reply|unterminated JSON/.test((e as Error).message))) {
      const half = Math.ceil(batch.length / 2);
      return new Map([...await askList(ctx, gen, cat, batch.slice(0, half), route, onRequest), ...await askList(ctx, gen, cat, batch.slice(half), route, onRequest)]);
    }
    throw e;
  }
  onRequest();
  await record(ctx.db, 'classify', res.usage);
  const out = new Map<string, { op: AiOpinion; model: string }>();
  for (const r of (res.json as { results?: { id: string; candidates?: { categoryId: string; p: number }[]; reason?: string }[] }).results ?? []) {
    const t = batch[Number(/^t(\d+)$/.exec(String(r.id))?.[1] ?? 0) - 1];
    if (!t) continue;
    const mapped = { ...r, candidates: (r.candidates ?? []).map((c) => ({ ...c, categoryId: codeToId.get(c.categoryId) ?? '' })) };
    const op = normalizeOpinion(mapped, (id) => cat.categories.has(id));
    if (op) out.set(t.id, { op, model: res.usage.model });
  }
  return out;
}

/** Gemini at least this sure, and the final category is a different one: a report of its own. */
const AI_GAP_MIN = 0.6;

export type Snapshot = { id: string; category_id: string | null; category_source: string; confidence: string | null; top?: string | null; p?: string | null };

/** Re-weigh the answered transactions and file what happened to each (done per batch, so nothing is lost). */
export async function applyAndReport(ctx: AppContext, cat: Cats, scanId: string, answered: AnalysisTxn[], before: Map<string, Snapshot>, keep: ReadonlySet<string> = new Set()): Promise<void> {
  const ids = answered.map((t) => t.id);
  // `keep`: transactions that must stay as they are, reported like manual ones.
  const auto = answered.filter((t) => t.categorySource !== 'manual' && !keep.has(t.id)).map((t) => t.id);
  if (auto.length) await processTransactions(ctx, auto, 'worker');
  const after = new Map((await ctx.db.query<Snapshot>(
    `SELECT t.id, t.category_id, t.category_source, t.category_confidence::text AS confidence, o.candidates->0->>'categoryId' AS top, o.candidates->0->>'p' AS p
     FROM transactions t LEFT JOIN ai_opinions o ON o.txn_id=t.id WHERE t.id = ANY($1::uuid[])`, [ids])).rows.map((x) => [x.id, x]));
  const isDefault = (id: string | null, src: string | null) => src === 'default' || !id || id === cat.bySystemKey.get('uncategorized') || id === cat.bySystemKey.get('income_unclassified');
  const rootOf = (id: string | null) => { const c = id ? cat.categories.get(id) : null; return c?.parentId ?? c?.id ?? null; };
  await ctx.db.query(`UPDATE ai_scan_results SET status='superseded' WHERE user_id=$1 AND status='open' AND txn_id = ANY($2::uuid[])`, [ctx.userId, ids]);
  for (const t of answered) {
    const b = before.get(t.id); const a = after.get(t.id);
    if (!b || !a) continue;
    const top = a.top ?? null;
    const p = a.p === null || a.p === undefined ? null : Number(a.p);
    let kind: string | null = null;
    if (b.category_source === 'manual' || keep.has(t.id)) {
      if (top && top !== b.category_id && p !== null && (p >= 0.75 || (p >= 0.55 && rootOf(top) !== rootOf(b.category_id)))) kind = 'manual_mismatch';
    } else if (top && p !== null && p >= AI_GAP_MIN && a.category_id !== top) kind = 'ai_gap'; // unusual – reported apart
    else if (isDefault(b.category_id, b.category_source) && !isDefault(a.category_id, a.category_source)) kind = 'newly_classified';
    else if (isDefault(a.category_id, a.category_source)) kind = 'still_unclassified';
    else if (a.category_id !== b.category_id) kind = 'changed';
    else if (top === a.category_id && Number(a.confidence ?? 0) > Number(b.confidence ?? 0) + 0.02) kind = 'ai_boosted';
    else if (top && top !== a.category_id && p !== null && p >= 0.5) kind = 'ai_disagrees';
    if (!kind) continue;
    await ctx.db.query(`INSERT INTO ai_scan_results(user_id, scan_id, txn_id, kind, before_category, before_source, before_conf, after_category, after_conf, ai_top, ai_p) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [ctx.userId, scanId, t.id, kind, b.category_id, b.category_source, b.confidence, a.category_id, a.confidence, top, p]);
  }
  await ctx.db.query('UPDATE ai_opinions SET scan_id=$1 WHERE txn_id = ANY($2::uuid[])', [scanId, ids]);
}

/**
 * Every transaction goes to Gemini on its own line, in lists of SCAN_BATCH; each list is applied and reported as
 * soon as it is answered. If it stops half way (overload, quota, restart), `resume` continues with the rest.
 */
export async function aiFullScan(ctx: AppContext, opts: { monthsBack?: number | null; resume?: boolean } = {}): Promise<ScanStatus> {
  const { gen } = await prepare(ctx, 'classify');
  const prev = opts.resume ? await aiScanStatus(ctx) : null;
  if (opts.resume && !prev) throw new UserError('nothing_to_resume', 'אין סריקה להמשיך');
  const scanId = prev?.scanId ?? crypto.randomUUID();
  const monthsBack = prev ? prev.monthsBack ?? null : opts.monthsBack ?? null;
  const st: ScanStatus = { scanId, state: 'running', startedAt: new Date().toISOString(), phase: 'טוען תנועות', monthsBack, total: 0, done: 0, requests: 0 };
  await setScanStatus(ctx, st);
  try {
    const cat = await loadCatalogs(ctx.db, ctx.userId);
    let txns = (await loadTxnsForAnalysis(ctx, ctx.db, 'all')).filter((t) => !TECH_KINDS.includes(t.kind));
    if (monthsBack) { const from = new Date(Date.now() - monthsBack * 30.44 * 864e5).toISOString().slice(0, 10); txns = txns.filter((t) => t.txnDate >= from); }
    st.total = txns.length;
    const handled = new Set((await ctx.db.query<{ txn_id: string }>('SELECT txn_id FROM ai_opinions WHERE scan_id=$1', [scanId])).rows.map((r) => r.txn_id));
    st.done = txns.filter((t) => handled.has(t.id)).length;
    // Same business next to each other (easier to judge consistently), each still its own line.
    const sigs = new Map((await ctx.db.query<{ id: string; merchant_signature: string | null }>('SELECT id, merchant_signature FROM transactions WHERE id = ANY($1::uuid[])', [txns.map((t) => t.id)])).rows.map((r) => [r.id, r.merchant_signature ?? '']));
    const todo = txns.filter((t) => !handled.has(t.id)).sort((a, b) => (sigs.get(a.id) ?? '').localeCompare(sigs.get(b.id) ?? '') || a.txnDate.localeCompare(b.txnDate));
    const before = new Map((await ctx.db.query<Snapshot>(
      'SELECT id, category_id, category_source, category_confidence::text AS confidence FROM transactions WHERE id = ANY($1::uuid[])', [todo.map((t) => t.id)])).rows.map((r) => [r.id, r]));

    const asking = () => { st.phase = `שולח ל-Gemini רשימות של עד ${SCAN_BATCH} תנועות ומקבל תשובה לכל תנועה`; };
    const route: RouteOptions = { waitsMs: SCAN_WAITS, onWait: async (ms) => { st.phase = `Gemini עמוס כרגע – ממתין ${Math.round(ms / 1000)} שניות ומנסה שוב`; await setScanStatus(ctx, st); } };
    let unanswered = 0;
    let stopped: Error | null = null;
    for (let i = 0; i < todo.length && !stopped; i += SCAN_BATCH) {
      const batch = todo.slice(i, i + SCAN_BATCH);
      asking(); await setScanStatus(ctx, st);
      try {
        const count = () => { st.requests++; };
        const answers = await askList(ctx, gen, cat, batch, route, count);
        // Anything Gemini skipped is asked once more. If that second ask fails, keep what already arrived.
        const skipped = batch.filter((t) => !answers.has(t.id));
        if (skipped.length) {
          try { for (const [id, a] of await askList(ctx, gen, cat, skipped, route, count)) answers.set(id, a); }
          catch (e) { stopped = e as Error; ctx.log.warn({ err: stopped.message.slice(0, 300) }, 'ai full scan stopped'); }
        }
        for (const [id, a] of answers) {
          await ctx.db.query(`INSERT INTO ai_opinions(txn_id, candidates, reason, model) VALUES ($1,$2,$3,$4) ON CONFLICT (txn_id) DO UPDATE SET candidates=EXCLUDED.candidates, reason=EXCLUDED.reason, model=EXCLUDED.model, advisory=false, scan_id=NULL, created_at=now()`, [id, JSON.stringify(a.op.candidates), a.op.reason, a.model]);
        }
        const answered = batch.filter((t) => answers.has(t.id));
        unanswered += batch.length - answered.length;
        if (answered.length) await applyAndReport(ctx, cat, scanId, answered, before);
        st.done += answered.length;
        await setScanStatus(ctx, st);
      } catch (e) {
        stopped = e as Error;
        ctx.log.warn({ err: stopped.message.slice(0, 300) }, 'ai full scan stopped');
      }
    }
    if (st.done > 0) await rebuildLedgerSafe(ctx);
    st.counts = Object.fromEntries((await ctx.db.query<{ kind: string; n: string }>('SELECT kind, count(*)::text AS n FROM ai_scan_results WHERE scan_id=$1 GROUP BY kind', [scanId])).rows.map((r) => [r.kind, Number(r.n)]));
    st.unanswered = unanswered;
    st.finishedAt = new Date().toISOString();
    if (stopped) Object.assign(st, { state: st.done > 0 ? 'partial' : 'failed', phase: 'נעצר', error: stopped instanceof UserError ? stopped.message : stopped.message.slice(0, 300) });
    else if (unanswered) Object.assign(st, { state: 'partial', phase: 'הסתיים עם תנועות בלי תשובה', error: `Gemini לא ענה על ${unanswered} תנועות. "המשך" ישלח רק אותן.` });
    else Object.assign(st, { state: 'done', phase: 'הסתיים' });
    await setScanStatus(ctx, st);
    return st;
  } catch (e) {
    Object.assign(st, { state: st.done > 0 ? 'partial' : 'failed', finishedAt: new Date().toISOString(), error: (e as Error).message.slice(0, 300) });
    await setScanStatus(ctx, st);
    throw e;
  }
}

async function rebuildLedgerSafe(ctx: AppContext): Promise<void> {
  const { rebuildLedger } = await import('./ledger-service.ts');
  await rebuildLedger(ctx);
}

// ── periodic audit ────────────────────────────────────────────────────────────────────

export async function aiAudit(ctx: AppContext): Promise<{ findings: number }> {
  const { s, gen } = await prepare(ctx, 'audit');
  if (!s.aiAudit.enabled) return { findings: 0 };
  const today = todayIn(s.general.timezone, ctx.now());
  const from = `${shiftMonthKey(today.slice(0, 7), -s.aiAudit.monthsBack + 1)}-01`;
  const cat = await loadCatalogs(ctx.db, ctx.userId);
  const rows = (await ctx.db.query<Record<string, unknown>>(
    `SELECT t.*, ct.trace_enc FROM transactions t JOIN accounts a ON a.id=t.account_id LEFT JOIN classification_traces ct ON ct.id = t.classification_trace_id
     WHERE a.user_id=$1 AND t.txn_date >= $2 ORDER BY t.txn_date`, [ctx.userId, from])).rows;
  const links = (await ctx.db.query<{ type: string; a_id: string; b_id: string | null; status: string; reason: { explanation?: string } }>(
    `SELECT l.type, l.a_id, l.b_id, l.status, l.reason FROM transaction_links l JOIN transactions t ON t.id=l.a_id JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND t.txn_date >= $2 AND l.status <> 'rejected'`, [ctx.userId, from])).rows;
  const open = (await ctx.db.query<{ title: string; txn_ids: string[] }>(`SELECT title, txn_ids FROM findings WHERE user_id=$1 AND status='open'`, [ctx.userId])).rows;
  const txns = rows.map((r) => {
    const trace = s.ai.send.classificationTrace && r.trace_enc ? ctx.cipher.decryptJson<{ decidedBy?: string; evidence?: { detail: string }[] }>(r.trace_enc as string) : null;
    return {
      id: r.id, date: r.txn_date, posted: r.posted_date, amount: Number(r.amount), currency: String(r.currency).trim(), original: r.original_amount === null ? null : Number(r.original_amount),
      originalCurrency: r.original_currency, fxSpreadPct: r.fx_spread_pct === null ? null : Number(r.fx_spread_pct), status: r.status, kind: r.tx_kind,
      account: cat.accounts.get(String(r.account_id))?.kind, merchant: ctx.cipher.decrypt(r.merchant_enc as string | null), memo: ctx.cipher.decrypt(r.memo_enc as string | null),
      category: r.category_id ? cat.categories.get(String(r.category_id))?.name : null, categorySource: r.category_source, confidence: r.category_confidence === null ? null : Number(r.category_confidence),
      why: trace ? { decidedBy: trace.decidedBy, evidence: trace.evidence?.slice(0, 3).map((e) => e.detail) } : undefined,
      installment: r.installment_total ? `${r.installment_number}/${r.installment_total}` : null,
      raw: s.ai.send.rawData ? sanitizeRaw(ctx.cipher.decryptJson(r.raw_enc as string | null)) : undefined,
    };
  });
  const categories = [...cat.categories.values()].filter((c) => !c.archived).map((c) => ({ id: c.id, name: c.name }));
  type Found = { type: string; severity: 'info' | 'warning' | 'critical'; txnIds: string[]; title: string; explanation: string; suggestedCategoryId?: string; sources?: { title: string; uri: string }[] };
  const ask = async (batch: typeof txns): Promise<{ found: Found[]; sources: { title: string; uri: string }[] }[]> => {
    const ids = new Set(batch.map((t) => String(t.id)));
    const payload = {
      categories, transactions: sanitizeValue(batch), openFindings: sanitizeValue(open.map((f) => f.title)),
      links: sanitizeValue(links.filter((l) => ids.has(l.a_id) || (l.b_id && ids.has(l.b_id))).map((l) => ({ type: l.type, a: l.a_id, b: l.b_id, status: l.status, why: l.reason?.explanation }))),
    };
    assertSafePayload(payload, []);
    try {
      const res = await gen('audit', { system: AUDIT_SYSTEM, prompt: JSON.stringify(payload), schema: auditSchema as unknown as Record<string, unknown>, webSearch: s.aiAudit.webSearch, maxOutputTokens: 32000 });
      await record(ctx.db, 'audit', res.usage);
      const found = (res.json as { findings?: unknown })?.findings;
      return [{ found: Array.isArray(found) ? found as Found[] : [], sources: res.sources }];
    } catch (e) {
      // A reply longer than the model allows arrives as broken JSON: ask again in two halves.
      if (batch.length <= 50 || !(e instanceof SyntaxError || /no JSON in reply|unterminated JSON/.test((e as Error).message))) throw e;
      const half = Math.ceil(batch.length / 2);
      return [...await ask(batch.slice(0, half)), ...await ask(batch.slice(half))];
    }
  };
  const known = new Set(txns.map((t) => String(t.id)));
  let created = 0;
  const fresh: { severity: string; title: string }[] = [];
  for (let i = 0; i < txns.length; i += 400) for (const { found, sources } of await ask(txns.slice(i, i + 400))) {
    for (const f of found) {
      // With web search the shape of the reply is not guaranteed.
      const ids = Array.isArray(f?.txnIds) ? f.txnIds.filter((x) => known.has(x)) : [];
      if (!ids.length || typeof f.title !== 'string' || typeof f.explanation !== 'string') continue; // never accept an unverifiable claim
      const sugg = f.suggestedCategoryId && cat.categories.has(f.suggestedCategoryId) ? { action: 'set_category', label: `שנה ל"${cat.categories.get(f.suggestedCategoryId)!.name}"`, payload: { categoryId: f.suggestedCategoryId } } : undefined;
      const ok = await upsertFinding(ctx.db, ctx.userId, {
        checkKey: `ai_${f.type}`, dedupeKey: `ai:${f.type}:${ids.sort().join(',')}`, severity: ['info', 'warning', 'critical'].includes(f.severity) ? f.severity : 'info', title: f.title.slice(0, 200),
        body: f.explanation, txnIds: ids, data: { sources: [...(Array.isArray(f.sources) ? f.sources : []), ...sources].slice(0, 5) }, suggestion: sugg,
      }, 'ai', ctx.cipher.encrypt(f.explanation));
      if (ok) { created++; fresh.push({ severity: ['info', 'warning', 'critical'].includes(f.severity) ? f.severity : 'info', title: f.title.slice(0, 200) }); }
    }
  }
  if (created) await enqueue(ctx.db, ctx.userId, s, { type: 'ai_audit', dedupeKey: `ai_audit:${today}`, title: 'ביקורת AI הסתיימה', body: `נמצאו ${created} ממצאים חדשים לבדיקה במסך "ממצאים".`,
    facts: { total: created, counts: Object.fromEntries(['critical', 'warning', 'info'].map((k) => [k, fresh.filter((x) => x.severity === k).length])),
      enc: ctx.cipher.encryptJson([...fresh].sort((a, b) => ['critical', 'warning', 'info'].indexOf(a.severity) - ['critical', 'warning', 'info'].indexOf(b.severity)).slice(0, 3).map((x) => x.title)) } }, ctx.now());
  return { findings: created };
}

// ── FinQL authoring ───────────────────────────────────────────────────────────────────

export async function aiWriteFinql(ctx: AppContext, request: string): Promise<{ ok: boolean; program: Program | null; source: string | null; explanation: string | null; issues: CheckIssue[]; attempts: number }> {
  const { gen } = await prepare(ctx, 'finql');
  const catalog = await finqlCatalog(ctx);
  const fieldsHelp = Object.entries(SOURCES).map(([k, v]) => `${k} (${v.he}): ${Object.entries(v.fields).map(([f, d]) => `${f}=${d.he}`).join('; ')}`).join('\n');
  const catalogHelp = `היום: ${catalog.today}\nקטגוריות: ${catalog.categories.map((c) => c.name).join(', ')}\nחשבונות: ${catalog.accounts.map((a) => a.name).join(', ')}\nטיולים: ${catalog.trips.map((t) => t.name).join(', ') || 'אין'}`;
  let prompt = request;
  let issues: CheckIssue[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await askOnce(gen, 'finql', { system: finqlSystem(fieldsHelp, catalogHelp), prompt, schema: finqlTextSchema as unknown as Record<string, unknown>, maxOutputTokens: 16000 });
    await record(ctx.db, 'finql', res.usage);
    const reply = res.json as { finql?: string; explanation?: string };
    const explanation = reply.explanation?.slice(0, 600) ?? null;
    const text = (reply.finql ?? '').trim();
    if (!text) return { ok: false, program: null, source: null, explanation, issues: [{ path: 'finql', message: explanation ?? 'Gemini לא הצליח להפוך את השאלה לסטטיסטיקה' }], attempts: attempt };
    try {
      const program = parseFinql(text);
      const checked = checkProgram(program, catalog);
      if (checked.ok) return { ok: true, program, source: text, explanation, issues: [], attempts: attempt };
      issues = checked.issues;
    } catch (e) {
      if (!(e instanceof FinqlError)) throw e;
      issues = [{ path: `שורה ${e.line}`, message: e.message, hint: e.hint }];
    }
    prompt = `${request}\n\nהניסיון הקודם:\n${text}\nהוא נכשל בבדיקה. תקן את השגיאות האלה:\n${issues.map((i) => `- ${i.path}: ${i.message}${i.hint ? ` (${i.hint})` : ''}`).join('\n')}`;
  }
  return { ok: false, program: null, source: null, explanation: null, issues, attempts: 3 };
}

// ── receipts ──────────────────────────────────────────────────────────────────────────

export interface ReceiptData { merchant?: string; date?: string; total: number; cardPaid?: number; currency?: string; items?: { name: string; amount: number; categoryId?: string }[] }

/** A reply is used only in the expected shape: it may come from reading a page someone else wrote. */
export function normalizeReceipt(raw: unknown, validCategory: (id: string) => boolean): ReceiptData {
  const x = (raw ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined);
  const amount = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : undefined);
  const day = text(x.date);
  const paid = amount(x.cardPaid);
  const total = Math.abs(amount(x.total) ?? 0);
  return {
    total, merchant: text(x.merchant), currency: text(x.currency)?.slice(0, 3).toUpperCase(),
    date: day && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) ? day : undefined,
    cardPaid: paid && Math.abs(paid) <= total ? Math.abs(paid) : undefined,
    items: (Array.isArray(x.items) ? x.items : []).slice(0, 200).flatMap((it) => {
      const i = (it ?? {}) as Record<string, unknown>;
      const name = text(i.name), value = amount(i.amount);
      return name && value !== undefined ? [{ name, amount: value, categoryId: typeof i.categoryId === 'string' && validCategory(i.categoryId) ? i.categoryId : undefined }] : [];
    }),
  };
}

/** A file (image or PDF) is sent as it is. Of a web page only the text is sent, with long numbers hidden. */
export async function aiReadReceipt(ctx: AppContext, input: { mime: string; data: Buffer } | { text: string }): Promise<ReceiptData> {
  const { gen } = await prepare(ctx, 'receipts');
  const cat = await loadCatalogs(ctx.db, ctx.userId);
  const cats = [...cat.categories.values()].filter((c) => c.parentId && !c.archived).map((c) => ({ id: c.id, name: c.name }));
  const page = 'text' in input ? { receiptText: maskDigits(input.text) } : {};
  const res = await askOnce(gen, 'receipts', { system: RECEIPT_SYSTEM, prompt: JSON.stringify({ categories: cats, ...page }), schema: receiptSchema as unknown as Record<string, unknown>, image: 'text' in input ? null : input });
  await record(ctx.db, 'receipts', res.usage);
  return normalizeReceipt(res.json, (id) => cats.some((c) => c.id === id));
}

// ── monthly coach ─────────────────────────────────────────────────────────────────────

export async function monthlyTotals(ctx: AppContext, months: string[]): Promise<{ rows: MonthlyCategoryTotals[]; income: Record<string, number> }> {
  const cat = await loadCatalogs(ctx.db, ctx.userId);
  const ledger = (await ctx.db.query<{ category_id: string | null; month_key: string; bucket: string; s: string }>(
    `SELECT category_id, month_key, bucket, sum(amount_ils)::text AS s FROM ledger_entries WHERE user_id=$1 AND month_key = ANY($2::text[]) GROUP BY 1,2,3`, [ctx.userId, months])).rows;
  const byCat = new Map<string, MonthlyCategoryTotals>();
  const income: Record<string, number> = {};
  for (const l of ledger) {
    if (l.bucket === 'income') { income[l.month_key] = (income[l.month_key] ?? 0) + toAgorot(l.s); continue; }
    if (l.bucket !== 'expense' || !l.category_id) continue;
    const c = cat.categories.get(l.category_id);
    const row = byCat.get(l.category_id) ?? { categoryId: l.category_id, name: c?.name ?? '?', essentiality: (c?.essentiality ?? 'flexible') as MonthlyCategoryTotals['essentiality'], isFixed: !!c?.defaultFixed, isSavings: !!c?.isSavings, months: {} };
    row.months[l.month_key] = (row.months[l.month_key] ?? 0) - toAgorot(l.s);
    byCat.set(l.category_id, row);
  }
  return { rows: [...byCat.values()], income };
}

export async function aiCoach(ctx: AppContext): Promise<unknown> {
  const { s, gen } = await prepare(ctx, 'coach');
  const cur = financialMonthKey(todayIn(s.general.timezone, ctx.now()), s.general.monthStartDay);
  const lastSix = Array.from({ length: 6 }, (_, i) => shiftMonthKey(cur, i - 6));
  const { rows, income } = await monthlyTotals(ctx, lastSix);
  // Months from before the history starts are not months with zero spending.
  const months = lastSix.filter((m) => income[m] || rows.some((r) => r.months[m]));
  if (!months.length) throw new UserError('no_history', 'אין עדיין חודש מלא של נתונים לניתוח');
  const input = coachInShekels(coachInput(rows, months, income));
  const res = await askOnce(gen, 'coach', { system: COACH_SYSTEM, prompt: JSON.stringify(input), schema: coachSchema as unknown as Record<string, unknown>, maxOutputTokens: 16000 });
  await record(ctx.db, 'coach', res.usage);
  const advice = { ...(res.json as { summary?: string }), recommendations: groundRecommendations(res.json, input) };
  await ctx.db.query('INSERT INTO ai_cache(key, purpose, value) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, created_at=now()', [`${COACH_CACHE}${cur}`, 'coach', JSON.stringify({ input, advice })]);
  await enqueue(ctx.db, ctx.userId, s, { type: 'coach', dedupeKey: `coach:${cur}`, title: 'סיכום חודשי והמלצות', body: advice.summary ?? '' }, ctx.now());
  return advice;
}

export interface EssentialitySuggestion { categoryId: string; name: string; parent: string | null; current: string; essentiality: string; why: string | null }

export async function aiSuggestEssentiality(ctx: AppContext): Promise<EssentialitySuggestion[]> {
  const { gen } = await prepare(ctx, 'coach');
  const cat = await loadCatalogs(ctx.db, ctx.userId);
  const real = [...cat.categories.values()].filter((c) => c.behavior === 'expense' && !c.archived && c.parentId);
  // Short codes instead of ids: shorter replies, and nothing for the model to mistype.
  const cats = real.map((c, i) => ({ id: `c${i + 1}`, name: c.name, parent: cat.categories.get(c.parentId!)?.name ?? null, current: c.essentiality }));
  const res = await askOnce(gen, 'coach', { system: ESSENTIALITY_SYSTEM, prompt: JSON.stringify(cats), schema: essentialitySchema as unknown as Record<string, unknown>, maxOutputTokens: 32000 });
  await record(ctx.db, 'coach', res.usage);
  return ((res.json as { items?: { categoryId: string; essentiality: string; why?: string }[] }).items ?? []).flatMap((x) => {
    const c = real[Number(/^c(\d+)$/.exec(String(x.categoryId))?.[1] ?? 0) - 1];
    if (!c || !['essential', 'important', 'flexible'].includes(x.essentiality)) return [];
    return [{ categoryId: c.id, name: c.name, parent: cat.categories.get(c.parentId!)?.name ?? null, current: c.essentiality, essentiality: x.essentiality, why: x.why ?? null }];
  });
}

/** Settings screen: which model each task would use right now (auto) and the manual choice. */
export async function aiRouterStatus(ctx: AppContext) {
  const s = await loadSettings(ctx.db, ctx.userId);
  const p = await provider(ctx);
  return routerStatus(ctx, p, s.ai.models as Record<string, string>);
}
