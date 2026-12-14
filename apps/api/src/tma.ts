/**
 * Telegram Mini App server – the ONLY thing on the external port (plan §14.4).
 * Every API call carries Telegram WebApp initData: HMAC-verified with the bot token, fresh
 * (< 1h), and user.id must be the owner's Telegram id. Outside Telegram there is no valid
 * initData, so nothing works. Scope: everything about the transaction the button opened – the same
 * drawer as the site – except permanent delete, raw bank data and account numbers. Anything that
 * touches another record is scoped through that transaction (its links, notes, receipts, similar).
 */
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import { verifyTelegramInitData } from '@fintrack/crypto';
import { addNote, afterDataChange, audit, createManualLink, createRuleFromTxn, decideLink, getSecret, getTxnDetail, rebuildLedger, setAmortization, setCategory, setSplits, updateTxnFields, UserError, voidTxn } from '@fintrack/app';
import { LINK_TYPES, TX_KINDS } from '@fintrack/contracts';
import type { ApiDeps } from './deps.ts';
import { h, parse } from './http.ts';
import { getReceipt, LinkText, receiptFileUrl, serveReceiptFile, storeReceipt, storeReceiptLink } from './routes/receipts.ts';
import { refuseLinksNetwork } from './links-guard.ts';
import { listTransactions } from './routes/transactions.ts';

async function authTma(deps: ApiDeps, req: FastifyRequest): Promise<void> {
  const init = req.headers['x-telegram-init-data'];
  if (typeof init !== 'string' || !init) throw new UserError('tma_auth', 'נפתח רק מתוך טלגרם');
  const token = await getSecret(deps.ctx, 'telegram_bot_token');
  const owner = (await deps.ctx.db.query<{ telegram_user_id: string }>('SELECT telegram_user_id FROM telegram_identity WHERE user_id=$1', [deps.ctx.userId])).rows[0];
  if (!token || !owner) throw new UserError('tma_auth', 'טלגרם לא מוגדר');
  const v = verifyTelegramInitData(init, token, { maxAgeSec: 3600, allowedUserId: owner.telegram_user_id });
  if (!v.ok) throw new UserError('tma_auth', `אימות טלגרם נכשל (${v.reason})`);
}

export async function buildTmaServer(deps: ApiDeps, staticDir: string | null): Promise<FastifyInstance> {
  const { ctx } = deps;
  const app = Fastify({ logger: { level: 'warn' }, trustProxy: true, bodyLimit: 1024 * 1024 });
  refuseLinksNetwork(app, deps.linksSubnet);
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  await app.register(rateLimit, { max: 120, timeWindow: '1 minute' });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('content-security-policy', "default-src 'self'; script-src 'self' https://telegram.org; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org");
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    return payload;
  });

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/tma/api/')) return;
    try { await authTma(deps, req); } catch (e) { return reply.code(401).send({ error: 'tma_auth', message: (e as Error).message }); }
  });

  const Id = z.object({ id: z.string().uuid() });

  app.get('/tma/api/categories', h(async () => (await ctx.db.query('SELECT id, parent_id, name, color, icon, stats_behavior FROM categories WHERE user_id=$1 AND archived_at IS NULL ORDER BY parent_id NULLS FIRST, sort_order', [ctx.userId])).rows));

  app.get('/tma/api/t/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const d = await getTxnDetail(ctx, id);
    if (!d) throw new UserError('not_found', 'לא נמצא');
    // TMA never shows account numbers or raw bank data.
    return { ...d, raw: undefined };
  }));

  app.put('/tma/api/t/:id/category', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ categoryId: z.string().uuid(), similar: z.enum(['preview', 'apply']).optional(), similarToken: z.string().optional() }), req.body);
    const r = await setCategory(ctx, id, b.categoryId, 'tma', b);
    await rebuildLedger(ctx);
    return r;
  }));

  app.patch('/tma/api/t/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({
      isFlagged: z.boolean(), isReviewed: z.boolean(), isExcluded: z.boolean(), excludedReason: z.string().max(200).nullable(), userDescription: z.string().max(500).nullable(),
      effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), tripId: z.string().uuid().nullable(), kind: z.enum(TX_KINDS),
    }).partial(), req.body);
    const map: Record<string, string> = { isFlagged: 'is_flagged', isReviewed: 'is_reviewed', isExcluded: 'is_excluded', excludedReason: 'excluded_reason', userDescription: 'user_description', effectiveDate: 'effective_date', tripId: 'trip_id', kind: 'tx_kind' };
    await updateTxnFields(ctx, id, Object.fromEntries(Object.entries(b).map(([k, v]) => [map[k]!, v])), 'tma');
    await rebuildLedger(ctx);
    return { ok: true };
  }));

  app.post('/tma/api/t/:id/rule', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ categoryId: z.string().uuid() }), req.body);
    return { ruleId: await createRuleFromTxn(ctx, id, b.categoryId, 'tma', {}) };
  }));

  app.put('/tma/api/t/:id/amortization', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ entries: z.array(z.object({ month: z.string(), amount: z.number() })).max(120).nullable() }), req.body);
    await setAmortization(ctx, id, b.entries, 'tma');
    await rebuildLedger(ctx);
    return { ok: true };
  }));

  app.post('/tma/api/t/:id/void', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { reason } = parse(z.object({ reason: z.string().min(1).max(200) }), req.body);
    await voidTxn(ctx, id, reason, 'tma');
    await rebuildLedger(ctx);
    return { ok: true };
  }));

  app.get('/tma/api/t/:id/similar', h(async (req) => {
    const { id } = parse(Id, req.params);
    return (await listTransactions(ctx, { similarTo: id, limit: '50' })).items.map((t) => ({ ...t, memo: undefined }));
  }));

  /** Candidates for a manual link: text/amount search, only within ±120 days of this transaction. */
  app.get('/tma/api/t/:id/candidates', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { q } = parse(z.object({ q: z.string().min(1).max(100) }), req.query);
    const d = await getTxnDetail(ctx, id);
    if (!d) throw new UserError('not_found', 'לא נמצא');
    const shift = (days: number) => { const x = new Date(`${d.txnDate}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + days); return x.toISOString().slice(0, 10); };
    return (await listTransactions(ctx, { q, from: shift(-120), to: shift(120), limit: '20' })).items.filter((t) => t.id !== id).map((t) => ({ ...t, memo: undefined }));
  }));

  const linkOf = async (txnId: string, linkId: string) => {
    const l = (await ctx.db.query<{ a_id: string; b_id: string | null }>('SELECT a_id, b_id FROM transaction_links WHERE id=$1 AND (a_id=$2 OR b_id=$2)', [linkId, txnId])).rows[0];
    if (!l) throw new UserError('not_found', 'הקישור לא שייך לתנועה הזו');
    return l;
  };
  app.patch('/tma/api/t/:id/links/:linkId', h(async (req) => {
    const { id, linkId } = parse(z.object({ id: z.string().uuid(), linkId: z.string().uuid() }), req.params);
    const { decision } = parse(z.object({ decision: z.enum(['confirmed', 'rejected']) }), req.body);
    const l = await linkOf(id, linkId);
    await decideLink(ctx, linkId, decision, 'tma');
    await afterDataChange(ctx, [l.a_id, ...(l.b_id ? [l.b_id] : [])]);
    return { ok: true };
  }));
  app.post('/tma/api/t/:id/links', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ type: z.enum(LINK_TYPES), otherId: z.string().uuid(), note: z.string().max(200).optional() }), req.body);
    const linkId = await createManualLink(ctx, b.type, id, b.otherId, 'tma', b.note);
    await afterDataChange(ctx, [id, b.otherId]);
    return { id: linkId };
  }));

  app.delete('/tma/api/t/:id/notes/:noteId', h(async (req) => {
    const { id, noteId } = parse(z.object({ id: z.string().uuid(), noteId: z.string().uuid() }), req.params);
    const r = await ctx.db.query('DELETE FROM notes WHERE id=$1 AND txn_id=$2', [noteId, id]);
    if (!r.rowCount) throw new UserError('not_found', 'לא נמצא');
    await audit(ctx.db, ctx.userId, { actor: 'tma', action: 'delete', entity: 'note', entityId: noteId });
    return { ok: true };
  }));

  const receiptOf = async (txnId: string, rid: string) => {
    const r = await getReceipt(ctx, rid);
    if (!r || r.txn_id !== txnId) throw new UserError('not_found', 'הקבלה לא שייכת לתנועה הזו');
    return r;
  };
  app.get('/tma/api/t/:id/receipts/:rid', h(async (req) => {
    const { id, rid } = parse(z.object({ id: z.string().uuid(), rid: z.string().uuid() }), req.params);
    return { ...(await receiptOf(id, rid)), url: receiptFileUrl('/tma/receipt-file', rid) };
  }));
  app.get('/tma/receipt-file/:id', serveReceiptFile(deps));

  app.get('/tma/api/trips', h(async () => (await ctx.db.query('SELECT id, name, start_date, end_date FROM trips WHERE user_id=$1 ORDER BY start_date DESC', [ctx.userId])).rows));

  app.post('/tma/api/t/:id/notes', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { body } = parse(z.object({ body: z.string().min(1).max(2000) }), req.body);
    return { id: await addNote(ctx, id, body, 'tma') };
  }));

  app.put('/tma/api/t/:id/splits', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ splits: z.array(z.object({ amount: z.number(), categoryId: z.string().uuid().nullable(), note: z.string().max(200).nullable().optional() })).max(30) }), req.body);
    await setSplits(ctx, id, b.splits, 'tma');
    await rebuildLedger(ctx);
    return { ok: true };
  }));

  app.post('/tma/api/t/:id/receipt', h(async (req) => {
    const { id } = parse(Id, req.params);
    const file = await req.file();
    if (!file) throw new UserError('no_file', 'לא נשלח קובץ');
    return storeReceipt(deps, await file.toBuffer(), 'tma', id);
  }));

  app.post('/tma/api/t/:id/receipt-link', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { text } = parse(z.object({ text: LinkText }), req.body);
    return storeReceiptLink(deps, text, 'tma', id);
  }));

  // Static Mini App files (built web assets). Only /tma/* is served – nothing else exists here.
  app.get('/tma/*', async (req, reply) => {
    if (!staticDir) return reply.code(404).send();
    const rel = (req.params as { '*': string })['*'] || 'index.html';
    const file = path.join(staticDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    const target = file.startsWith(staticDir) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(staticDir, 'index.html');
    const ext = path.extname(target);
    const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }[ext] ?? 'application/octet-stream';
    return reply.header('content-type', type).send(fs.createReadStream(target));
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found' }));
  return app;
}
