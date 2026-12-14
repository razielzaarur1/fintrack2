/** Trip membership: the candidates around a trip's dates, and adding / removing transactions. */
import { addDays, matchTrip, toAgorot, TRIP_DAYS_AFTER, type TripMatch } from '@fintrack/core';
import { audit } from './audit.ts';
import { loadCatalogs } from './catalog.ts';
import type { Actor, AppContext, Q } from './context.ts';
import { UserError } from './ops.ts';

export interface TripItem {
  id: string; date: string; amount: number; currency: string; originalAmount: number | null; originalCurrency: string | null;
  merchant: string | null; categoryId: string | null; accountName: string; installment: { number: number; total: number } | null;
  selected: boolean; otherTrip: string | null; when: TripMatch['when']; suggestion: TripMatch['suggestion']; reason: string | null;
}

interface TripRow { id: string; name: string; destination: string | null; start_date: string; end_date: string; auto_tag_foreign: boolean }

async function ownTrip(ctx: AppContext, q: Q, tripId: string): Promise<TripRow> {
  const r = (await q.query<TripRow>('SELECT id, name, destination, start_date::text, end_date::text, auto_tag_foreign FROM trips WHERE id=$1 AND user_id=$2', [tripId, ctx.userId])).rows[0];
  if (!r) throw new UserError('not_found', 'הטיול לא נמצא');
  return r;
}

/** Everything from `lookbackDays` before the trip until a week after it, plus whatever is already in the trip. */
export async function tripCandidates(ctx: AppContext, tripId: string, lookbackDays: number) {
  const trip = await ownTrip(ctx, ctx.db, tripId);
  const cat = await loadCatalogs(ctx.db, ctx.userId);
  const from = addDays(trip.start_date, -lookbackDays);
  const to = addDays(trip.end_date, TRIP_DAYS_AFTER);
  const rows = (await ctx.db.query<Record<string, unknown>>(
    `SELECT t.id, t.txn_date::text AS date, t.amount, t.currency, t.original_amount, t.original_currency, t.merchant_enc, t.user_description_enc, t.category_id, t.tx_kind,
            t.installment_number, t.installment_total, t.trip_id, tr.name AS trip_name, a.display_name AS account_name,
            EXISTS (SELECT 1 FROM recurring_items ri WHERE ri.id = t.recurring_id AND ri.status = 'active') AS recurring
     FROM transactions t JOIN accounts a ON a.id=t.account_id LEFT JOIN trips tr ON tr.id=t.trip_id
     WHERE a.user_id=$1 AND t.status <> 'voided' AND (t.trip_id=$2 OR t.txn_date BETWEEN $3 AND $4)
     ORDER BY t.txn_date DESC, t.id LIMIT 5000`, [ctx.userId, tripId, from, to])).rows;
  const items: TripItem[] = [];
  for (const r of rows) {
    const c = r.category_id ? cat.categories.get(String(r.category_id)) : undefined;
    const merchant = ctx.cipher.decrypt((r.user_description_enc as string | null) ?? null) ?? ctx.cipher.decrypt((r.merchant_enc as string | null) ?? null);
    const currency = String(r.original_currency ?? r.currency).trim();
    const selected = r.trip_id === tripId;
    const m = matchTrip({
      date: String(r.date), amount: toAgorot(r.amount as string), kind: String(r.tx_kind), foreign: currency !== 'ILS', merchant: merchant ?? '',
      category: c?.name ?? '', parentCategory: (c?.parentId ? cat.categories.get(c.parentId)?.name : c?.name) ?? '', routine: !!r.recurring || !!c?.defaultFixed,
    }, { start: trip.start_date, end: trip.end_date });
    if (!m && !selected) continue;
    items.push({
      id: String(r.id), date: String(r.date), amount: Number(r.amount), currency: String(r.currency).trim(), originalAmount: r.original_amount === null ? null : Number(r.original_amount),
      originalCurrency: (r.original_currency as string | null) ?? null, merchant, categoryId: (r.category_id as string | null) ?? null, accountName: String(r.account_name),
      installment: r.installment_total && Number(r.installment_total) > 1 ? { number: Number(r.installment_number), total: Number(r.installment_total) } : null,
      selected, otherTrip: !selected && r.trip_id ? String(r.trip_name) : null,
      when: m?.when ?? (String(r.date) < trip.start_date ? 'before' : String(r.date) > trip.end_date ? 'after' : 'during'),
      suggestion: !selected && !r.trip_id ? m?.suggestion ?? null : null, reason: m?.reason ?? null,
    });
  }
  // The same totals as the statistics: from the ledger.
  const spent = (await ctx.db.query<{ category_id: string | null; s: string }>(
    `SELECT category_id, (-sum(amount_ils))::text AS s FROM ledger_entries WHERE user_id=$1 AND trip_id=$2 AND bucket='expense' GROUP BY category_id ORDER BY sum(amount_ils)`, [ctx.userId, tripId])).rows
    .map((x) => ({ categoryId: x.category_id, amount: Number(x.s) }));
  return {
    trip: { id: trip.id, name: trip.name, destination: trip.destination, startDate: trip.start_date, endDate: trip.end_date },
    from, to, items, byCategory: spent, spent: Math.round(spent.reduce((a, x) => a + x.amount, 0) * 100) / 100,
    days: Math.round((Date.parse(trip.end_date) - Date.parse(trip.start_date)) / 86_400_000) + 1,
  };
}

/** Add / remove. The payments of one installment purchase always travel together. */
export async function setTripTransactions(ctx: AppContext, tripId: string, add: string[], remove: string[], actor: Actor): Promise<{ added: number; removed: number }> {
  return ctx.db.tx(async (q) => {
    await ownTrip(ctx, q, tripId);
    const withPlans = async (ids: string[]) => (await q.query<{ id: string }>(
      `SELECT DISTINCT t.id FROM transactions t JOIN accounts a ON a.id=t.account_id
       WHERE a.user_id=$1 AND (t.id = ANY($2::uuid[]) OR t.installment_plan_id IN (SELECT installment_plan_id FROM transactions WHERE id = ANY($2::uuid[]) AND installment_plan_id IS NOT NULL))`,
      [ctx.userId, ids])).rows.map((r) => r.id);
    const added = add.length ? await withPlans(add) : [];
    const removed = remove.length ? await withPlans(remove) : [];
    if (added.length) {
      await q.query('DELETE FROM trip_exclusions WHERE trip_id=$1 AND txn_id = ANY($2::uuid[])', [tripId, added]);
      await q.query('UPDATE transactions SET trip_id=$1, updated_at=now() WHERE id = ANY($2::uuid[])', [tripId, added]);
    }
    if (removed.length) {
      await q.query('INSERT INTO trip_exclusions(trip_id, txn_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING', [tripId, removed]);
      await q.query('UPDATE transactions SET trip_id=NULL, updated_at=now() WHERE trip_id=$1 AND id = ANY($2::uuid[])', [tripId, removed]);
    }
    await audit(q, ctx.userId, { actor, action: 'trip_transactions', entity: 'trip', entityId: tripId, after: { added, removed } });
    return { added: added.length, removed: removed.length };
  });
}
