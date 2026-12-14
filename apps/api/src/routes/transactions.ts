/** Transactions: list/search, detail with explanations, edits, splits, amortization, links, bulk, manual, CSV. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  addManualRows, addNote, afterDataChange, audit, createManualLink, createRuleFromTxn, decideLink, getTxnDetail, rebuildLedger, setAmortization, setCategory, setSplits,
  resolveReview, startBatch, updateTxnFields, UserError, voidTxn, type AppContext,
} from '@fintrack/app';
import { cmpForm, toAgorot } from '@fintrack/core';
import { LINK_TYPES, TX_KINDS } from '@fintrack/contracts';
import type { ApiDeps } from '../deps.ts';
import { ConfirmBody, h, parse, requireConfirm } from '../http.ts';

const Id = z.object({ id: z.string().uuid() });
const csv = z.string().optional().transform((s) => (s ? s.split(',').filter(Boolean) : []));
const boolQ = z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true'));

const ListQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Financial month exactly as the statistics count it (ledger month: effective date, refunds, amortization). */
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  accounts: csv, categories: csv, kinds: csv,
  /** Exact transaction ids (a finding's or a review group's transactions). */
  ids: csv,
  categoryTree: boolQ,
  status: z.enum(['pending', 'posted', 'voided', 'active']).optional().default('active'),
  q: z.string().max(100).optional(),
  min: z.coerce.number().optional(), max: z.coerce.number().optional(),
  direction: z.enum(['debit', 'credit']).optional(),
  unreviewed: boolQ, needsReview: boolQ, flagged: boolQ, excluded: boolQ, installments: boolQ, foreign: boolQ, uncategorized: boolQ,
  trip: z.string().uuid().optional(), recurring: z.string().uuid().optional(), statement: z.string().uuid().optional(),
  similarTo: z.string().uuid().optional(),
  sort: z.enum(['date_desc', 'date_asc', 'amount_desc', 'amount_asc']).default('date_desc'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(5000).default(100),
});

async function descendants(ctx: AppContext, ids: string[]): Promise<string[]> {
  const all = (await ctx.db.query<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM categories WHERE user_id=$1', [ctx.userId])).rows;
  const out = [...ids];
  for (let i = 0; i < out.length; i++) for (const c of all) if (c.parent_id === out[i]) out.push(c.id);
  return out;
}

export async function listTransactions(ctx: AppContext, raw: unknown, opts: { all?: boolean } = {}) {
  const f = parse(ListQuery, raw);
  const where: string[] = ['a.user_id = $1'];
  const v: unknown[] = [ctx.userId];
  const add = (sql: string, val: unknown) => { v.push(val); where.push(sql.replace('?', `$${v.length}`)); };
  if (f.status === 'active') where.push(`t.status <> 'voided'`); else add('t.status = ?', f.status);
  if (f.from) add('t.txn_date >= ?', f.from);
  if (f.to) add('t.txn_date <= ?', f.to);
  if (f.month) add('EXISTS (SELECT 1 FROM ledger_entries le WHERE le.txn_id = t.id AND le.month_key = ?)', f.month);
  if (f.ids.length) add('t.id = ANY(?::uuid[])', f.ids.filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 2000));
  if (f.accounts.length) add('t.account_id = ANY(?::uuid[])', f.accounts);
  if (f.categories.length) add('t.category_id = ANY(?::uuid[])', f.categoryTree === false ? f.categories : await descendants(ctx, f.categories));
  if (f.kinds.length) add('t.tx_kind = ANY(?::text[])', f.kinds.filter((k) => (TX_KINDS as readonly string[]).includes(k)));
  if (f.min !== undefined) add('abs(t.amount) >= ?', f.min);
  if (f.max !== undefined) add('abs(t.amount) <= ?', f.max);
  if (f.direction) where.push(f.direction === 'debit' ? 't.amount < 0' : 't.amount > 0');
  if (f.unreviewed) where.push('t.is_reviewed = false');
  // The ones that carry the "לבדיקה" mark.
  if (f.needsReview) where.push(`EXISTS (SELECT 1 FROM review_items ri WHERE ri.txn_id=t.id AND ri.status='open')`);
  if (f.flagged) where.push('t.is_flagged = true');
  if (f.excluded !== undefined) where.push(`t.is_excluded = ${f.excluded ? 'true' : 'false'}`);
  if (f.installments) where.push('t.installment_total > 1');
  if (f.foreign) where.push(`t.original_currency IS NOT NULL AND t.original_currency <> 'ILS'`);
  if (f.uncategorized) where.push(`(t.category_id IS NULL OR t.category_source = 'default')`);
  if (f.trip) add('t.trip_id = ?', f.trip);
  if (f.recurring) add('t.recurring_id = ?', f.recurring);
  if (f.statement) add('t.statement_id = ?', f.statement);
  if (f.similarTo) {
    // Same normalized merchant (blind index) – generic names have no signature, so they never match.
    add('t.merchant_signature IS NOT NULL AND t.merchant_signature = (SELECT merchant_signature FROM transactions WHERE id = ?)', f.similarTo);
    add('t.id <> ?', f.similarTo);
  }
  const order = { date_desc: 't.txn_date DESC, t.created_at DESC', date_asc: 't.txn_date ASC', amount_desc: 'abs(t.amount) DESC', amount_asc: 'abs(t.amount) ASC' }[f.sort];
  const rows = (await ctx.db.query<Record<string, unknown>>(
    `SELECT t.id, t.account_id, a.display_name AS account_name, a.kind AS account_kind, t.txn_date, t.posted_date, t.amount, t.currency, t.original_amount, t.original_currency, t.fx_spread_pct,
            t.status, t.tx_kind, t.category_id, t.category_source, t.category_confidence, t.is_reviewed, t.is_flagged, t.is_excluded, t.installment_number, t.installment_total,
            t.trip_id, t.recurring_id, t.merchant_enc, t.description_enc, t.memo_enc, t.user_description_enc,
            (SELECT count(*) FROM notes n WHERE n.txn_id=t.id)::int AS notes, (SELECT count(*) FROM transaction_links l WHERE (l.a_id=t.id OR l.b_id=t.id) AND l.status='confirmed')::int AS links,
            (SELECT count(*) FROM transaction_splits s WHERE s.txn_id=t.id)::int AS splits, (SELECT count(*) FROM receipts r WHERE r.txn_id=t.id)::int AS receipts,
            EXISTS (SELECT 1 FROM review_items ri WHERE ri.txn_id=t.id AND ri.status='open') AS needs_review
     FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 20000`, v)).rows;
  const dec = (x: unknown) => ctx.cipher.decrypt((x as string) ?? null);
  let items = rows.map((r) => ({
    id: r.id as string, accountId: r.account_id, accountName: r.account_name, accountKind: r.account_kind, date: r.txn_date, postedDate: r.posted_date,
    amount: Number(r.amount), currency: String(r.currency).trim(), originalAmount: r.original_amount === null ? null : Number(r.original_amount), originalCurrency: r.original_currency,
    fxSpreadPct: r.fx_spread_pct === null ? null : Number(r.fx_spread_pct), status: r.status, kind: r.tx_kind, categoryId: r.category_id, categorySource: r.category_source,
    confidence: r.category_confidence === null ? null : Number(r.category_confidence), isReviewed: r.is_reviewed, isFlagged: r.is_flagged, isExcluded: r.is_excluded,
    installment: r.installment_total ? { number: r.installment_number, total: r.installment_total } : null, tripId: r.trip_id, recurringId: r.recurring_id,
    merchant: dec(r.merchant_enc), description: dec(r.description_enc), memo: dec(r.memo_enc), userDescription: dec(r.user_description_enc),
    notes: r.notes, links: r.links, splits: r.splits, receipts: r.receipts, needsReview: r.needs_review,
  }));
  if (f.q) {
    const needle = cmpForm(f.q);
    const asNum = Number(f.q.replace(/[,₪\s]/g, ''));
    items = items.filter((t) => [t.merchant, t.description, t.memo, t.userDescription].some((s) => s && cmpForm(s).includes(needle)) || (Number.isFinite(asNum) && Math.abs(t.amount) === Math.abs(asNum)));
  }
  const total = items.length;
  const sum = items.reduce((s, t) => s + toAgorot(t.amount), 0) / 100;
  return { total, sum, page: f.page, items: opts.all ? items : items.slice((f.page - 1) * f.limit, f.page * f.limit) };
}

export async function transactionRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  app.get('/api/transactions', h(async (req) => listTransactions(ctx, req.query)));

  app.get('/api/transactions/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const d = await getTxnDetail(ctx, id, { includeRaw: true });
    if (!d) throw new UserError('not_found', 'לא נמצא');
    return d;
  }));

  app.patch('/api/transactions/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({
      isExcluded: z.boolean(), excludedReason: z.string().max(200).nullable(), isFlagged: z.boolean(), isReviewed: z.boolean(),
      effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), tripId: z.string().uuid().nullable(), kind: z.enum(TX_KINDS), userDescription: z.string().max(500).nullable(),
    }).partial(), req.body);
    const map: Record<string, string> = { isExcluded: 'is_excluded', excludedReason: 'excluded_reason', isFlagged: 'is_flagged', isReviewed: 'is_reviewed', effectiveDate: 'effective_date', tripId: 'trip_id', kind: 'tx_kind', userDescription: 'user_description' };
    await updateTxnFields(ctx, id, Object.fromEntries(Object.entries(b).map(([k, x]) => [map[k]!, x])), 'web');
    await rebuildLedger(ctx);
    return getTxnDetail(ctx, id);
  }));

  app.put('/api/transactions/:id/category', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ categoryId: z.string().uuid(), similar: z.enum(['preview', 'apply']).optional(), similarToken: z.string().optional() }), req.body);
    const r = await setCategory(ctx, id, b.categoryId, 'web', { similar: b.similar, similarToken: b.similarToken });
    await rebuildLedger(ctx);
    return r;
  }));

  app.post('/api/transactions/:id/rule', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ categoryId: z.string().uuid(), direction: z.enum(['debit', 'credit']).optional(), accountOnly: z.boolean().optional() }), req.body);
    return { ruleId: await createRuleFromTxn(ctx, id, b.categoryId, 'web', b) };
  }));

  app.put('/api/transactions/:id/splits', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ splits: z.array(z.object({ amount: z.number(), categoryId: z.string().uuid().nullable(), note: z.string().max(200).nullable().optional() })).max(50) }), req.body);
    await setSplits(ctx, id, b.splits, 'web');
    await rebuildLedger(ctx);
    return getTxnDetail(ctx, id);
  }));

  app.put('/api/transactions/:id/amortization', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ entries: z.array(z.object({ month: z.string(), amount: z.number() })).max(120).nullable() }), req.body);
    await setAmortization(ctx, id, b.entries, 'web');
    await rebuildLedger(ctx);
    return getTxnDetail(ctx, id);
  }));

  app.post('/api/transactions/:id/notes', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { body } = parse(z.object({ body: z.string().min(1).max(2000) }), req.body);
    return { id: await addNote(ctx, id, body, 'web') };
  }));

  app.delete('/api/notes/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    await ctx.db.query('DELETE FROM notes n USING transactions t, accounts a WHERE n.id=$1 AND t.id=n.txn_id AND a.id=t.account_id AND a.user_id=$2', [id, ctx.userId]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'delete', entity: 'note', entityId: id });
    return { ok: true };
  }));

  app.post('/api/links', h(async (req) => {
    const b = parse(z.object({ type: z.enum(LINK_TYPES), aId: z.string().uuid(), bId: z.string().uuid(), note: z.string().max(200).optional() }), req.body);
    const id = await createManualLink(ctx, b.type, b.aId, b.bId, 'web', b.note);
    await afterDataChange(ctx, [b.aId, b.bId]);
    return { id };
  }));

  app.patch('/api/links/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { decision } = parse(z.object({ decision: z.enum(['confirmed', 'rejected']) }), req.body);
    await decideLink(ctx, id, decision, 'web');
    const l = (await ctx.db.query<{ a_id: string; b_id: string | null }>('SELECT a_id, b_id FROM transaction_links WHERE id=$1', [id])).rows[0];
    await afterDataChange(ctx, [l!.a_id, ...(l!.b_id ? [l!.b_id] : [])]);
    return { ok: true };
  }));

  app.post('/api/transactions/:id/void', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { reason } = parse(z.object({ reason: z.string().min(1).max(200) }), req.body);
    await voidTxn(ctx, id, reason, 'web');
    await rebuildLedger(ctx);
    return { ok: true };
  }));

  app.delete('/api/transactions/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(ConfirmBody, req.body ?? {});
    await requireConfirm(ctx, 'hard_delete', { txnId: id }, b);
    const t = await getTxnDetail(ctx, id);
    if (!t) throw new UserError('not_found', 'לא נמצא');
    await ctx.db.query('DELETE FROM transactions WHERE id=$1', [id]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'hard_delete', entity: 'transaction', entityId: id, before: { date: t.txnDate, amount: t.amount } });
    await rebuildLedger(ctx);
    return { ok: true };
  }));

  app.post('/api/transactions', h(async (req) => {
    const b = parse(z.object({ accountId: z.string().uuid(), date: z.string(), amount: z.number(), description: z.string().min(1).max(200), memo: z.string().max(500).optional(), categoryId: z.string().uuid().optional() }), req.body);
    const r = await addManualRows(ctx, b.accountId, [b], 'web', 'manual');
    await afterDataChange(ctx, r.inserted);
    return r;
  }));

  app.post('/api/import/csv', h(async (req) => {
    const b = parse(z.object({ accountId: z.string().uuid(), rows: z.array(z.object({ date: z.string(), amount: z.number(), description: z.string().min(1).max(300), memo: z.string().max(500).nullable().optional() })).min(1).max(10000), preview: z.boolean().default(false) }), req.body);
    if (b.preview) {
      return { rows: b.rows.length, from: b.rows.map((r) => r.date).sort()[0], to: b.rows.map((r) => r.date).sort().at(-1), sum: b.rows.reduce((s, r) => s + toAgorot(r.amount), 0) / 100 };
    }
    const r = await addManualRows(ctx, b.accountId, b.rows, 'web', 'csv');
    await afterDataChange(ctx, r.inserted);
    return { inserted: r.inserted.length, duplicates: r.duplicates };
  }));

  /** Bulk edit with mandatory preview (the token binds apply to exactly the previewed ids). */
  app.post('/api/transactions/bulk', h(async (req) => {
    const b = parse(z.object({ ids: z.array(z.string().uuid()).min(1).max(5000), patch: z.object({ categoryId: z.string().uuid().optional(), isExcluded: z.boolean().optional(), isReviewed: z.boolean().optional(), tripId: z.string().uuid().nullable().optional() }), token: z.string().optional() }), req.body);
    const own = (await ctx.db.query<{ id: string }>('SELECT t.id FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND t.id = ANY($2::uuid[])', [ctx.userId, b.ids])).rows.map((r) => r.id).sort();
    const token = `${own.length}:${own[0]}:${own.at(-1)}:${JSON.stringify(b.patch)}`;
    if (b.token !== token) return { preview: true, count: own.length, token };
    const batch = await startBatch(ctx.db, ctx.userId, 'bulk', `עדכון מרובה של ${own.length} תנועות`);
    for (const id of own) {
      if (b.patch.categoryId) {
        const before = (await ctx.db.query<{ category_id: string | null; category_source: string }>('SELECT category_id, category_source FROM transactions WHERE id=$1', [id])).rows[0];
        await ctx.db.query(`UPDATE transactions SET category_id=$2, category_source='manual', is_reviewed=true WHERE id=$1`, [id, b.patch.categoryId]);
        await resolveReview(ctx.db, `classify:${id}`);
        await audit(ctx.db, ctx.userId, { actor: 'web', action: 'bulk_category', entity: 'transaction', entityId: id, before, after: { category_id: b.patch.categoryId, category_source: 'manual' }, batchId: batch });
      }
      const fields: Record<string, unknown> = {};
      if (b.patch.isExcluded !== undefined) fields.is_excluded = b.patch.isExcluded;
      if (b.patch.isReviewed !== undefined) fields.is_reviewed = b.patch.isReviewed;
      if (b.patch.tripId !== undefined) fields.trip_id = b.patch.tripId;
      if (Object.keys(fields).length) await updateTxnFields(ctx, id, fields, 'web');
    }
    await rebuildLedger(ctx);
    return { applied: own.length, batchId: batch };
  }));

  app.get('/api/transactions.csv', h(async (req, reply) => {
    const q = req.query as Record<string, string>;
    if (!q.from || !q.to) {
      await requireConfirm(ctx, 'full_export', {}, { confirmId: q.confirmId, confirmCode: q.confirmCode });
    }
    const all = (await listTransactions(ctx, q, { all: true })).items;
    const cats = new Map((await ctx.db.query<{ id: string; name: string }>('SELECT id, name FROM categories WHERE user_id=$1', [ctx.userId])).rows.map((c) => [c.id, c.name]));
    const esc = (s: unknown) => `"${String(s ?? '').replaceAll('"', '""')}"`;
    // Text cells starting with = + - @ TAB CR would run as a formula in Excel/Sheets (CSV injection).
    const txt = (s: unknown) => { const v = String(s ?? ''); return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v; };
    const lines = ['תאריך,תאריך חיוב,חשבון,בית עסק,תיאור,סכום,מטבע,סכום מקורי,מטבע מקורי,קטגוריה,סוג,סטטוס,תשלום,הערה'];
    for (const t of all) lines.push([t.date, t.postedDate, txt(t.accountName), txt(t.merchant), txt(t.description), t.amount, t.currency, t.originalAmount, t.originalCurrency, txt(t.categoryId ? cats.get(t.categoryId as string) : ''), t.kind, t.status, t.installment ? `${t.installment.number}/${t.installment.total}` : '', txt(t.userDescription)].map(esc).join(','));
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'export_csv', entity: 'transaction', after: { rows: all.length, from: q.from ?? null, to: q.to ?? null } });
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="fintrack.csv"');
    return '﻿' + lines.join('\n');
  }));
}
