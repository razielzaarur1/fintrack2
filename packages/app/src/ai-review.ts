/**
 * Gemini's look at incoming transactions. It runs in the API, the only process that can reach Gemini (the scrape
 * process reaches nothing but the banks).
 *
 * It is asked when an incoming transaction could not be classified with certainty, and once a day. Either way it
 * gets every incoming transaction it has not seen yet, each on its own line, certain and uncertain together.
 * Its opinion is one more piece of evidence for the engine. What you classified or approved is never changed.
 */
import { addDays, todayIn } from '@fintrack/core';
import { applyAndReport, askList, getSecret, aiScanStatus, prepare, TECH_KINDS, type Snapshot } from './ai-service.ts';
import { loadCatalogs } from './catalog.ts';
import type { AppContext } from './context.ts';
import { rebuildLedger } from './ledger-service.ts';
import { loadTxnsForAnalysis } from './process.ts';
import { loadSettings } from './settings.ts';

export const AI_DAILY_AT = '21:00';
/** On the first run the check also takes the transactions dated up to this many days back. */
const LOOKBACK_DAYS = 30;
/** Minutes to wait after the 1st, 2nd, … failed run. */
const RETRY_MINUTES = [5, 15, 60, 180, 360];
/** A transaction Gemini leaves out of its answer this many times is not sent again. */
const MAX_UNANSWERED = 3;
const STATE_KEY = 'ai-review:state';
/** Transactions per request. With 150 the models did not finish within the 4 minute limit of one request. */
const BATCH = 40;

interface ReviewState { startedAt: string; fromDate: string; dailyDone?: string; retryAt?: string; failures: number; unanswered: Record<string, number> }
interface Waiting { id: string; uncertain: boolean; approved: boolean }

async function loadState(ctx: AppContext, today: string): Promise<ReviewState> {
  const found = (await ctx.db.query<{ value: ReviewState }>('SELECT value FROM ai_cache WHERE key=$1', [STATE_KEY])).rows[0]?.value;
  if (found) return found;
  const state: ReviewState = { startedAt: ctx.now().toISOString(), fromDate: addDays(today, -LOOKBACK_DAYS), failures: 0, unanswered: {} };
  await saveState(ctx, state);
  return state;
}
async function saveState(ctx: AppContext, state: ReviewState): Promise<void> {
  await ctx.db.query(`INSERT INTO ai_cache(key, purpose, value) VALUES ($1,'review',$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, created_at=now()`, [STATE_KEY, JSON.stringify(state)]);
}

async function setup(ctx: AppContext) {
  const s = await loadSettings(ctx.db, ctx.userId);
  if (!s.ai.enabled || !s.classify.aiForLeftovers) return null;
  if (!ctx.ai && !(await getSecret(ctx, 'gemini_api_key'))) return null;
  const now = ctx.now();
  const today = todayIn(s.general.timezone, now);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: s.general.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  const state = await loadState(ctx, today);
  return { state, today, dailyDue: time >= AI_DAILY_AT && state.dailyDone !== today };
}

/** Incoming transactions Gemini has not given an opinion on, the uncertain ones first. */
async function waitingForAi(ctx: AppContext, state: ReviewState): Promise<Waiting[]> {
  const rows = (await ctx.db.query<Waiting>(
    `SELECT t.id, (t.is_reviewed OR t.category_source = 'manual') AS approved,
            (NOT (t.is_reviewed OR t.category_source = 'manual') AND EXISTS (SELECT 1 FROM review_items r WHERE r.dedupe_key = 'classify:' || t.id::text AND r.status = 'open'
              AND r.kind IN ('uncategorized','low_confidence','income_unclassified'))) AS uncertain
     FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE a.user_id = $1 AND t.status <> 'voided' AND NOT (t.tx_kind = ANY($2::text[])) AND (t.created_at >= $3 OR t.txn_date >= $4)
       AND NOT EXISTS (SELECT 1 FROM ai_opinions o WHERE o.txn_id = t.id)
     ORDER BY t.txn_date DESC, t.id`, [ctx.userId, TECH_KINDS, state.startedAt, state.fromDate])).rows;
  return rows.filter((r) => (state.unanswered[r.id] ?? 0) < MAX_UNANSWERED).sort((a, b) => Number(b.uncertain) - Number(a.uncertain));
}

const running = new WeakSet<object>();
/** Being asked right now: their opinion may be stored while the classification is not yet updated. */
const inFlight = new WeakMap<object, Set<string>>();

/** Is an answer about this transaction expected before `until`? Used to let a "new transaction" message wait for it. */
export async function aiAnswerPending(ctx: AppContext, txnId: string, until: Date): Promise<boolean> {
  if (inFlight.get(ctx.db)?.has(txnId)) return true;
  const c = await setup(ctx);
  if (!c || (c.state.retryAt && Date.parse(c.state.retryAt) > until.getTime())) return false;
  const waiting = await waitingForAi(ctx, c.state);
  return waiting.some((w) => w.id === txnId) && (c.dailyDue || waiting.some((w) => w.uncertain));
}

/** A scrape or a full scan in progress writes the same rows: wait for it. */
export async function rowsBeingWritten(ctx: AppContext): Promise<boolean> {
  const scrape = (await ctx.db.query('SELECT 1 FROM scrape_runs WHERE finished_at IS NULL AND started_at > now() - interval \'30 minutes\' LIMIT 1')).rowCount;
  const scan = await aiScanStatus(ctx);
  return !!scrape || (scan?.state === 'running' && Date.now() - Date.parse(scan.startedAt) < 2 * 3600_000);
}

/** One step of the check; the API calls it every half minute. Does nothing unless there is a reason to ask. */
export async function runAiReview(ctx: AppContext): Promise<{ asked: number; answered: number } | null> {
  if (running.has(ctx.db)) return null;
  running.add(ctx.db);
  try {
    const c = await setup(ctx);
    if (!c) return null;
    const { state, today, dailyDue } = c;
    const waiting = await waitingForAi(ctx, state);
    if (!dailyDue && !waiting.some((w) => w.uncertain)) return null;
    if (state.retryAt && Date.parse(state.retryAt) > ctx.now().getTime()) return null;
    if (!waiting.length) {
      await saveState(ctx, { ...state, dailyDone: today });
      return null;
    }
    if (await rowsBeingWritten(ctx)) return null;

    const flight = new Set(waiting.map((w) => w.id));
    inFlight.set(ctx.db, flight);
    const approved = new Set(waiting.filter((w) => w.approved).map((w) => w.id));
    const scanId = crypto.randomUUID();
    let asked = 0, answered = 0, left = 0;
    try {
      const cat = await loadCatalogs(ctx.db, ctx.userId);
      for (let i = 0; i < waiting.length; i += BATCH) {
        const ids = waiting.slice(i, i + BATCH).map((w) => w.id);
        const { gen } = await prepare(ctx, 'classify'); // checks the cost caps before every list
        const batch = await loadTxnsForAnalysis(ctx, ctx.db, ids);
        const before = new Map((await ctx.db.query<Snapshot>(
          'SELECT id, category_id, category_source, category_confidence::text AS confidence FROM transactions WHERE id = ANY($1::uuid[])', [ids])).rows.map((r) => [r.id, r]));
        const answers = await askList(ctx, gen, cat, batch, { waitsMs: [15_000, 60_000] }, () => {});
        asked += batch.length;
        // For what you approved the opinion is for the report only: the engine must never weigh it.
        for (const [id, a] of answers) {
          await ctx.db.query(`INSERT INTO ai_opinions(txn_id, candidates, reason, model, advisory) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (txn_id) DO UPDATE SET candidates=EXCLUDED.candidates, reason=EXCLUDED.reason, model=EXCLUDED.model, advisory=EXCLUDED.advisory, scan_id=NULL, created_at=now()`,
            [id, JSON.stringify(a.op.candidates), a.op.reason, a.model, approved.has(id)]);
        }
        for (const t of batch) if (!answers.has(t.id)) { state.unanswered[t.id] = (state.unanswered[t.id] ?? 0) + 1; left++; }
        const got = batch.filter((t) => answers.has(t.id));
        if (got.length) await applyAndReport(ctx, cat, scanId, got, before, approved);
        answered += got.length;
        for (const id of ids) flight.delete(id);
      }
      state.failures = 0;
      state.retryAt = left ? new Date(ctx.now().getTime() + RETRY_MINUTES[0]! * 60_000).toISOString() : undefined;
      if (dailyDue) state.dailyDone = today;
      ctx.log.info({ asked, answered, daily: dailyDue }, 'ai review done');
    } catch (e) {
      const minutes = RETRY_MINUTES[Math.min(state.failures, RETRY_MINUTES.length - 1)]!;
      state.failures++;
      state.retryAt = new Date(ctx.now().getTime() + minutes * 60_000).toISOString();
      ctx.log.warn({ err: (e as Error).message.slice(0, 300), asked, answered, retryInMinutes: minutes }, 'ai review failed');
    }
    if (answered) await rebuildLedger(ctx);
    await saveState(ctx, state);
    return { asked, answered };
  } finally {
    inFlight.delete(ctx.db);
    running.delete(ctx.db);
  }
}
