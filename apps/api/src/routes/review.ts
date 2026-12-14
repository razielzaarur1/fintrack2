/** Review queue ("which one?", low confidence, pending matches) and findings (checks + AI audit). */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { aiFullScan, aiScanStatus, audit, rebuildLedger, resolveLinkChoice, setCategory, UserError, voidTxn } from '@fintrack/app';
import type { ApiDeps } from '../deps.ts';
import { h, parse } from '../http.ts';

const Id = z.object({ id: z.string().uuid() });

export async function reviewRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  app.get('/api/review', h(async (req) => {
    const { kind } = parse(z.object({ kind: z.string().optional() }), req.query);
    const rows = (await ctx.db.query<Record<string, unknown>>(
      `SELECT r.id, r.kind, r.txn_id, r.data, r.created_at, t.txn_date, t.amount, t.merchant_enc
       FROM review_items r LEFT JOIN transactions t ON t.id = r.txn_id
       WHERE r.user_id=$1 AND r.status='open' ${kind ? 'AND r.kind=$2' : ''} ORDER BY r.created_at DESC LIMIT 500`, kind ? [ctx.userId, kind] : [ctx.userId])).rows;
    const counts = (await ctx.db.query<{ kind: string; n: number }>(`SELECT kind, count(*)::int AS n FROM review_items WHERE user_id=$1 AND status='open' GROUP BY kind`, [ctx.userId])).rows;
    return {
      counts: Object.fromEntries(counts.map((c) => [c.kind, c.n])),
      items: rows.map((r) => ({ id: r.id, kind: r.kind, txnId: r.txn_id, data: r.data, createdAt: r.created_at, date: r.txn_date, amount: r.amount === null ? null : Number(r.amount), merchant: ctx.cipher.decrypt((r.merchant_enc as string) ?? null) })),
    };
  }));

  app.post('/api/review/:id/link-choice', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { choice } = parse(z.object({ choice: z.number().int().min(0).nullable() }), req.body);
    await resolveLinkChoice(ctx, id, choice, 'web');
    await rebuildLedger(ctx);
    return { ok: true };
  }));

  app.post('/api/review/:id/dismiss', h(async (req) => {
    const { id } = parse(Id, req.params);
    await ctx.db.query(`UPDATE review_items SET status='dismissed', resolved_at=now() WHERE id=$1 AND user_id=$2`, [id, ctx.userId]);
    return { ok: true };
  }));

  /** Answer the "does the bank balance include the overdraft limit?" question. */
  app.post('/api/review/:id/balance-limit', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { includes } = parse(z.object({ includes: z.boolean() }), req.body);
    const r = (await ctx.db.query<{ data: { accountId: string } }>(`SELECT data FROM review_items WHERE id=$1 AND user_id=$2 AND kind='balance_limit'`, [id, ctx.userId])).rows[0];
    if (!r) throw new UserError('not_found', 'לא נמצא');
    await ctx.db.query('UPDATE accounts SET scraped_balance_includes_limit=$2 WHERE id=$1', [r.data.accountId, includes]);
    const { realBalanceForAccount } = await import('@fintrack/app');
    await realBalanceForAccount(ctx, r.data.accountId);
    await ctx.db.query(`UPDATE review_items SET status='resolved', resolved_at=now() WHERE id=$1`, [id]);
    return { ok: true };
  }));

  // ── full-history AI scan (started from settings; results are reviewed here) ─────────────
  app.get('/api/ai/scan', h(async () => {
    const counts = Object.fromEntries((await ctx.db.query<{ kind: string; n: string }>(`SELECT kind, count(*)::text AS n FROM ai_scan_results WHERE user_id=$1 AND status='open' GROUP BY kind`, [ctx.userId])).rows.map((r) => [r.kind, Number(r.n)]));
    return { status: await aiScanStatus(ctx), open: counts };
  }));

  app.post('/api/ai/scan', h(async (req) => {
    const b = parse(z.object({ monthsBack: z.number().int().min(1).max(240).nullable().default(null), resume: z.boolean().default(false) }), req.body ?? {});
    const st = await aiScanStatus(ctx);
    if (st?.state === 'running' && Date.now() - new Date(st.startedAt).getTime() < 2 * 3600_000) throw new UserError('scan_running', 'סריקה כבר רצה – אפשר לעקוב אחרי ההתקדמות כאן');
    // Runs in the background (the API has internet egress); progress is polled from GET /api/ai/scan.
    void aiFullScan(ctx, { monthsBack: b.monthsBack, resume: b.resume }).catch((e) => ctx.log.warn({ err: (e as Error).message }, 'ai full scan failed'));
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'ai_full_scan', entity: 'ai', entityId: null, after: b });
    return { started: true };
  }));

  app.get('/api/ai/scan/results', h(async (req) => {
    const { kind } = parse(z.object({ kind: z.string().max(40) }), req.query);
    const rows = (await ctx.db.query<Record<string, unknown>>(
      `SELECT r.id, r.txn_id, r.kind, r.before_category, r.before_source, r.before_conf::float8 AS before_conf, r.after_category, r.after_conf::float8 AS after_conf, r.ai_top, r.ai_p::float8 AS ai_p,
              t.txn_date::text AS date, t.amount::float8 AS amount, t.merchant_enc, t.user_description_enc, t.category_id AS current_category, o.candidates, o.reason
       FROM ai_scan_results r JOIN transactions t ON t.id=r.txn_id LEFT JOIN ai_opinions o ON o.txn_id=r.txn_id
       WHERE r.user_id=$1 AND r.status='open' AND r.kind=$2 ORDER BY abs(t.amount) DESC LIMIT 500`, [ctx.userId, kind])).rows;
    return rows.map((r) => ({ ...r, merchant: ctx.cipher.decrypt(r.user_description_enc as string | null) ?? ctx.cipher.decrypt(r.merchant_enc as string | null), merchant_enc: undefined, user_description_enc: undefined }));
  }));

  /** accept_ai = set Gemini's top choice as YOUR classification; revert = go back to the category before the scan; keep = leave as is. */
  app.post('/api/ai/scan/results/:id', h(async (req) => {
    const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
    const { action } = parse(z.object({ action: z.enum(['accept_ai', 'revert', 'keep']) }), req.body);
    const r = (await ctx.db.query<{ txn_id: string; ai_top: string | null; before_category: string | null }>(`SELECT txn_id, ai_top, before_category FROM ai_scan_results WHERE id=$1 AND user_id=$2 AND status='open'`, [id, ctx.userId])).rows[0];
    if (!r) throw new UserError('not_found', 'לא נמצא');
    if (action === 'accept_ai') { if (!r.ai_top) throw new UserError('no_ai', 'אין הצעת AI'); await setCategory(ctx, r.txn_id, r.ai_top, 'web'); }
    if (action === 'revert') { if (!r.before_category) throw new UserError('no_before', 'אין קטגוריה קודמת'); await setCategory(ctx, r.txn_id, r.before_category, 'web'); }
    await ctx.db.query(`UPDATE ai_scan_results SET status=$2 WHERE id=$1`, [id, { accept_ai: 'accepted', revert: 'reverted', keep: 'kept' }[action]]);
    if (action !== 'keep') await rebuildLedger(ctx);
    return { ok: true };
  }));

  app.get('/api/findings', h(async (req) => {
    const { status } = parse(z.object({ status: z.enum(['open', 'accepted', 'rejected', 'muted', 'resolved', 'all']).default('open') }), req.query);
    const rows = (await ctx.db.query<Record<string, unknown>>(
      `SELECT id, check_key, severity, title, body_enc, txn_ids, data, suggestion, source, status, created_at FROM findings WHERE user_id=$1 ${status === 'all' ? '' : 'AND status=$2'} ORDER BY created_at DESC LIMIT 500`,
      status === 'all' ? [ctx.userId] : [ctx.userId, status])).rows;
    return rows.map((r) => ({ ...r, body: r.body_enc ? ctx.cipher.decrypt(r.body_enc as string) : (r.data as { body?: string })?.body ?? null, body_enc: undefined }));
  }));

  /** Accept = apply the suggestion (if any). Reject/mute are remembered so the same finding never returns. */
  app.post('/api/findings/:id/:decision', h(async (req) => {
    const { id, decision } = parse(z.object({ id: z.string().uuid(), decision: z.enum(['accept', 'reject', 'mute', 'resolve', 'reopen']) }), req.params);
    const f = (await ctx.db.query<{ suggestion: { action: string; payload?: Record<string, unknown> } | null; txn_ids: string[] }>('SELECT suggestion, txn_ids FROM findings WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
    if (!f) throw new UserError('not_found', 'לא נמצא');
    // Undo a decision: the finding goes back to the open list (changes a suggestion applied stay – undo those per transaction).
    if (decision === 'reopen') {
      await ctx.db.query(`UPDATE findings SET status='open', decided_at=NULL WHERE id=$1`, [id]);
      await audit(ctx.db, ctx.userId, { actor: 'web', action: 'finding_reopen', entity: 'finding', entityId: id });
      return { ok: true };
    }
    if (decision === 'accept' && f.suggestion) {
      for (const t of f.txn_ids) {
        if (f.suggestion.action === 'set_category' && f.suggestion.payload?.categoryId) await setCategory(ctx, t, String(f.suggestion.payload.categoryId), 'web');
        if (f.suggestion.action === 'void') await voidTxn(ctx, t, 'finding', 'web');
        if (f.suggestion.action === 'fix_amount' && f.suggestion.payload?.amount !== undefined) {
          const before = (await ctx.db.query<{ amount: string }>('SELECT amount FROM transactions WHERE id=$1', [t])).rows[0];
          await ctx.db.query('UPDATE transactions SET amount=$2 WHERE id=$1', [t, Number(f.suggestion.payload.amount) / 100]);
          await audit(ctx.db, ctx.userId, { actor: 'web', action: 'fix_amount', entity: 'transaction', entityId: t, before: { amount: before?.amount }, after: { amount: Number(f.suggestion.payload.amount) / 100 } });
        }
      }
      await rebuildLedger(ctx);
    }
    const status = { accept: 'accepted', reject: 'rejected', mute: 'muted', resolve: 'resolved' }[decision];
    await ctx.db.query('UPDATE findings SET status=$2, decided_at=now() WHERE id=$1', [id, status]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: `finding_${decision}`, entity: 'finding', entityId: id });
    return { ok: true };
  }));
}
