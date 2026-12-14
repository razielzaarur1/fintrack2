/** Rebuilds ledger_entries from transactions (plan §7.3) and verifies the invariant. */
import { buildLedger, ledgerInvariant, toAgorot, type LedgerAccount, type LedgerTxn } from '@fintrack/core';
import type { TxKind } from '@fintrack/contracts';
import { loadCatalogs } from './catalog.ts';
import type { AppContext, Q } from './context.ts';
import { upsertFinding } from './findings.ts';
import { loadSettings } from './settings.ts';

async function fxLookup(q: Q): Promise<(amount: number, currency: string, date: string) => number> {
  const rates = (await q.query<{ date: string; currency: string; rate_to_ils: string }>(`SELECT date, currency, rate_to_ils FROM fx_rates ORDER BY currency, date`)).rows;
  const byCur = new Map<string, { date: string; rate: number }[]>();
  for (const r of rates) (byCur.get(r.currency.trim()) ?? byCur.set(r.currency.trim(), []).get(r.currency.trim())!).push({ date: r.date, rate: Number(r.rate_to_ils) });
  return (amount, currency, date) => {
    if (!currency || currency === 'ILS') return amount;
    const list = byCur.get(currency);
    if (!list?.length) throw new Error(`אין שער ל-${currency}`);
    let best = list[0]!;
    for (const x of list) if (x.date <= date) best = x; else break;
    return Math.round(amount * best.rate);
  };
}

export async function rebuildLedger(ctx: AppContext): Promise<{ entries: number; skipped: number; problems: string[] }> {
  const settings = await loadSettings(ctx.db, ctx.userId);
  return ctx.db.tx(async (q) => {
    // Several services rebuild it. Two at the same moment would each add a full set of rows, so they take turns.
    await q.query('SELECT pg_advisory_xact_lock(230023)');
    const cat = await loadCatalogs(q, ctx.userId);
    const toIls = await fxLookup(q);
    const rows = (await q.query<Record<string, unknown>>(
      `SELECT t.id, t.account_id, t.amount, t.currency, t.txn_date, t.effective_date, t.status, t.tx_kind, t.is_excluded, t.category_id,
              t.merchant_signature, t.trip_id, t.installment_number, t.installment_total, t.installment_plan_id, t.original_currency,
              (SELECT r.status = 'active' FROM recurring_items r WHERE r.id = t.recurring_id) AS rec_active,
              (SELECT min(x.installment_number) FROM transactions x WHERE x.installment_plan_id = t.installment_plan_id AND x.status <> 'voided') AS first_inst,
              (SELECT a2.entries FROM amortization_schedules a2 WHERE a2.txn_id = t.id) AS amort,
              (SELECT x.txn_date FROM transaction_links l JOIN transactions x ON x.id = l.b_id WHERE l.a_id = t.id AND l.type='refund_of' AND l.status='confirmed' LIMIT 1) AS refund_of_date,
              (SELECT l.a_id FROM transaction_links l WHERE l.b_id = t.id AND l.type='prepaid_load_pair' AND l.status='confirmed' LIMIT 1) AS funds_load_txn
       FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.user_id = $1`, [ctx.userId])).rows;
    const splits = (await q.query<{ id: string; txn_id: string; amount: string; category_id: string | null }>(
      `SELECT s.id, s.txn_id, s.amount, s.category_id FROM transaction_splits s JOIN transactions t ON t.id = s.txn_id JOIN accounts a ON a.id = t.account_id WHERE a.user_id=$1 ORDER BY s.sort`, [ctx.userId])).rows;
    const splitMap = new Map<string, LedgerTxn['splits']>();
    for (const s of splits) (splitMap.get(s.txn_id) ?? splitMap.set(s.txn_id, []).get(s.txn_id)!).push({ id: s.id, amount: toAgorot(s.amount), categoryId: s.category_id });
    const loadAccount = new Map<string, string>();
    for (const r of rows) if (r.funds_load_txn) {
      const prepaidAcc = (await q.query<{ account_id: string }>('SELECT account_id FROM transactions WHERE id=$1', [r.funds_load_txn])).rows[0]?.account_id;
      if (prepaidAcc) loadAccount.set(String(r.id), prepaidAcc);
    }
    const txns: LedgerTxn[] = rows.map((r) => ({
      id: String(r.id), accountId: String(r.account_id), amount: toAgorot(r.amount as string), currency: String(r.currency).trim(),
      txnDate: String(r.txn_date), effectiveDate: (r.effective_date as string) ?? null, status: r.status as LedgerTxn['status'], kind: r.tx_kind as TxKind,
      isExcluded: !!r.is_excluded, categoryId: (r.category_id as string) ?? null, signature: (r.merchant_signature as string) ?? null, tripId: (r.trip_id as string) ?? null,
      recurringActive: !!r.rec_active,
      installment: r.installment_total && Number(r.installment_total) > 1 ? { number: Number(r.installment_number ?? 1), total: Number(r.installment_total), firstSeen: Number(r.installment_number ?? 1) === Number(r.first_inst ?? r.installment_number ?? 1) } : null,
      splits: splitMap.get(String(r.id)) ?? [],
      amortization: Array.isArray(r.amort) ? (r.amort as { month: string; amount: number }[]).map((x) => ({ month: x.month, amount: toAgorot(x.amount) })) : null,
      refundOfDate: (r.refund_of_date as string) ?? null,
      fundsPrepaidAccountId: loadAccount.get(String(r.id)) ?? null,
      fxEstimated: r.status === 'pending' && !!r.original_currency && r.original_currency !== 'ILS',
    }));
    const accounts = new Map<string, LedgerAccount>();
    for (const a of cat.accounts.values()) {
      accounts.set(a.id, { id: a.id, kind: a.kind, currency: a.currency, includeInStats: a.includeInStats, closed: a.closed, prepaid: a.kind === 'prepaid' ? { countMode: a.prepaidCountMode ?? 'purchase', discountPct: a.prepaidDiscountPct } : null });
    }
    const built = buildLedger(txns, { stats: settings.stats, monthStartDay: settings.general.monthStartDay, accounts, categories: cat.categories, toIls });
    await q.query('DELETE FROM ledger_entries WHERE user_id=$1', [ctx.userId]);
    for (const e of built.entries) {
      await q.query(
        `INSERT INTO ledger_entries(user_id, txn_id, split_id, entry_date, month_key, amount_ils, bucket, is_fixed, is_savings, essentiality, category_id, account_id, merchant_signature, trip_id, is_pending, is_estimated, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [ctx.userId, e.txnId, e.splitId, e.entryDate, e.monthKey, e.amountIls / 100, e.bucket, e.isFixed, e.isSavings, e.essentiality, e.categoryId, e.accountId, e.signature, e.tripId, e.isPending, e.isEstimated, e.reason]);
    }
    const problems = ledgerInvariant(txns, built);
    if (problems.length) {
      await upsertFinding(q, ctx.userId, { checkKey: 'ledger_invariant', dedupeKey: `ledger_invariant:${new Date().toISOString().slice(0, 10)}`, severity: 'critical', title: 'בעיה בספר החשבונות', body: problems.slice(0, 10).join('\n'), txnIds: [], data: { count: problems.length } }, 'check');
    }
    return { entries: built.entries.length, skipped: built.skipped.length, problems };
  });
}

/** Why a transaction is (or is not) in the statistics – for the transaction drawer. */
export async function explainLedger(ctx: AppContext, txnId: string): Promise<{ entries: Record<string, unknown>[]; note: string }> {
  const rows = (await ctx.db.query<Record<string, unknown>>('SELECT entry_date, month_key, amount_ils, bucket, is_fixed, is_savings, category_id, reason FROM ledger_entries WHERE txn_id=$1 AND user_id=$2', [txnId, ctx.userId])).rows;
  return { entries: rows, note: rows.length ? 'התנועה נספרת בסטטיסטיקה כך:' : 'התנועה לא נספרת בסטטיסטיקה (טכנית, מוחרגת, או לפי הגדרה)' };
}
