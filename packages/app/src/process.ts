/**
 * Analysis pipeline after ingest (plan §7.1 steps 3–9): kind → installment plans → links →
 * classification (with trace) → trips → review queue. Returns the affected months for the
 * ledger rebuild. Manual decisions are never overwritten.
 */
import { analyzeTxn, detectKind, normalizeMerchant, todayIn, toAgorot, type ClassifyResult } from '@fintrack/core';
import type { CategorySource, TxKind } from '@fintrack/contracts';
import { audit } from './audit.ts';
import { classifyContext, loadCatalogs, loadHistory, type Catalogs } from './catalog.ts';
import type { Actor, AppContext, Q } from './context.ts';
import { openReview, resolveReview } from './findings.ts';
import { runLinking, type LinkRunStats } from './linking.ts';
import { loadSettings } from './settings.ts';

export interface TxnForAnalysis {
  id: string;
  accountId: string;
  txnDate: string;
  amount: number;
  merchant: string | null;
  description: string | null;
  memo: string | null;
  sector: string | null;
  kind: TxKind;
  kindSource: string;
  categoryId: string | null;
  categorySource: CategorySource;
  recurringCategoryId: string | null;
  aiOpinion: { candidates: { categoryId: string; p: number }[]; reason: string | null } | null;
  installmentPlanId: string | null;
  installmentTotal: number | null;
  originalCurrency: string | null;
  currency: string;
}

export async function loadTxnsForAnalysis(ctx: AppContext, q: Q, ids: string[] | 'all'): Promise<TxnForAnalysis[]> {
  const rows = (await q.query<Record<string, unknown>>(
    `SELECT t.id, t.account_id, t.txn_date, t.amount, t.merchant_enc, t.description_enc, t.memo_enc, t.sector_enc, t.tx_kind, t.tx_kind_source,
            t.category_id, t.category_source, t.installment_plan_id, t.installment_total, t.original_currency, t.currency,
            (SELECT r.status FROM recurring_items r WHERE r.id = t.recurring_id) AS rec_status,
            (SELECT x.category_id FROM transactions x WHERE x.recurring_id = t.recurring_id AND x.category_source='manual' ORDER BY x.txn_date DESC LIMIT 1) AS rec_cat,
            (SELECT json_build_object('candidates', o.candidates, 'reason', o.reason) FROM ai_opinions o WHERE o.txn_id = t.id AND NOT o.advisory) AS ai_opinion
     FROM transactions t JOIN accounts a ON a.id=t.account_id
     WHERE a.user_id=$1 AND t.status <> 'voided' ${ids === 'all' ? '' : 'AND t.id = ANY($2::uuid[])'}`,
    ids === 'all' ? [ctx.userId] : [ctx.userId, ids])).rows;
  return rows.map((r) => ({
    id: String(r.id), accountId: String(r.account_id), txnDate: String(r.txn_date), amount: toAgorot(r.amount as string),
    merchant: ctx.cipher.decrypt(r.merchant_enc as string | null), description: ctx.cipher.decrypt(r.description_enc as string | null),
    memo: ctx.cipher.decrypt(r.memo_enc as string | null), sector: ctx.cipher.decrypt(r.sector_enc as string | null),
    kind: r.tx_kind as TxKind, kindSource: String(r.tx_kind_source), categoryId: (r.category_id as string) ?? null,
    categorySource: r.category_source as CategorySource, recurringCategoryId: r.rec_status === 'active' ? ((r.rec_cat as string) ?? null) : null,
    aiOpinion: (r.ai_opinion as TxnForAnalysis['aiOpinion']) ?? null,
    installmentPlanId: (r.installment_plan_id as string) ?? null, installmentTotal: (r.installment_total as number) ?? null,
    originalCurrency: (r.original_currency as string) ?? null, currency: String(r.currency).trim(),
  }));
}

async function inheritedFor(q: Q, t: TxnForAnalysis, separateFeesTo: string): Promise<{ categoryId: string; via: 'refund_of' | 'installment_of' | 'fee_of'; fromTxnId: string } | null> {
  if (t.kind === 'refund' || (t.kind === 'fee' && separateFeesTo === 'purchase_category')) {
    const type = t.kind === 'refund' ? 'refund_of' : 'fee_of';
    const r = (await q.query<{ b_id: string; category_id: string | null }>(
      `SELECT l.b_id, x.category_id FROM transaction_links l JOIN transactions x ON x.id = l.b_id WHERE l.type=$1 AND l.a_id=$2 AND l.status='confirmed' LIMIT 1`, [type, t.id])).rows[0];
    if (r?.category_id) return { categoryId: r.category_id, via: type, fromTxnId: r.b_id };
  }
  if (t.installmentPlanId) {
    const r = (await q.query<{ category_id: string | null }>('SELECT category_id FROM installment_plans WHERE id=$1', [t.installmentPlanId])).rows[0];
    if (r?.category_id) return { categoryId: r.category_id, via: 'installment_of', fromTxnId: t.installmentPlanId };
  }
  return null;
}

/** The purchases at the same business as a refund (same signature or brand), with how each is classified now. */
export async function siblingPurchases(q: Q, txnId: string): Promise<{ id: string; date: string; amount: number; categoryId: string | null; source: CategorySource; reviewed: boolean }[]> {
  const rows = (await q.query<{ id: string; txn_date: string; amount: string; category_id: string | null; category_source: string; is_reviewed: boolean }>(
    `SELECT p.id, p.txn_date::text, p.amount::text, p.category_id, p.category_source, p.is_reviewed
     FROM transactions r JOIN accounts ra ON ra.id = r.account_id
     JOIN accounts pa ON pa.user_id = ra.user_id
     JOIN transactions p ON p.account_id = pa.id AND p.id <> r.id AND p.amount < 0 AND p.status <> 'voided'
       AND (p.merchant_signature = r.merchant_signature OR p.brand_signature = r.brand_signature)
     WHERE r.id = $1 AND p.txn_date <= r.txn_date + 3
     ORDER BY p.txn_date DESC LIMIT 60`, [txnId])).rows;
  return rows.map((p) => ({ id: p.id, date: p.txn_date, amount: toAgorot(p.amount), categoryId: p.category_id, source: p.category_source as CategorySource, reviewed: p.is_reviewed }));
}

/**
 * What the engine would score for one transaction right now, as if you had not chosen anything. Read-only –
 * the "why" screen uses it for transactions you classified yourself and for explanations that are out of date.
 */
export async function scoreNow(ctx: AppContext, txnId: string): Promise<ClassifyResult | null> {
  const settings = await loadSettings(ctx.db, ctx.userId);
  const cat = await loadCatalogs(ctx.db, ctx.userId);
  const t = (await loadTxnsForAnalysis(ctx, ctx.db, [txnId]))[0];
  const acc = t ? cat.accounts.get(t.accountId) : undefined;
  if (!t || !acc) return null;
  const history = await loadHistory(ctx, ctx.db, { excludeTxnIds: new Set([txnId]) }); // never learn from itself
  return analyzeTxn({
    ...t, accountKind: acc.kind, kindOverride: t.kind, current: null,
    inherited: await inheritedFor(ctx.db, t, settings.stats.separateFeesTo),
    recurringCategoryId: t.recurringCategoryId, aiOpinion: t.aiOpinion,
    purchases: t.kind === 'refund' && t.amount > 0 ? await siblingPurchases(ctx.db, t.id) : null,
  }, cat.lexicon, classifyContext(cat, history, settings, ctx.now())).result;
}

export async function saveClassification(ctx: AppContext, q: Q, t: TxnForAnalysis, res: ClassifyResult, actor: Actor, batchId: string | null = null): Promise<boolean> {
  const trace = await q.query<{ id: string }>(
    'INSERT INTO classification_traces(txn_id, engine_version, decided_stage, category_id, confidence, trace_enc) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [t.id, res.trace.engine, res.stage, res.categoryId, res.confidence, ctx.cipher.encryptJson(res.trace)]);
  const changed = res.categoryId !== t.categoryId || res.source !== t.categorySource;
  if (res.trace.rule) await q.query('UPDATE rules SET hits_count = hits_count + 1, last_hit_at = now() WHERE id=$1', [res.trace.rule.id]);
  await q.query('UPDATE transactions SET category_id=$2, category_source=$3, category_confidence=$4, classification_trace_id=$5, updated_at=now() WHERE id=$1',
    [t.id, res.categoryId, res.source, res.confidence, trace.rows[0]!.id]);
  if (changed) {
    await audit(q, ctx.userId, { actor, action: 'classify', entity: 'transaction', entityId: t.id, before: { category_id: t.categoryId, category_source: t.categorySource }, after: { category_id: res.categoryId, category_source: res.source, stage: res.stage }, batchId });
  }
  const key = `classify:${t.id}`;
  const reviewed = !!(await q.query('SELECT 1 FROM transactions WHERE id=$1 AND is_reviewed', [t.id])).rows[0];
  if (res.needsReview && res.source !== 'manual' && !reviewed) {
    const kind = res.stage === 'default' ? (t.amount > 0 ? 'income_unclassified' : 'uncategorized') : 'low_confidence';
    await openReview(q, ctx.userId, kind, t.id, { categoryId: res.categoryId, confidence: res.confidence, runnerUp: res.trace.runnerUp });
  } else {
    await resolveReview(q, key);
  }
  return changed;
}

/**
 * Attach installment txns to ONE plan per purchase. Banks date each monthly installment row separately
 * (payment 3/24 is dated two months after 1/24), so the plan key is the purchase start month:
 * txn_date − (installment_number − 1) months, matched with a small tolerance (±5 days, ±2% amount –
 * the first payment often carries the rounding remainder). Before this, every payment opened its own plan.
 */
async function attachInstallmentPlans(ctx: AppContext, q: Q, ids: string[]): Promise<void> {
  const rows = (await q.query<{ id: string; account_id: string; merchant_signature: string | null; start: string; amount: string; installment_total: number; installment_plan_id: string | null; currency: string; category_id: string | null; category_source: string }>(
    `SELECT id, account_id, merchant_signature, (txn_date - make_interval(months => COALESCE(installment_number, 1) - 1))::date::text AS start,
            amount, installment_total, installment_plan_id, currency, category_id, category_source
     FROM transactions WHERE id = ANY($1::uuid[]) AND installment_total > 1`, [ids])).rows;
  for (const r of rows) {
    if (r.installment_plan_id) continue;
    const amt = Math.abs(Number(r.amount));
    const existing = (await q.query<{ id: string }>(
      `SELECT id FROM installment_plans
       WHERE account_id=$1 AND merchant_signature IS NOT DISTINCT FROM $2 AND installments_total=$3
         AND abs(deal_date - $4::date) <= 5 AND abs(installment_amount - $5) <= greatest(2, $5 * 0.02)
       ORDER BY created_at LIMIT 1`, [r.account_id, r.merchant_signature, r.installment_total, r.start, amt])).rows[0];
    const planId = existing?.id ?? (await q.query<{ id: string }>(
      `INSERT INTO installment_plans(account_id, merchant_signature, deal_date, original_amount, currency, installments_total, installment_amount, category_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (account_id, merchant_signature, deal_date, installments_total, installment_amount) DO UPDATE SET status = installment_plans.status RETURNING id`,
      [r.account_id, r.merchant_signature, r.start, amt * r.installment_total, r.currency, r.installment_total, amt, r.category_source === 'manual' ? r.category_id : null])).rows[0]!.id;
    await q.query('UPDATE transactions SET installment_plan_id=$2 WHERE id=$1', [r.id, planId]);
    await closeFinishedPlan(q, planId);
  }
}

/** A plan whose last payment has been charged is done (it showed "open · ₪0 left" before). */
async function closeFinishedPlan(q: Q, planId: string): Promise<void> {
  await q.query(`UPDATE installment_plans p SET status='done' WHERE p.id=$1 AND p.status='open'
    AND (SELECT max(installment_number) FROM transactions t WHERE t.installment_plan_id=p.id AND t.status <> 'voided') >= p.installments_total`, [planId]);
}

/**
 * One-time / idempotent repair for data ingested before the fix above: merge plans of the same purchase
 * (same account, business, number of payments, start month ±5 days, amount ±2%) into the oldest one,
 * set its deal date to the real start month and close finished plans. Safe to run on every start.
 */
export async function regroupInstallmentPlans(ctx: AppContext): Promise<{ merged: number }> {
  return ctx.db.tx(async (q) => {
    const plans = (await q.query<{ id: string; account_id: string; merchant_signature: string | null; installments_total: number; installment_amount: string; start: string | null }>(
      `SELECT p.id, p.account_id, p.merchant_signature, p.installments_total, p.installment_amount,
              min((t.txn_date - make_interval(months => COALESCE(t.installment_number, 1) - 1))::date)::text AS start
       FROM installment_plans p JOIN accounts a ON a.id = p.account_id LEFT JOIN transactions t ON t.installment_plan_id = p.id
       WHERE a.user_id=$1 GROUP BY p.id ORDER BY p.created_at, p.id`, [ctx.userId])).rows;
    const days = (a: string, b: string) => Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 86_400_000;
    const keep: { plan: typeof plans[number]; members: string[] }[] = [];
    for (const p of plans) {
      if (!p.start) continue;
      const amt = Number(p.installment_amount);
      const g = keep.find((k) => k.plan.account_id === p.account_id && k.plan.merchant_signature === p.merchant_signature && k.plan.installments_total === p.installments_total
        && days(k.plan.start!, p.start!) <= 5 && Math.abs(Number(k.plan.installment_amount) - amt) <= Math.max(2, amt * 0.02));
      if (g) g.members.push(p.id); else keep.push({ plan: p, members: [] });
    }
    let merged = 0;
    for (const k of keep) {
      if (k.members.length) {
        await q.query('UPDATE transactions SET installment_plan_id=$1 WHERE installment_plan_id = ANY($2::uuid[])', [k.plan.id, k.members]);
        await q.query('DELETE FROM installment_plans WHERE id = ANY($1::uuid[])', [k.members]);
        merged += k.members.length;
      }
      await q.query(`UPDATE installment_plans SET deal_date=$2 WHERE id=$1 AND deal_date <> $2::date
        AND NOT EXISTS (SELECT 1 FROM installment_plans o WHERE o.id <> $1 AND o.account_id=installment_plans.account_id AND o.merchant_signature IS NOT DISTINCT FROM installment_plans.merchant_signature
          AND o.deal_date=$2::date AND o.installments_total=installment_plans.installments_total AND o.installment_amount=installment_plans.installment_amount)`, [k.plan.id, k.plan.start]);
      await closeFinishedPlan(q, k.plan.id);
    }
    return { merged };
  });
}

async function tagTrips(q: Q, userId: string, ids: string[]): Promise<void> {
  await q.query(
    `UPDATE transactions t SET trip_id = tr.id
     FROM trips tr, accounts a
     WHERE a.id = t.account_id AND a.user_id = $1 AND tr.user_id = $1 AND tr.auto_tag_foreign
       AND t.id = ANY($2::uuid[]) AND t.trip_id IS NULL AND t.original_currency IS NOT NULL AND t.original_currency <> 'ILS'
       AND t.txn_date BETWEEN tr.start_date AND tr.end_date
       AND NOT EXISTS (SELECT 1 FROM trip_exclusions x WHERE x.trip_id = tr.id AND x.txn_id = t.id)`, [userId, ids]);
  // A later payment of an installment purchase that is already in a trip joins it.
  await q.query(
    `UPDATE transactions t SET trip_id = o.trip_id
     FROM transactions o, accounts a
     WHERE a.id = t.account_id AND a.user_id = $1 AND t.id = ANY($2::uuid[]) AND t.trip_id IS NULL AND t.installment_plan_id IS NOT NULL
       AND o.installment_plan_id = t.installment_plan_id AND o.trip_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM trip_exclusions x WHERE x.trip_id = o.trip_id AND x.txn_id = t.id)`, [userId, ids]);
}

export interface ProcessResult {
  classified: number;
  changed: number;
  links: LinkRunStats;
  needsAi: string[];
  months: Set<string>;
}

export async function processTransactions(ctx: AppContext, ids: string[] | 'all', actor: Actor = 'worker'): Promise<ProcessResult> {
  const settings = await loadSettings(ctx.db, ctx.userId);
  const today = todayIn(settings.general.timezone, ctx.now());
  return ctx.db.tx(async (q) => {
    const cat: Catalogs = await loadCatalogs(q, ctx.userId);
    let txns = await loadTxnsForAnalysis(ctx, q, ids);
    const idList = txns.map((t) => t.id);

    // 1 – kinds (only auto ones)
    // A bank line paired with card rows keeps that kind: the text alone cannot know a credit returns a card charge.
    const paired = new Set((await q.query<{ a_id: string }>(`SELECT a_id FROM transaction_links WHERE type='settles_statement' AND status='confirmed'`)).rows.map((r) => r.a_id));
    for (const t of txns) {
      if (t.kindSource !== 'auto' || (paired.has(t.id) && t.kind === 'card_settlement')) continue;
      const acc = cat.accounts.get(t.accountId);
      if (!acc) continue;
      const norm = normalizeMerchant(t, cat.lexicon);
      const k = detectKind({ amount: t.amount, accountKind: acc.kind, norm }, cat.lexicon);
      if (k.kind !== t.kind && !(t.kind === 'own_transfer')) {
        await q.query('UPDATE transactions SET tx_kind=$2 WHERE id=$1', [t.id, k.kind]);
        t.kind = k.kind;
      }
    }
    // 2 – installment plans, 3 – links, 4 – trips
    await attachInstallmentPlans(ctx, q, idList);
    const links = await runLinking(ctx, q, cat, settings, today);
    await tagTrips(q, ctx.userId, idList);
    // Also classify again: what the linking just changed, and the refunds of the purchases being classified.
    const refunds = idList.length ? (await q.query<{ a_id: string }>(`SELECT a_id FROM transaction_links WHERE type='refund_of' AND status='confirmed' AND b_id = ANY($1::uuid[])`, [idList])).rows.map((r) => r.a_id) : [];
    const again = [...new Set([...idList, ...links.touched, ...refunds])];
    txns = await loadTxnsForAnalysis(ctx, q, again); // kinds may have changed (own_transfer, card credits)

    // 5 – classification
    const history = await loadHistory(ctx, q, { excludeTxnIds: new Set(again) });
    const cctx = classifyContext(cat, history, settings, ctx.now());
    const out: ProcessResult = { classified: 0, changed: 0, links, needsAi: [], months: new Set() };
    // Refunds last: they follow how the purchases at the same business end up being counted.
    for (const t of [...txns].sort((a, b) => Number(a.kind === 'refund') - Number(b.kind === 'refund'))) {
      const acc = cat.accounts.get(t.accountId);
      if (!acc) continue;
      const a = analyzeTxn({
        ...t, accountKind: acc.kind, kindOverride: t.kind,
        current: { categoryId: t.categoryId, source: t.categorySource },
        inherited: await inheritedFor(q, t, settings.stats.separateFeesTo),
        recurringCategoryId: t.recurringCategoryId,
        aiOpinion: t.aiOpinion,
        purchases: t.kind === 'refund' && t.amount > 0 ? await siblingPurchases(q, t.id) : null,
      }, cat.lexicon, cctx);
      if (a.result.stage === 'manual') continue;
      out.classified++;
      if (await saveClassification(ctx, q, t, a.result, actor)) out.changed++;
      if (a.result.needsAi) out.needsAi.push(t.id);
      out.months.add(t.txnDate.slice(0, 7));
    }
    return out;
  });
}
