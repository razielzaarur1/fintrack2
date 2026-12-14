/**
 * Gemini model router: picks the model per task and per remaining quota, and falls back to the next suitable
 * model when one runs out (429 / RESOURCE_EXHAUSTED) or disappears (404).
 *
 *   light single tasks (one transaction)  → flash-lite first (cheap, big daily quota)
 *   bulk classification                   → flash first (better), but never past ~85% of its daily requests
 *   audit (long reasoning, web search)    → pro first, then flash
 *   FinQL / coach / receipts              → flash first
 *
 * A manual choice in settings (ai.models.<purpose>) is tried first; the automatic order follows as fallback.
 * State lives in ai_cache (model list for 24h, "blocked until" per model) and ai_usage (requests today).
 */
import type { AiProvider, GenerateRequest, GenerateResult } from '@fintrack/ai';
import type { AppContext } from './context.ts';
import { UserError } from './ops.ts';

export type Tier = 'lite' | 'flash' | 'pro';
export type AiTask = 'classify_one' | 'classify_bulk' | 'audit' | 'finql' | 'receipts' | 'coach';
export const TASK_PURPOSE: Record<AiTask, 'classify' | 'audit' | 'finql' | 'receipts' | 'coach'> = { classify_one: 'classify', classify_bulk: 'classify', audit: 'audit', finql: 'finql', receipts: 'receipts', coach: 'coach' };
export const TASK_HE: Record<AiTask, string> = { classify_one: 'סיווג תנועה בודדת', classify_bulk: 'סיווג הרבה תנועות', audit: 'ביקורת', finql: 'כתיבת סטטיסטיקה', receipts: 'קריאת קבלות', coach: 'מאמן' };
const PROFILE: Record<AiTask, Tier[]> = {
  classify_one: ['lite', 'flash', 'pro'],
  classify_bulk: ['flash', 'lite', 'pro'],
  audit: ['pro', 'flash', 'lite'],
  finql: ['flash', 'pro', 'lite'],
  receipts: ['flash', 'pro', 'lite'],
  coach: ['flash', 'pro', 'lite'],
};
/** Conservative daily request budgets (free-tier scale); the router keeps 15% headroom. */
export const DAILY_REQUESTS: Record<Tier, number> = { lite: 1000, flash: 250, pro: 50 };

export function tierOf(model: string): Tier | null {
  const m = model.toLowerCase();
  if (!m.startsWith('gemini') || /image|tts|live|embed|aqa|audio|native|robotics|computer|thinking-exp|learnlm|nano/.test(m)) return null;
  if (m.includes('flash-lite')) return 'lite';
  if (m.includes('flash')) return 'flash';
  if (m.includes('pro')) return 'pro';
  return null;
}
const versionOf = (m: string) => Number(/gemini-(\d+(?:\.\d+)?)/.exec(m)?.[1] ?? 0);
const isPreview = (m: string) => /preview|exp/.test(m);

/** Automatic order for a task: by tier preference, then stable before preview, then newest version. */
export function rankModels(models: string[], task: AiTask): string[] {
  const order = PROFILE[task];
  return models
    .filter((m) => tierOf(m))
    .sort((a, b) => order.indexOf(tierOf(a)!) - order.indexOf(tierOf(b)!) || Number(isPreview(a)) - Number(isPreview(b)) || versionOf(b) - versionOf(a) || a.length - b.length);
}

async function cacheGet<T>(ctx: AppContext, key: string): Promise<T | null> {
  const r = (await ctx.db.query<{ value: T }>('SELECT value FROM ai_cache WHERE key=$1 AND (expires_at IS NULL OR expires_at > now())', [key])).rows[0];
  return r?.value ?? null;
}
async function cacheSet(ctx: AppContext, key: string, value: unknown, seconds: number): Promise<void> {
  await ctx.db.query(`INSERT INTO ai_cache(key, purpose, value, expires_at) VALUES ($1,'router',$2, now() + make_interval(secs => $3))
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, expires_at=EXCLUDED.expires_at, created_at=now()`, [key, JSON.stringify(value), seconds]);
}

export async function availableModels(ctx: AppContext, p: AiProvider): Promise<string[]> {
  const cached = await cacheGet<string[]>(ctx, 'router:models');
  if (cached) return cached;
  try {
    const list = await p.listModels();
    await cacheSet(ctx, 'router:models', list, 24 * 3600);
    return list;
  } catch { return []; }
}

export interface ModelState { model: string; tier: Tier | null; usedToday: number; limit: number | null; blockedUntil: string | null; reason: string | null }

export async function modelStates(ctx: AppContext, models: string[]): Promise<ModelState[]> {
  const used = new Map((await ctx.db.query<{ model: string; n: string }>(`SELECT model, count(*)::text AS n FROM ai_usage WHERE ts > now() - interval '24 hours' GROUP BY model`)).rows.map((r) => [r.model, Number(r.n)]));
  const blocks = new Map((await ctx.db.query<{ key: string; value: { reason: string }; expires_at: string }>(`SELECT key, value, expires_at::text FROM ai_cache WHERE key LIKE 'router:block:%' AND expires_at > now()`)).rows.map((r) => [r.key.slice('router:block:'.length), r]));
  return models.map((m) => { const t = tierOf(m); const b = blocks.get(m); return { model: m, tier: t, usedToday: used.get(m) ?? 0, limit: t ? DAILY_REQUESTS[t] : null, blockedUntil: b?.expires_at ?? null, reason: b?.value.reason ?? null }; });
}

/** Ordered candidates: manual choice first (if any), then the automatic order; blocked / nearly-used models drop out. */
export async function candidates(ctx: AppContext, p: AiProvider, task: AiTask, manual: string): Promise<{ list: string[]; states: ModelState[] }> {
  const all = await availableModels(ctx, p);
  const auto = rankModels(all, task);
  const ordered = [...new Set([...(manual ? [manual] : []), ...auto])];
  const states = await modelStates(ctx, ordered);
  const ok = states.filter((s) => !s.blockedUntil && (s.limit === null || s.usedToday < s.limit * 0.85)).map((s) => s.model);
  // Everything is "nearly used"? Still allow the unblocked ones rather than failing.
  const list = ok.length ? ok : states.filter((s) => !s.blockedUntil).map((s) => s.model);
  return { list, states };
}

const BUSY_REASON = 'עמוס זמנית';

export function classifyError(e: unknown): { kind: 'quota' | 'missing' | 'busy' | 'other'; seconds: number; reason: string } {
  const msg = String((e as Error)?.message ?? e);
  if (/\b429\b|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
    const delay = Number(/retry(?:Delay)?["']?\s*[:=]?\s*["']?(\d+(?:\.\d+)?)s/i.exec(msg)?.[1] ?? /retry in (\d+(?:\.\d+)?)s/i.exec(msg)?.[1] ?? NaN);
    const daily = /per ?day|PerDay|daily/i.test(msg);
    // Daily quota resets at midnight Pacific; otherwise wait the suggested delay (min 1 minute).
    const now = new Date();
    const pt = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    const untilMidnightPt = (24 * 3600) - (pt.getHours() * 3600 + pt.getMinutes() * 60 + pt.getSeconds()) + 60;
    const seconds = daily ? untilMidnightPt : Number.isFinite(delay) ? Math.max(60, Math.ceil(delay)) : 300;
    return { kind: 'quota', seconds, reason: daily ? 'נגמרה המכסה היומית' : 'עומס / מכסה לדקה' };
  }
  if (/\b50[0234]\b|UNAVAILABLE|overloaded|high demand|\bINTERNAL\b|DEADLINE_EXCEEDED|fetch failed|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|timed? ?out|aborted/i.test(msg)) return { kind: 'busy', seconds: 60, reason: BUSY_REASON };
  if (/\b404\b|NOT_FOUND|not found|is not supported|is not enabled for api version|Developer instruction is not enabled/i.test(msg)) return { kind: 'missing', seconds: 24 * 3600, reason: 'המודל לא זמין' };
  return { kind: 'other', seconds: 0, reason: msg.slice(0, 200) };
}

export interface RouteOptions {
  /** Pauses before each extra round when every model failed temporarily. Interactive calls: one short retry. */
  waitsMs?: number[];
  onWait?: (ms: number) => Promise<void>;
}

/** Run a request through the router. Returns the result; `res.usage.model` says which model answered. */
export async function routedGenerate(ctx: AppContext, p: AiProvider, task: AiTask, manual: string, req: Omit<GenerateRequest, 'model'>, opts: RouteOptions = {}): Promise<GenerateResult> {
  const waits = [0, ...(opts.waitsMs ?? [4_000])];
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let tried = 0;
  let anyBusy = false;
  for (const wait of waits) {
    if (wait) { await opts.onWait?.(wait); await sleep(wait); }
    const { list, states } = await candidates(ctx, p, task, manual);
    // A model that was only overloaded a moment ago is worth another try when nothing else is left.
    const busy = states.filter((s) => s.reason === BUSY_REASON).map((s) => s.model);
    const round = [...new Set([...list, ...busy])].slice(0, 6);
    for (const model of round) {
      try {
        return await p.generate({ ...req, model });
      } catch (e) {
        const c = classifyError(e);
        if (c.kind === 'other') { ctx.log.warn({ model, error: String((e as Error).message).slice(0, 200) }, 'ai request refused'); throw e; }
        tried++;
        if (c.kind === 'busy') anyBusy = true;
        await cacheSet(ctx, `router:block:${model}`, { reason: c.reason, task }, c.seconds);
        ctx.log.warn({ model, reason: c.reason, seconds: c.seconds, error: String((e as Error).message).slice(0, 200) }, 'ai model skipped – trying the next one');
      }
    }
  }
  if (!tried) throw new UserError('ai_no_model', 'אין מודל Gemini זמין כרגע (כולם במכסה או לא נמצאו). נסה שוב מאוחר יותר.');
  throw new UserError('ai_busy', anyBusy ? `מודלי Gemini עמוסים כרגע (${tried} ניסיונות, כולל מעבר בין מודלים). זה זמני – נסה שוב בעוד כמה דקות.` : `המכסה במודלים המתאימים נגמרה כרגע (${tried} ניסיונות). נסה שוב מאוחר יותר.`);
}

/** What the router would pick right now for every task (for the settings screen). */
export async function routerStatus(ctx: AppContext, p: AiProvider, manual: Record<string, string>): Promise<{ task: AiTask; label: string; purpose: string; manual: string; auto: string | null; next: string[] }[]> {
  const out = [];
  for (const task of Object.keys(PROFILE) as AiTask[]) {
    const purpose = TASK_PURPOSE[task];
    const { list } = await candidates(ctx, p, task, manual[purpose] ?? '');
    const autoOnly = (await candidates(ctx, p, task, '')).list;
    out.push({ task, label: TASK_HE[task], purpose, manual: manual[purpose] ?? '', auto: autoOnly[0] ?? null, next: list.slice(0, 4) });
  }
  return out;
}
