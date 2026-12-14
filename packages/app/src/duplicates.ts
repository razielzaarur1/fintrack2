/**
 * A pending transaction that the bank lists again under another name (a request that becomes the purchase, for
 * example) is counted twice: the usual pending matching goes by the name. Pairs that could be one transaction are put
 * to Gemini, and the older row of a confirmed pair stops counting. It runs in the API, the only process that reaches
 * Gemini. Nothing is deleted, the audit log can undo it, and a pair is asked about once.
 */
import { assertSafePayload, DUPLICATE_SYSTEM, duplicateSchema, sanitizeValue } from '@fintrack/ai';
import { cmpForm, diffDays, toAgorot } from '@fintrack/core';
import type { Settings } from '@fintrack/contracts';
import { rowsBeingWritten } from './ai-review.ts';
import { getSecret, prepare } from './ai-service.ts';
import type { AppContext } from './context.ts';
import { rebuildLedger } from './ledger-service.ts';
import { loadSettings } from './settings.ts';
import { twinNotice, voidPendingTwin } from './twins.ts';

/** From this probability the older row is hidden; below it, from `ASK_FROM`, you are only told. */
const SAME_FROM = 0.85;
const ASK_FROM = 0.5;
const BATCH = 40;
const RETRY_MINUTES = [5, 15, 60, 180, 360];
const STATE_KEY = 'duplicates:state';
const KIND_HE: Record<string, string> = { credit_card: 'כרטיס אשראי', checking: 'עו"ש', prepaid: 'כרטיס נטען', wallet: 'ארנק', savings: 'חיסכון', manual: 'ידני' };

interface Row {
  id: string; account_id: string; account_kind: string; status: 'pending' | 'posted'; was_pending: boolean;
  txn_date: string; created_at: string; amount: string; currency: string; original_amount: string | null; original_currency: string | null;
  merchant_enc: string | null; description_enc: string | null; installment_number: number | null;
}
export interface DuplicatePair { key: string; older: Row; newer: Row }
interface State { retryAt?: string; failures: number }

/** Pairs that could be one transaction and were not judged yet. */
export async function duplicateCandidates(ctx: AppContext, s: Settings): Promise<DuplicatePair[]> {
  const rows = (await ctx.db.query<Row>(
    `SELECT t.id, t.account_id, a.kind AS account_kind, t.status, t.pending_since IS NOT NULL AS was_pending, t.txn_date::text, t.created_at::text, t.amount::text, t.currency,
            t.original_amount::text, t.original_currency, t.merchant_enc, t.description_enc, t.installment_number
     FROM transactions t JOIN accounts a ON a.id=t.account_id
     WHERE a.user_id=$1 AND t.source='scrape' AND t.status <> 'voided'
       AND t.account_id IN (SELECT account_id FROM transactions WHERE status='pending')
       AND t.txn_date >= (SELECT min(txn_date) FROM transactions WHERE status='pending') - $2::int
     ORDER BY t.txn_date, t.created_at, t.id`, [ctx.userId, s.ingest.pendingMatchDays])).rows;
  const name = new Map(rows.map((r) => [r.id, cmpForm(ctx.cipher.decrypt(r.merchant_enc) ?? '')]));
  const judged = new Set((await ctx.db.query<{ key: string }>(`SELECT key FROM ai_cache WHERE purpose='duplicate'`)).rows.map((r) => r.key));
  // A row that already took the place of another one does not take a second.
  const replaced = new Set((await ctx.db.query<{ kept: string }>(
    `SELECT l.after->>'sameAs' AS kept FROM audit_log l JOIN transactions t ON t.id::text = l.entity_id
     WHERE l.user_id=$1 AND l.action='auto_void' AND t.void_reason='renamed_duplicate'`, [ctx.userId])).rows.map((r) => r.kept));

  const close = (older: Row, newer: Row): boolean => {
    if (older.account_id !== newer.account_id || Math.sign(toAgorot(older.amount)) !== Math.sign(toAgorot(newer.amount))) return false;
    if (Math.abs(diffDays(older.txn_date, newer.txn_date)) > s.ingest.pendingMatchDays) return false;
    // A pending foreign charge is listed in its own currency, the posted one in shekels with the original beside it.
    const amount = older.currency === newer.currency ? newer.amount : newer.original_currency === older.currency ? newer.original_amount : null;
    if (amount === null) return false;
    const foreign = !!older.original_currency && older.original_currency !== 'ILS';
    const pct = foreign ? Math.max(s.ingest.pendingMatchAmountPct, 8) : s.ingest.pendingMatchAmountPct;
    const size = Math.abs(toAgorot(amount));
    if (Math.abs(Math.abs(toAgorot(older.amount)) - size) > size * pct / 100 + 100) return false;
    if (older.installment_number && newer.installment_number && older.installment_number !== newer.installment_number) return false;
    // The same name twice is the matching's and the checks' business: it can well be two purchases.
    return name.get(older.id) !== name.get(newer.id);
  };

  const out: DuplicatePair[] = [];
  for (const [i, older] of rows.entries()) {
    if (older.status !== 'pending') continue;
    for (const [j, newer] of rows.entries()) {
      // Two pending rows are taken once, in date order. A final charge counts only if it arrived later and was never pending.
      const eligible = newer.status === 'pending' ? j > i : !newer.was_pending && Date.parse(newer.created_at) > Date.parse(older.created_at);
      if (!eligible || replaced.has(newer.id) || !close(older, newer)) continue;
      const key = `duplicate:${older.id}:${newer.id}`;
      if (!judged.has(key)) out.push({ key, older, newer });
    }
  }
  return out;
}

const running = new WeakSet<object>();

/** The API calls this every half minute; Gemini is asked only when there is a pair it has not judged. */
export async function reviewDuplicates(ctx: AppContext): Promise<{ asked: number; merged: number; unsure: number } | null> {
  if (running.has(ctx.db)) return null;
  running.add(ctx.db);
  try {
    const s = await loadSettings(ctx.db, ctx.userId);
    if (!s.ai.enabled || (!ctx.ai && !(await getSecret(ctx, 'gemini_api_key')))) return null;
    const pairs = (await duplicateCandidates(ctx, s)).slice(0, BATCH);
    if (!pairs.length) return null;
    const state = (await ctx.db.query<{ value: State }>('SELECT value FROM ai_cache WHERE key=$1', [STATE_KEY])).rows[0]?.value ?? { failures: 0 };
    if (state.retryAt && Date.parse(state.retryAt) > ctx.now().getTime()) return null;
    if (await rowsBeingWritten(ctx)) return null;
    const save = (key: string, purpose: string, value: unknown) => ctx.db.query(
      'INSERT INTO ai_cache(key, purpose, value) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, created_at=now()', [key, purpose, JSON.stringify(value)]);

    const side = (r: Row) => {
      const merchant = ctx.cipher.decrypt(r.merchant_enc) ?? '';
      const details = ctx.cipher.decrypt(r.description_enc) ?? '';
      return {
        date: r.txn_date, name: merchant, details: details !== merchant ? details : undefined, amount: Math.abs(toAgorot(r.amount)) / 100, currency: r.currency.trim(),
        status: r.status === 'pending' ? 'זמנית' : 'סופית',
      };
    };
    let answers: { id: string; p: number; keep: string; reason: string }[];
    try {
      const { gen } = await prepare(ctx, 'classify');
      const items = pairs.map((x, i) => ({
        id: `p${i + 1}`, account: KIND_HE[x.older.account_kind], direction: toAgorot(x.older.amount) < 0 ? 'חיוב' : 'זיכוי',
        a: side(x.older), b: side(x.newer), firstSeenTogether: x.older.created_at === x.newer.created_at,
      }));
      const payload = { pairs: sanitizeValue(items) };
      assertSafePayload(payload, []);
      const res = await gen('classify_bulk', { system: DUPLICATE_SYSTEM, prompt: JSON.stringify(payload), schema: duplicateSchema as unknown as Record<string, unknown>, maxOutputTokens: 8000 }, { waitsMs: [15_000, 60_000] });
      await ctx.db.query('INSERT INTO ai_usage(purpose, model, input_tokens, output_tokens, cost_usd) VALUES ($1,$2,$3,$4,$5)',
        ['classify', res.usage.model, res.usage.inputTokens, res.usage.outputTokens, res.usage.costUsd]);
      answers = (res.json as { results?: typeof answers } | null)?.results ?? [];
    } catch (e) {
      const minutes = RETRY_MINUTES[Math.min(state.failures, RETRY_MINUTES.length - 1)]!;
      await save(STATE_KEY, 'duplicate-state', { failures: state.failures + 1, retryAt: new Date(ctx.now().getTime() + minutes * 60_000).toISOString() });
      ctx.log.warn({ err: (e as Error).message.slice(0, 300), pairs: pairs.length, retryInMinutes: minutes }, 'duplicate check failed');
      return null;
    }

    const judged = pairs.map((x, i) => ({ ...x, answer: answers.find((a) => a.id === `p${i + 1}` && Number.isFinite(a.p)) }))
      .filter((x) => x.answer).sort((a, b) => b.answer!.p - a.answer!.p);
    const used = new Set<string>(); // each row is part of one pair at most
    let merged = 0, unsure = 0;
    for (const { key, older, newer, answer } of judged) {
      const { p, keep, reason } = answer!;
      await save(key, 'duplicate', { p, reason });
      if (p < ASK_FROM || used.has(older.id) || used.has(newer.id)) continue;
      used.add(older.id).add(newer.id);
      // The older row goes. Only when nothing but the answer says which one is older does the answer decide.
      const tied = newer.status === 'pending' && older.txn_date === newer.txn_date && older.created_at === newer.created_at;
      const [hidden, kept] = tied && keep === 'a' ? [newer, older] : [older, newer];
      await ctx.db.tx(async (q) => {
        // It may have changed while Gemini was thinking.
        const now = new Map((await q.query<{ id: string; status: string }>('SELECT id, status FROM transactions WHERE id = ANY($1::uuid[])', [[hidden.id, kept.id]])).rows.map((r) => [r.id, r.status]));
        if (now.get(hidden.id) !== 'pending' || now.get(kept.id) === 'voided') return;
        if (p >= SAME_FROM) {
          await voidPendingTwin(ctx, q, hidden.id, kept.id, { reason: 'renamed_duplicate', actor: 'system', keptPosted: now.get(kept.id) === 'posted', match: { p, reason } });
          await twinNotice(ctx, q, s, 'merged', kept.id, hidden.id, reason);
          merged++;
        } else {
          await twinNotice(ctx, q, s, 'unsure', kept.id, hidden.id, reason);
          unsure++;
        }
      });
    }
    if (merged) await rebuildLedger(ctx);
    // A pair left out of the answer is asked again, after a pause.
    const missing = pairs.length - judged.length;
    await save(STATE_KEY, 'duplicate-state', missing ? { failures: state.failures + 1, retryAt: new Date(ctx.now().getTime() + RETRY_MINUTES[Math.min(state.failures, RETRY_MINUTES.length - 1)]! * 60_000).toISOString() } : { failures: 0 });
    ctx.log.info({ asked: pairs.length, merged, unsure }, 'duplicate check done');
    return { asked: pairs.length, merged, unsure };
  } finally {
    running.delete(ctx.db);
  }
}
