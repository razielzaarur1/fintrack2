/** System status, audit log + undo, MCP log, reclassification, push subscriptions, danger zone. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, reclassifyApply, reclassifyPreview, rebuildLedger, undoAudit } from '@fintrack/app';
import type { ApiDeps } from '../deps.ts';
import { ConfirmBody, h, parse, requireConfirm } from '../http.ts';
import { pushKeys } from '../push.ts';

export async function systemRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  app.get('/api/system/status', h(async () => {
    const q = async <T>(sql: string, p: unknown[] = []) => (await ctx.db.query<T>(sql, p)).rows;
    return {
      logins: await q(`SELECT l.id, l.display_name, l.last_success_at, l.last_error_class, l.stopped_reason, l.otp_status, l.next_run_at,
                         EXTRACT(EPOCH FROM (now() - l.last_success_at))/3600 AS hours_since_success FROM account_logins l WHERE l.user_id=$1`, [ctx.userId]),
      jobs: await q(`SELECT DISTINCT ON (job) job, started_at, finished_at, status, details FROM job_runs ORDER BY job, started_at DESC`),
      openFindings: await q(`SELECT severity, count(*)::int AS n FROM findings WHERE user_id=$1 AND status='open' GROUP BY severity`, [ctx.userId]),
      review: await q(`SELECT kind, count(*)::int AS n FROM review_items WHERE user_id=$1 AND status='open' GROUP BY kind`, [ctx.userId]),
      ledgerInvariant: await q(`SELECT title, created_at, data FROM findings WHERE user_id=$1 AND check_key='ledger_invariant' AND status='open' ORDER BY created_at DESC LIMIT 1`, [ctx.userId]),
      aiCost30d: (await q<{ c: string | null }>(`SELECT sum(cost_usd)::text AS c FROM ai_usage WHERE ts > now() - interval '30 days'`))[0]?.c ?? '0',
      watchdog: await q(`SELECT ts, action, after FROM audit_log WHERE actor='system' AND entity='watchdog' ORDER BY id DESC LIMIT 20`),
      outboxFailures: await q(`SELECT type, error, attempts, created_at FROM notifications_outbox WHERE user_id=$1 AND sent_at IS NULL AND error IS NOT NULL ORDER BY created_at DESC LIMIT 20`, [ctx.userId]),
      keyProtection: process.env.KEY_PROTECTION ?? 'unknown',
    };
  }));

  app.get('/api/audit', h(async (req) => {
    const b = parse(z.object({ entity: z.string().optional(), entityId: z.string().optional(), actor: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100), before: z.coerce.number().int().optional() }), req.query);
    const where = ['user_id=$1'];
    const v: unknown[] = [ctx.userId];
    if (b.entity) { v.push(b.entity); where.push(`entity=$${v.length}`); }
    if (b.entityId) { v.push(b.entityId); where.push(`entity_id=$${v.length}`); }
    if (b.actor) { v.push(b.actor); where.push(`actor=$${v.length}`); }
    if (b.before) { v.push(b.before); where.push(`id < $${v.length}`); }
    v.push(b.limit);
    return (await ctx.db.query(`SELECT id, ts, actor, actor_ref, action, entity, entity_id, before, after, batch_id, undone_at FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT $${v.length}`, v)).rows;
  }));

  app.get('/api/batches', h(async () => (await ctx.db.query('SELECT * FROM change_batches WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [ctx.userId])).rows));

  app.post('/api/undo', h(async (req) => {
    const b = parse(z.object({ batchId: z.string().uuid().optional(), auditId: z.number().int().optional() }).refine((x) => x.batchId || x.auditId, 'batchId או auditId'), req.body);
    const r = await undoAudit(ctx, b, 'web');
    await rebuildLedger(ctx);
    return r;
  }));

  app.get('/api/mcp-log', h(async (req) => {
    const b = parse(z.object({ kind: z.enum(['read', 'write']).optional(), tool: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    const where: string[] = ['TRUE'];
    const v: unknown[] = [];
    if (b.kind) { v.push(b.kind); where.push(`kind=$${v.length}`); }
    if (b.tool) { v.push(b.tool); where.push(`tool=$${v.length}`); }
    v.push(b.limit);
    return (await ctx.db.query(`SELECT * FROM mcp_audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT $${v.length}`, v)).rows;
  }));

  const Scope = z.union([z.enum(['all', 'unreviewed']), z.array(z.string().uuid()).max(10000)]);
  app.post('/api/reclassify/preview', h(async (req) => reclassifyPreview(ctx, parse(z.object({ scope: Scope }), req.body).scope)));
  app.post('/api/reclassify/apply', h(async (req) => {
    const b = parse(z.object({ scope: Scope, token: z.string() }), req.body);
    const r = await reclassifyApply(ctx, b.scope, b.token, 'web');
    await rebuildLedger(ctx);
    return r;
  }));

  app.post('/api/ledger/rebuild', h(async () => rebuildLedger(ctx)));

  // ── web push ────────────────────────────────────────────────────────────
  app.get('/api/push/key', h(async () => ({ publicKey: (await pushKeys(ctx)).publicKey })));
  app.post('/api/push/subscribe', h(async (req) => {
    const b = parse(z.object({ endpoint: z.string().url().startsWith('https://'), keys: z.object({ p256dh: z.string(), auth: z.string() }) }), req.body);
    await ctx.db.query(`INSERT INTO push_subscriptions(user_id, device_id, endpoint, keys) VALUES ($1,$2,$3,$4) ON CONFLICT (endpoint) DO UPDATE SET keys=EXCLUDED.keys, device_id=EXCLUDED.device_id`,
      [ctx.userId, req.deviceId ?? null, b.endpoint, JSON.stringify(b.keys)]);
    return { ok: true };
  }));

  // ── danger zone ─────────────────────────────────────────────────────────
  app.post('/api/danger/delete-transactions', h(async (req) => {
    const b = parse(ConfirmBody.extend({ accountId: z.string().uuid().nullable() }), req.body);
    await requireConfirm(ctx, 'danger_zone', { deleteTransactions: b.accountId }, b);
    const r = b.accountId
      ? await ctx.db.query('DELETE FROM transactions t USING accounts a WHERE a.id=t.account_id AND a.user_id=$1 AND t.account_id=$2', [ctx.userId, b.accountId])
      : await ctx.db.query('DELETE FROM transactions t USING accounts a WHERE a.id=t.account_id AND a.user_id=$1', [ctx.userId]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'danger_delete_transactions', entity: 'transaction', after: { accountId: b.accountId, deleted: r.rowCount } });
    await rebuildLedger(ctx);
    return { deleted: r.rowCount };
  }));
}
