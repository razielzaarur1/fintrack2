/**
 * Exchange rates (plan §9.2): Bank of Israel representative rate first, ECB (Frankfurter) as
 * fallback. No hard-coded rates anywhere. Then every foreign transaction gets its reference
 * rate and spread % (shown as information – the charged ILS stays in the purchase category).
 */
import { addDays, dateInMonth, todayIn } from '@fintrack/core';
import type { AppContext } from './context.ts';

type Fetch = typeof fetch;

async function boiCurrent(fetchImpl: Fetch): Promise<{ date: string; currency: string; rate: number }[]> {
  const res = await fetchImpl('https://boi.org.il/PublicApi/GetExchangeRates?asJson=true', { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`BOI ${res.status}`);
  const j = (await res.json()) as { exchangeRates?: { key: string; currentExchangeRate: number; unit: number; lastUpdate: string }[] };
  return (j.exchangeRates ?? []).map((r) => ({ date: r.lastUpdate.slice(0, 10), currency: r.key.toUpperCase(), rate: r.currentExchangeRate / (r.unit || 1) }));
}

async function ecbRange(fetchImpl: Fetch, currency: string, from: string, to: string): Promise<{ date: string; currency: string; rate: number }[]> {
  const res = await fetchImpl(`https://api.frankfurter.app/${from}..${to}?from=${currency}&to=ILS`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`ECB ${res.status}`);
  const j = (await res.json()) as { rates?: Record<string, { ILS?: number }> };
  return Object.entries(j.rates ?? {}).filter(([, v]) => v.ILS).map(([date, v]) => ({ date, currency, rate: v.ILS! }));
}

export async function fetchRates(ctx: AppContext, fetchImpl: Fetch = fetch): Promise<{ stored: number; source: string }> {
  let stored = 0;
  let source = 'boi';
  try {
    for (const r of await boiCurrent(fetchImpl)) {
      await ctx.db.query('INSERT INTO fx_rates(date, currency, rate_to_ils, source) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [r.date, r.currency, r.rate, 'boi']);
      stored++;
    }
  } catch (e) {
    ctx.log.warn({ err: (e as Error).message }, 'BOI rates failed, using ECB');
    source = 'ecb';
  }
  // Backfill the dates that foreign transactions need but are missing. Asked in two-month calendar blocks: for a
  // long range Frankfurter returns weekly or sparser points, and a fixed block says less about the exact dates.
  const need = (await ctx.db.query<{ currency: string; date: string }>(
    `SELECT DISTINCT t.original_currency AS currency, t.txn_date::text AS date
     FROM transactions t WHERE ${NEEDS_RATE} ORDER BY 1, 2`)).rows;
  const blocks = new Map<string, { currency: string; from: string; to: string }>();
  for (const n of need) {
    const b = twoMonthBlock(n.date, todayIn('Asia/Jerusalem', ctx.now()));
    blocks.set(`${n.currency}|${b.from}`, { currency: n.currency.trim(), ...b });
  }
  const failed = new Set<string>();
  for (const n of blocks.values()) {
    if (failed.has(n.currency)) continue; // an unsupported currency fails the same way for every block
    try {
      for (const r of await ecbRange(fetchImpl, n.currency, n.from, n.to)) {
        await ctx.db.query('INSERT INTO fx_rates(date, currency, rate_to_ils, source) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [r.date, r.currency, r.rate, 'ecb']);
        stored++;
      }
    } catch (e) {
      failed.add(n.currency);
      ctx.log.warn({ err: (e as Error).message, currency: n.currency }, 'ECB backfill failed');
    }
  }
  return { stored, source };
}

const NEEDS_RATE = `t.original_currency IS NOT NULL AND t.original_currency <> 'ILS' AND t.fx_reference_rate IS NULL AND t.currency = 'ILS' AND t.status <> 'voided'`;

/** The calendar block (Jan–Feb, Mar–Apr, …) holding `date`, starting a week early to cover weekends and holidays. */
export function twoMonthBlock(date: string, today: string): { from: string; to: string } {
  const y = Number(date.slice(0, 4));
  const first = Math.floor((Number(date.slice(5, 7)) - 1) / 2) * 2 + 1;
  const start = dateInMonth(y, first, 1);
  const end = dateInMonth(y, first + 1, 31);
  return { from: addDays(start, -7), to: end > today ? today : end };
}

/** Fetch, apply, and say what is still without a rate (currency codes and counts only). */
export async function refreshExchangeRates(ctx: AppContext, fetchImpl: Fetch = fetch): Promise<{ stored: number; source: string; applied: number; missing: Record<string, number> }> {
  const fetched = await fetchRates(ctx, fetchImpl);
  const applied = await applyReferenceRates(ctx);
  const rows = (await ctx.db.query<{ currency: string; n: number }>(`SELECT t.original_currency AS currency, count(*)::int AS n FROM transactions t WHERE ${NEEDS_RATE} GROUP BY 1`)).rows;
  const result = { ...fetched, applied, missing: Object.fromEntries(rows.map((r) => [r.currency.trim(), r.n])) };
  ctx.log.info(result, 'exchange rates updated');
  return result;
}

/** Fill fx_reference_rate (latest rate on or before the txn date, BOI preferred) and fx_spread_pct. */
export async function applyReferenceRates(ctx: AppContext): Promise<number> {
  const rate = `(SELECT f.rate_to_ils FROM fx_rates f WHERE f.currency = t.original_currency AND f.date <= t.txn_date AND f.date >= t.txn_date - 7
                 ORDER BY f.date DESC, (f.source = 'boi') DESC LIMIT 1)`;
  const r = await ctx.db.query(
    `UPDATE transactions t SET fx_reference_rate = ${rate},
            fx_spread_pct = CASE WHEN t.original_amount <> 0 AND ${rate} > 0 THEN round(((abs(t.amount) / abs(t.original_amount)) / ${rate} - 1) * 100, 3) END
     WHERE t.original_currency IS NOT NULL AND t.original_currency <> 'ILS' AND t.fx_reference_rate IS NULL AND t.currency = 'ILS' AND ${rate} IS NOT NULL`);
  return r.rowCount;
}
