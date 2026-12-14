/** Runs the deterministic checks (plan §13.1) and stores findings. */
import { addDays, checkBalanceContinuity, checkSuspiciousClassification, runTxnChecks, todayIn, toAgorot, type CheckTxn } from '@fintrack/core';
import type { AppContext } from './context.ts';
import { loadCatalogs } from './catalog.ts';
import { upsertFinding } from './findings.ts';
import { enqueue } from './notify.ts';
import { loadSettings } from './settings.ts';

export async function runChecks(ctx: AppContext): Promise<{ created: number }> {
  const s = await loadSettings(ctx.db, ctx.userId);
  const today = todayIn(s.general.timezone, ctx.now());
  return ctx.db.tx(async (q) => {
    const cat = await loadCatalogs(q, ctx.userId);
    const from = addDays(today, -120);
    const rows = (await q.query<Record<string, unknown>>(
      `SELECT t.*, (SELECT count(*) FROM transaction_splits sp WHERE sp.txn_id=t.id) AS n_splits,
              (SELECT x.amount FROM transaction_links l JOIN transactions x ON x.id=l.b_id WHERE l.a_id=t.id AND l.type='fee_of' AND l.status='confirmed' LIMIT 1) AS fee_purchase,
              (SELECT p.original_amount FROM installment_plans p WHERE p.id=t.installment_plan_id) AS deal_amount
       FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND (t.txn_date >= $2 OR t.status='pending')`, [ctx.userId, from])).rows;
    const txns: CheckTxn[] = rows.map((r) => {
      const raw = ctx.cipher.decryptJson<{ chargedAmount?: number }>(r.raw_enc as string | null);
      const acc = cat.accounts.get(String(r.account_id));
      const charged = raw && typeof raw.chargedAmount === 'number' && raw.chargedAmount !== 0 ? toAgorot(raw.chargedAmount) : null;
      return {
        id: String(r.id), accountId: String(r.account_id), accountKind: acc?.kind ?? 'checking', txnDate: String(r.txn_date), postedDate: (r.posted_date as string) ?? null,
        amount: toAgorot(r.amount as string), status: r.status as CheckTxn['status'], pendingSince: r.pending_since ? new Date(r.pending_since as string | Date).toISOString() : null /* timestamptz comes back as a Date */, kind: String(r.tx_kind),
        signature: (r.merchant_signature as string) ?? null, categoryId: (r.category_id as string) ?? null, categorySource: String(r.category_source),
        categoryBehavior: r.category_id ? cat.categories.get(String(r.category_id))?.behavior ?? null : null,
        originalCurrency: (r.original_currency as string) ?? null, fxSpreadPct: r.fx_spread_pct === null ? null : Number(r.fx_spread_pct),
        isSplit: Number(r.n_splits) > 0, rawChargedAmount: r.is_manual_amount ? null : charged,
        installment: r.installment_total && Number(r.installment_total) > 1 ? { number: Number(r.installment_number), total: Number(r.installment_total), dealAmount: r.deal_amount === null ? null : toAgorot(r.deal_amount as string) } : null,
        linkedPurchaseAmount: r.fee_purchase === null || r.fee_purchase === undefined ? null : toAgorot(r.fee_purchase as string),
      };
    });
    const findings = runTxnChecks(txns, today, { pendingFindingDays: s.ingest.pendingFindingDays, fxSpreadPctWarn: s.checks.fxSpreadPctWarn, disabled: s.checks.disabled });

    for (const acc of cat.accounts.values()) {
      if (acc.kind !== 'checking') continue;
      const snaps = (await q.query<{ as_of: string; balance_raw: string }>('SELECT as_of::text, balance_raw FROM balances WHERE account_id=$1 AND as_of >= $2 ORDER BY as_of', [acc.id, from])).rows;
      const daily = new Map<string, { asOf: string; balance: number }>();
      for (const sn of snaps) daily.set(sn.as_of.slice(0, 10), { asOf: sn.as_of, balance: toAgorot(sn.balance_raw) });
      const iso = (at: unknown) => (at ? new Date(at as string | Date).toISOString() : null);
      const moves = txns.filter((t) => t.accountId === acc.id && (t.status !== 'voided' || t.pendingSince)).map((t) => {
        const r = rows.find((x) => x.id === t.id)!;
        return { postedDate: t.postedDate, txnDate: t.txnDate, amount: t.amount, arrivedAt: iso(r.posted_at), status: t.status, pendingSince: t.pendingSince, cancelledAt: iso(r.voided_at) };
      });
      const gaps = checkBalanceContinuity(acc.id, [...daily.values()], moves);
      findings.push(...gaps);
      // A gap that adds up after all (the movement showed up later) closes itself.
      await q.query(`UPDATE findings SET status='resolved' WHERE user_id=$1 AND check_key='balance_continuity' AND status='open' AND data->>'accountId'=$2 AND NOT (dedupe_key = ANY($3::text[]))`,
        [ctx.userId, acc.id, gaps.map((g) => g.dedupeKey)]);
    }

    const confirmed = new Map<string, Map<string, number>>();
    for (const t of txns) {
      const r = rows.find((x) => x.id === t.id)!;
      if (!t.signature || !t.categoryId || !(t.categorySource === 'manual' || r.is_reviewed)) continue;
      const m = confirmed.get(t.signature) ?? new Map<string, number>();
      m.set(t.categoryId, (m.get(t.categoryId) ?? 0) + 1);
      confirmed.set(t.signature, m);
    }
    for (const t of txns) {
      const f = checkSuspiciousClassification(t, confirmed, (id) => cat.categories.get(id)?.name ?? '?');
      if (f) findings.push(f);
    }

    let created = 0;
    for (const f of findings) {
      if (await upsertFinding(q, ctx.userId, f, 'check')) {
        created++;
        if (f.severity !== 'info') await enqueue(q, ctx.userId, s, { type: 'finding', dedupeKey: `finding:${f.dedupeKey}`, title: f.title, body: f.body, critical: f.severity === 'critical',
          ref: { findingKey: f.dedupeKey, txnIds: f.txnIds.slice(0, 20), ...(typeof f.data.accountId === 'string' ? { accountId: f.data.accountId } : {}) },
          facts: { checkKey: f.checkKey, severity: f.severity, count: f.txnIds.length, gap: f.data.gap, from: String(f.data.from ?? '').slice(0, 10) || undefined, to: String(f.data.to ?? '').slice(0, 10) || undefined, action: f.suggestion?.label },
        }, ctx.now());
      }
    }
    return { created };
  });
}
