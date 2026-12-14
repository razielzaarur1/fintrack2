/**
 * User operations on transactions (web / TMA / MCP / bot all call these).
 * Every write: validation → transaction → audit (before/after) → optional ledger rebuild by caller.
 */
import crypto from 'node:crypto';
import { analyzeTxn, proposeRule, toAgorot, financialMonthKey, type ClassifyResult } from '@fintrack/core';
import type { LinkType, TxKind } from '@fintrack/contracts';
import { TX_KINDS, LINK_TYPES } from '@fintrack/contracts';
import { audit, startBatch } from './audit.ts';
import { classifyContext, loadCatalogs, loadHistory } from './catalog.ts';
import type { Actor, AppContext, Q } from './context.ts';
import { resolveReview } from './findings.ts';
import { loadTxnsForAnalysis, processTransactions, saveClassification, type TxnForAnalysis, siblingPurchases } from './process.ts';
import { loadSettings } from './settings.ts';

export class UserError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function ownTxn(ctx: AppContext, q: Q, id: string): Promise<Record<string, unknown>> {
  const r = (await q.query<Record<string, unknown>>('SELECT t.* FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE t.id=$1 AND a.user_id=$2', [id, ctx.userId])).rows[0];
  if (!r) throw new UserError('not_found', 'התנועה לא נמצאה');
  return r;
}

async function ownCategory(ctx: AppContext, q: Q, id: string): Promise<void> {
  const r = await q.query('SELECT 1 FROM categories WHERE id=$1 AND user_id=$2 AND archived_at IS NULL', [id, ctx.userId]);
  if (!r.rowCount) throw new UserError('bad_category', 'קטגוריה לא קיימת');
}

export interface SimilarPreview {
  count: number;
  sample: { id: string; date: string; amount: number; categoryId: string | null }[];
  token: string;           // binds "apply" to exactly this preview
}

export interface SetCategoryResult {
  ruleProposal: { categoryId: string; count: number } | null;
  similar: SimilarPreview | null;
}

/** Manual category. Learns immediately; may propose a rule; can preview/apply to similar txns. */
export async function setCategory(ctx: AppContext, txnId: string, categoryId: string, actor: Actor, opts: { similar?: 'preview' | 'apply'; similarToken?: string } = {}): Promise<SetCategoryResult> {
  const settings = await loadSettings(ctx.db, ctx.userId);
  return ctx.db.tx(async (q) => {
    const t = await ownTxn(ctx, q, txnId);
    await ownCategory(ctx, q, categoryId);
    await q.query(`UPDATE transactions SET category_id=$2, category_source='manual', category_confidence=1, is_reviewed=true, updated_at=now() WHERE id=$1`, [txnId, categoryId]);
    await audit(q, ctx.userId, { actor, action: 'set_category', entity: 'transaction', entityId: txnId, before: { category_id: t.category_id, category_source: t.category_source, is_reviewed: t.is_reviewed }, after: { category_id: categoryId, category_source: 'manual', is_reviewed: true } });
    await resolveReview(q, `classify:${txnId}`);
    // A purchase and its refund stay in one category: the other side follows, unless you classified it yourself.
    // (A partial refund does not move the whole purchase.)
    const partners = (await q.query<{ id: string; category_id: string | null }>(
      `SELECT x.id, x.category_id FROM transaction_links l
         JOIN transactions x ON x.id = CASE WHEN l.a_id = $1 THEN l.b_id ELSE l.a_id END
         JOIN transactions r ON r.id = l.a_id JOIN transactions p ON p.id = l.b_id
       WHERE l.type='refund_of' AND l.status='confirmed' AND (l.b_id = $1 OR (l.a_id = $1 AND r.amount = -p.amount)) AND x.category_source <> 'manual'`, [txnId])).rows;
    for (const other of partners) {
      await q.query(`UPDATE transactions SET category_id=$2, category_source='link', category_confidence=0.95, updated_at=now() WHERE id=$1`, [other.id, categoryId]);
      await audit(q, ctx.userId, { actor, action: 'classify', entity: 'transaction', entityId: other.id, before: { category_id: other.category_id }, after: { category_id: categoryId, category_source: 'link', follows: txnId } });
      await resolveReview(q, `classify:${other.id}`);
    }
    if (t.installment_plan_id) await q.query('UPDATE installment_plans SET category_id=$2 WHERE id=$1', [t.installment_plan_id, categoryId]);

    let ruleProposal: SetCategoryResult['ruleProposal'] = null;
    let similar: SimilarPreview | null = null;
    const sig = t.merchant_signature as string | null;
    if (sig) {
      const hist = (await q.query<{ txn_date: string; amount: string; category_id: string | null; category_source: string; is_reviewed: boolean }>(
        'SELECT txn_date, amount, category_id, category_source, is_reviewed FROM transactions WHERE merchant_signature=$1 AND status <> \'voided\'', [sig])).rows
        .map((h) => ({ date: h.txn_date, amount: toAgorot(h.amount), categoryId: h.category_id, source: h.category_source as 'manual', reviewed: h.is_reviewed }));
      if (settings.classify.learningMode !== 'off') {
        const n = settings.classify.learningMode === 'immediate' ? 1 : settings.classify.learningN;
        const p = proposeRule(hist, n);
        const exists = await q.query(`SELECT 1 FROM rules WHERE user_id=$1 AND conditions->'signature'->>'value' = $2 AND is_active`, [ctx.userId, ctx.cipher.decrypt(t.signature_enc as string) ?? '']);
        if (p && !exists.rowCount) ruleProposal = p;
      }
      if (opts.similar) {
        const rows = (await q.query<{ id: string; txn_date: string; amount: string; category_id: string | null }>(
          `SELECT id, txn_date, amount, category_id FROM transactions WHERE merchant_signature=$1 AND id <> $2 AND category_source <> 'manual' AND status <> 'voided' AND (amount < 0) = $3 ORDER BY txn_date DESC`,
          [sig, txnId, Number(t.amount) < 0])).rows;
        const token = `${sig}:${categoryId}:${rows.length}`;
        similar = { count: rows.length, sample: rows.slice(0, 20).map((r) => ({ id: r.id, date: r.txn_date, amount: toAgorot(r.amount), categoryId: r.category_id })), token };
        if (opts.similar === 'apply') {
          if (opts.similarToken !== token) throw new UserError('stale_preview', 'הרשימה השתנתה מאז התצוגה המקדימה – הצג שוב');
          const batch = await startBatch(q, ctx.userId, 'apply_similar', `החלה על ${rows.length} תנועות דומות`);
          for (const r of rows) {
            await q.query(`UPDATE transactions SET category_id=$2, category_source='manual', is_reviewed=true, updated_at=now() WHERE id=$1`, [r.id, categoryId]);
            await audit(q, ctx.userId, { actor, action: 'set_category_similar', entity: 'transaction', entityId: r.id, before: { category_id: r.category_id, category_source: 'auto' }, after: { category_id: categoryId, category_source: 'manual' }, batchId: batch });
            await resolveReview(q, `classify:${r.id}`);
          }
        }
      }
    }
    return { ruleProposal, similar };
  });
}

export async function createRuleFromTxn(ctx: AppContext, txnId: string, categoryId: string, actor: Actor, extra: { direction?: 'debit' | 'credit'; accountOnly?: boolean } = {}): Promise<string> {
  return ctx.db.tx(async (q) => {
    const t = await ownTxn(ctx, q, txnId);
    await ownCategory(ctx, q, categoryId);
    const sig = ctx.cipher.decrypt(t.signature_enc as string | null);
    if (!sig) throw new UserError('generic', 'לתנועה הזו אין שם עסק ייחודי (שם גנרי) – אי אפשר ליצור כלל לפי שם');
    const conditions = { signature: { op: 'exact', value: sig }, ...(extra.direction ? { direction: extra.direction } : {}), ...(extra.accountOnly ? { accountIds: [t.account_id] } : {}) };
    const id = (await q.query<{ id: string }>(`INSERT INTO rules(user_id, name, conditions, category_id, source) VALUES ($1,$2,$3,$4,'learned') RETURNING id`, [ctx.userId, sig, JSON.stringify(conditions), categoryId])).rows[0]!.id;
    await audit(q, ctx.userId, { actor, action: 'create', entity: 'rule', entityId: id, after: { conditions, categoryId } });
    return id;
  });
}

const EDITABLE = {
  is_excluded: 'boolean', excluded_reason: 'text', is_flagged: 'boolean', is_reviewed: 'boolean', effective_date: 'date', trip_id: 'uuid', tx_kind: 'kind',
} as const;

export async function updateTxnFields(ctx: AppContext, txnId: string, patch: Partial<Record<keyof typeof EDITABLE | 'user_description', unknown>>, actor: Actor): Promise<void> {
  await ctx.db.tx(async (q) => {
    const t = await ownTxn(ctx, q, txnId);
    const sets: string[] = [];
    const vals: unknown[] = [txnId];
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'user_description') {
        vals.push(ctx.cipher.encrypt(v === null ? null : String(v)));
        sets.push(`user_description_enc=$${vals.length}`);
        before.user_description_enc = t.user_description_enc;
        after.user_description = v;
        continue;
      }
      const type = EDITABLE[k as keyof typeof EDITABLE];
      if (!type) throw new UserError('bad_field', `שדה לא ניתן לעריכה: ${k}`);
      if (type === 'kind' && !TX_KINDS.includes(v as TxKind)) throw new UserError('bad_kind', 'סוג תנועה לא חוקי');
      if (type === 'date' && v !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new UserError('bad_date', 'תאריך לא תקין');
      vals.push(v);
      sets.push(`${k}=$${vals.length}`);
      if (k === 'tx_kind') sets.push(`tx_kind_source='manual'`);
      before[k] = t[k];
      after[k] = v;
    }
    if (!sets.length) return;
    await q.query(`UPDATE transactions SET ${sets.join(', ')}, updated_at=now() WHERE id=$1`, vals);
    // Taking a transaction out of a trip here is remembered, like in the trip screen.
    if ('trip_id' in patch && patch.trip_id !== t.trip_id) {
      if (t.trip_id) await q.query('INSERT INTO trip_exclusions(trip_id, txn_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [t.trip_id, txnId]);
      if (patch.trip_id) await q.query('DELETE FROM trip_exclusions WHERE trip_id=$1 AND txn_id=$2', [patch.trip_id, txnId]);
    }
    // "Reviewed" answers the review queue's question about this transaction.
    if (patch.is_reviewed === true) await resolveReview(q, `classify:${txnId}`);
    await audit(q, ctx.userId, { actor, action: 'update', entity: 'transaction', entityId: txnId, before, after });
  });
}

export async function setSplits(ctx: AppContext, txnId: string, splits: { amount: number; categoryId: string | null; note?: string | null }[], actor: Actor): Promise<void> {
  await ctx.db.tx(async (q) => {
    const t = await ownTxn(ctx, q, txnId);
    const total = toAgorot(t.amount as string);
    const sum = splits.reduce((s, x) => s + toAgorot(x.amount), 0);
    if (splits.length && (Math.sign(sum) !== Math.sign(total) || Math.abs(sum) > Math.abs(total))) throw new UserError('bad_split', 'סכום החלקים חייב להיות באותו סימן ולא יותר מסכום התנועה');
    for (const s of splits) if (s.categoryId) await ownCategory(ctx, q, s.categoryId);
    const before = (await q.query('SELECT amount, category_id FROM transaction_splits WHERE txn_id=$1 ORDER BY sort', [txnId])).rows;
    await q.query('DELETE FROM transaction_splits WHERE txn_id=$1', [txnId]);
    let i = 0;
    for (const s of splits) await q.query('INSERT INTO transaction_splits(txn_id, amount, category_id, note_enc, sort) VALUES ($1,$2,$3,$4,$5)', [txnId, s.amount, s.categoryId, ctx.cipher.encrypt(s.note ?? null), i++]);
    await audit(q, ctx.userId, { actor, action: 'set_splits', entity: 'transaction', entityId: txnId, before: { splits: before }, after: { splits: splits.map((s) => ({ amount: s.amount, category_id: s.categoryId })) } });
  });
}

/** Custom amortization: any months, any amounts, must add up exactly to the transaction. */
export async function setAmortization(ctx: AppContext, txnId: string, entries: { month: string; amount: number }[] | null, actor: Actor): Promise<void> {
  await ctx.db.tx(async (q) => {
    const t = await ownTxn(ctx, q, txnId);
    if (entries) {
      if (entries.some((e) => !/^\d{4}-\d{2}$/.test(e.month))) throw new UserError('bad_month', 'חודש לא תקין (YYYY-MM)');
      if (new Set(entries.map((e) => e.month)).size !== entries.length) throw new UserError('dup_month', 'חודש מופיע פעמיים');
      const sum = entries.reduce((s, e) => s + toAgorot(e.amount), 0);
      if (sum !== toAgorot(t.amount as string)) throw new UserError('bad_sum', `סכום הפריסה (${sum / 100}) חייב להיות שווה לסכום התנועה (${t.amount})`);
    }
    const before = (await q.query('SELECT entries FROM amortization_schedules WHERE txn_id=$1', [txnId])).rows[0] ?? null;
    if (entries) await q.query('INSERT INTO amortization_schedules(txn_id, entries) VALUES ($1,$2) ON CONFLICT (txn_id) DO UPDATE SET entries=EXCLUDED.entries', [txnId, JSON.stringify(entries)]);
    else await q.query('DELETE FROM amortization_schedules WHERE txn_id=$1', [txnId]);
    await audit(q, ctx.userId, { actor, action: 'set_amortization', entity: 'transaction', entityId: txnId, before, after: { entries } });
  });
}

export async function addNote(ctx: AppContext, txnId: string, body: string, actor: Actor): Promise<string> {
  return ctx.db.tx(async (q) => {
    await ownTxn(ctx, q, txnId);
    const id = (await q.query<{ id: string }>('INSERT INTO notes(txn_id, body_enc) VALUES ($1,$2) RETURNING id', [txnId, ctx.cipher.encrypt(body)])).rows[0]!.id;
    await audit(q, ctx.userId, { actor, action: 'add_note', entity: 'note', entityId: id, after: { txnId } });
    return id;
  });
}

export async function voidTxn(ctx: AppContext, txnId: string, reason: string, actor: Actor): Promise<void> {
  await ctx.db.tx(async (q) => {
    const t = await ownTxn(ctx, q, txnId);
    await q.query(`UPDATE transactions SET status='voided', voided_at=now(), void_reason=$2, updated_at=now() WHERE id=$1`, [txnId, reason]);
    await audit(q, ctx.userId, { actor, action: 'void', entity: 'transaction', entityId: txnId, before: { status: t.status, voided_at: null, void_reason: null }, after: { status: 'voided', reason } });
  });
}

// ── Links ─────────────────────────────────────────────────────────────────────────────

export async function decideLink(ctx: AppContext, linkId: string, decision: 'confirmed' | 'rejected', actor: Actor): Promise<void> {
  const affected: string[] = [];
  await ctx.db.tx(async (q) => {
    const l = (await q.query<{ status: string; a_id: string; b_id: string | null }>('SELECT l.status, l.a_id, l.b_id FROM transaction_links l JOIN transactions t ON t.id=l.a_id JOIN accounts a ON a.id=t.account_id WHERE l.id=$1 AND a.user_id=$2', [linkId, ctx.userId])).rows[0];
    if (!l) throw new UserError('not_found', 'קישור לא נמצא');
    await q.query('UPDATE transaction_links SET status=$2, decided_at=now() WHERE id=$1', [linkId, decision]);
    await audit(q, ctx.userId, { actor, action: `link_${decision}`, entity: 'link', entityId: linkId, before: { status: l.status }, after: { status: decision } });
    affected.push(l.a_id, ...(l.b_id ? [l.b_id] : []));
  });
  // Kinds and categories can depend on the link (a card credit in the bank is only "not counted" while paired).
  await processTransactions(ctx, affected, actor);
}

export async function createManualLink(ctx: AppContext, type: LinkType, aId: string, bId: string, actor: Actor, note?: string): Promise<string> {
  if (!LINK_TYPES.includes(type)) throw new UserError('bad_type', 'סוג קישור לא חוקי');
  return ctx.db.tx(async (q) => {
    await ownTxn(ctx, q, aId);
    await ownTxn(ctx, q, bId);
    if (aId === bId) throw new UserError('self', 'אי אפשר לקשר תנועה לעצמה');
    const id = (await q.query<{ id: string }>(
      `INSERT INTO transaction_links(type, a_id, b_id, source, confidence, status, reason, decided_at) VALUES ($1,$2,$3,'manual',1,'confirmed',$4, now())
       ON CONFLICT DO NOTHING RETURNING id`, [type, aId, bId, JSON.stringify({ explanation: 'קושר ידנית', note: note ?? null })])).rows[0]?.id;
    if (!id) throw new UserError('exists', 'הקישור כבר קיים');
    await audit(q, ctx.userId, { actor, action: 'create_link', entity: 'link', entityId: id, before: null, after: { type, aId, bId } });
    return id;
  });
}

/** Resolve a "which one?" review item by choosing one of its candidates (or none). */
export async function resolveLinkChoice(ctx: AppContext, reviewId: string, choiceIndex: number | null, actor: Actor): Promise<void> {
  const item = (await ctx.db.query<{ data: { type: LinkType; alternatives: { bId?: string; statementKeys?: string[]; score: number }[] }; txn_id: string; dedupe_key: string }>(
    `SELECT data, txn_id, dedupe_key FROM review_items WHERE id=$1 AND user_id=$2 AND kind='link_choice' AND status='open'`, [reviewId, ctx.userId])).rows[0];
  if (!item) throw new UserError('not_found', 'פריט לא נמצא');
  await ctx.db.tx(async (q) => {
    if (choiceIndex !== null) {
      const c = item.data.alternatives[choiceIndex];
      if (!c) throw new UserError('bad_choice', 'בחירה לא חוקית');
      if (c.bId) {
        const id = (await q.query<{ id: string }>(
          `INSERT INTO transaction_links(type, a_id, b_id, source, confidence, status, reason, decided_at) VALUES ($1,$2,$3,'manual',$4,'confirmed',$5, now()) ON CONFLICT DO NOTHING RETURNING id`,
          [item.data.type, item.txn_id, c.bId, c.score, JSON.stringify({ explanation: 'נבחר ידנית מתוך כמה מועמדים', ...item.data })])).rows[0]?.id;
        if (id) await audit(q, ctx.userId, { actor, action: 'choose_link', entity: 'link', entityId: id, before: null, after: { bId: c.bId } });
      }
      for (const key of c.statementKeys ?? []) {
        const [cardId, chargeDate] = key.split('|');
        const st = (await q.query<{ id: string }>('SELECT id FROM card_statements WHERE card_account_id=$1 AND charge_date=$2', [cardId, chargeDate])).rows[0];
        if (!st) continue;
        const id = (await q.query<{ id: string }>(
          `INSERT INTO transaction_links(type, a_id, statement_id, source, confidence, status, reason, decided_at) VALUES ($1,$2,$3,'manual',$4,'confirmed',$5, now()) ON CONFLICT DO NOTHING RETURNING id`,
          [item.data.type, item.txn_id, st.id, c.score, JSON.stringify({ explanation: 'נבחר ידנית מתוך כמה מועמדים', ...item.data })])).rows[0]?.id;
        if (id) await audit(q, ctx.userId, { actor, action: 'choose_link', entity: 'link', entityId: id, before: null, after: { statement: st.id } });
      }
    }
    await q.query(`UPDATE review_items SET status=$2, resolved_at=now() WHERE id=$1`, [reviewId, choiceIndex === null ? 'dismissed' : 'resolved']);
  });
}

// ── Reclassification with preview + undo (plan §10.8) ─────────────────────────────────

export interface ReclassifyChange {
  txnId: string;
  from: string | null;
  to: string;
  stage: string;
  month: string;
  amount: number;
  fromBehavior: string | null;
  toBehavior: string | null;
}

export interface ReclassifyPreview {
  total: number;
  changes: ReclassifyChange[];
  grouped: { from: string | null; to: string; count: number; amount: number }[];
  monthlyImpact: { month: string; incomeBefore: number; incomeAfter: number; expenseBefore: number; expenseAfter: number; warning: boolean }[];
  token: string;
}

async function computeReclassify(ctx: AppContext, q: Q, scope: 'all' | 'unreviewed' | string[]): Promise<{ preview: ReclassifyPreview; results: Map<string, { t: TxnForAnalysis; r: ClassifyResult }> }> {
  const settings = await loadSettings(q, ctx.userId);
  const cat = await loadCatalogs(q, ctx.userId);
  let txns = await loadTxnsForAnalysis(ctx, q, Array.isArray(scope) ? scope : 'all');
  if (scope === 'unreviewed') {
    const rev = new Set((await q.query<{ id: string }>('SELECT t.id FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND t.is_reviewed', [ctx.userId])).rows.map((r) => r.id));
    txns = txns.filter((t) => !rev.has(t.id));
  }
  const history = await loadHistory(ctx, q);
  const cctx = classifyContext(cat, history, settings, ctx.now());
  const results = new Map<string, { t: TxnForAnalysis; r: ClassifyResult }>();
  const changes: ReclassifyChange[] = [];
  // Refunds last, so they see the NEW category of the purchases at the same business.
  for (const t of [...txns].sort((a, b) => Number(a.kind === 'refund') - Number(b.kind === 'refund'))) {
    if (t.categorySource === 'manual') continue;
    const acc = cat.accounts.get(t.accountId);
    if (!acc) continue;
    // Never "learn" from itself: drop this txn from its own history entry
    const purchases = t.kind === 'refund' && t.amount > 0
      ? (await siblingPurchases(q, t.id)).map((p) => { const n = results.get(p.id); return n ? { ...p, categoryId: n.r.categoryId } : p; })
      : null;
    const a = analyzeTxn({ ...t, accountKind: acc.kind, kindOverride: t.kind, current: { categoryId: t.categoryId, source: t.categorySource }, recurringCategoryId: t.recurringCategoryId, purchases }, cat.lexicon, cctx);
    results.set(t.id, { t, r: a.result });
    if (a.result.categoryId !== t.categoryId) {
      changes.push({
        txnId: t.id, from: t.categoryId, to: a.result.categoryId, stage: a.result.stage, month: financialMonthKey(t.txnDate, settings.general.monthStartDay), amount: t.amount,
        fromBehavior: t.categoryId ? cat.categories.get(t.categoryId)?.behavior ?? null : null, toBehavior: cat.categories.get(a.result.categoryId)?.behavior ?? null,
      });
    }
  }
  const grouped = new Map<string, { from: string | null; to: string; count: number; amount: number }>();
  for (const c of changes) {
    const k = `${c.from}|${c.to}`;
    const g = grouped.get(k) ?? { from: c.from, to: c.to, count: 0, amount: 0 };
    g.count++;
    g.amount += c.amount;
    grouped.set(k, g);
  }
  // Monthly impact on income/expense totals (behavior changes only).
  const months = new Map<string, { incomeBefore: number; incomeAfter: number; expenseBefore: number; expenseAfter: number }>();
  const ledger = (await q.query<{ month_key: string; bucket: string; s: string }>(`SELECT month_key, bucket, sum(amount_ils)::text AS s FROM ledger_entries WHERE user_id=$1 GROUP BY 1,2`, [ctx.userId])).rows;
  for (const l of ledger) {
    const m = months.get(l.month_key) ?? { incomeBefore: 0, incomeAfter: 0, expenseBefore: 0, expenseAfter: 0 };
    if (l.bucket === 'income') { m.incomeBefore += toAgorot(l.s); m.incomeAfter += toAgorot(l.s); }
    if (l.bucket === 'expense') { m.expenseBefore += toAgorot(l.s); m.expenseAfter += toAgorot(l.s); }
    months.set(l.month_key, m);
  }
  for (const c of changes) {
    if (c.fromBehavior === c.toBehavior) continue;
    const m = months.get(c.month) ?? { incomeBefore: 0, incomeAfter: 0, expenseBefore: 0, expenseAfter: 0 };
    if (c.fromBehavior === 'income') m.incomeAfter -= c.amount;
    if (c.fromBehavior === 'expense') m.expenseAfter -= c.amount;
    if (c.toBehavior === 'income') m.incomeAfter += c.amount;
    if (c.toBehavior === 'expense') m.expenseAfter += c.amount;
    months.set(c.month, m);
  }
  const monthlyImpact = [...months.entries()].sort().map(([month, m]) => ({
    month, ...m,
    warning: (m.incomeBefore !== 0 && Math.abs(m.incomeAfter - m.incomeBefore) / Math.abs(m.incomeBefore) > 0.2) || (m.expenseBefore !== 0 && Math.abs(m.expenseAfter - m.expenseBefore) / Math.abs(m.expenseBefore) > 0.2),
  }));
  const token = crypto.createHash('sha256').update(JSON.stringify(changes.map((c) => [c.txnId, c.to]))).digest('hex').slice(0, 20);
  return { preview: { total: results.size, changes, grouped: [...grouped.values()].sort((a, b) => b.count - a.count), monthlyImpact, token }, results };
}

export async function reclassifyPreview(ctx: AppContext, scope: 'all' | 'unreviewed' | string[]): Promise<ReclassifyPreview> {
  return ctx.db.tx(async (q) => (await computeReclassify(ctx, q, scope)).preview);
}

export async function reclassifyApply(ctx: AppContext, scope: 'all' | 'unreviewed' | string[], token: string, actor: Actor): Promise<{ batchId: string; changed: number }> {
  return ctx.db.tx(async (q) => {
    const { preview, results } = await computeReclassify(ctx, q, scope);
    if (preview.token !== token) throw new UserError('stale_preview', 'התוצאה השתנתה מאז התצוגה המקדימה – הצג שוב');
    const batchId = await startBatch(q, ctx.userId, 'reclassify', `סיווג מחדש: ${preview.changes.length} שינויים`);
    let changed = 0;
    for (const c of preview.changes) {
      const x = results.get(c.txnId)!;
      if (await saveClassification(ctx, q, x.t, x.r, actor, batchId)) changed++;
    }
    // Same category as before: still store the new score and explanation (otherwise old, inflated confidence stays).
    const moved = new Set(preview.changes.map((c) => c.txnId));
    const approved = new Set((await q.query<{ id: string }>('SELECT t.id FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND t.is_reviewed', [ctx.userId])).rows.map((r) => r.id));
    for (const [id, x] of results) if (!moved.has(id) && !approved.has(id) && x.r.stage !== 'manual') await saveClassification(ctx, q, x.t, x.r, actor, batchId);
    await q.query('UPDATE change_batches SET stats=$2 WHERE id=$1', [batchId, JSON.stringify({ changed, grouped: preview.grouped.slice(0, 50) })]);
    return { batchId, changed };
  });
}
