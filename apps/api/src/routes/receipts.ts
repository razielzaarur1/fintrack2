/**
 * Receipt routes: upload a file or a link, move a receipt, and short-lived signed URLs for viewing (files are
 * never public). Reading and matching are in the app package, because transactions arrive in the scrape process too.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ingestReceiptFile, ingestReceiptLink, setTransaction, UserError, type AppContext, type LinkReader, type ReceiptResult } from '@fintrack/app';
import { imageToPdf } from '../image-pdf.ts';
import { signToken, verifyToken, deriveKey, parseDataKey, readKey } from '@fintrack/crypto';
import type { ApiDeps } from '../deps.ts';
import { h, parse } from '../http.ts';

function urlKey(): Buffer {
  const k = readKey('data_key', { required: false });
  return k ? deriveKey(parseDataKey(k), 'token') : crypto.createHash('sha256').update(process.env.FINTRACK_TEST_URL_KEY ?? 'test').digest();
}

/** For the screens: what was saved, or why nothing new was. */
function forScreen(r: ReceiptResult): ReceiptResult {
  if (r.outcome.kind === 'exists') throw new UserError('receipt_exists', 'הקבלה כבר קיימת');
  if (r.outcome.kind === 'failed' && !r.id) throw new UserError('receipt_failed', `לא הצלחתי לקרוא את הקבלה: ${r.outcome.reason}`);
  return r;
}

export async function storeReceipt(deps: ApiDeps, buf: Buffer, source: 'web' | 'tma', txnId: string | null): Promise<ReceiptResult> {
  return forScreen(await ingestReceiptFile(deps.ctx, deps.uploadsDir, buf, source, txnId));
}

export function linkReader(deps: ApiDeps): LinkReader {
  return deps.readLink ?? (async () => { throw new UserError('link_reader_down', 'שירות פתיחת הקישורים לא זמין כרגע'); });
}

export async function storeReceiptLink(deps: ApiDeps, text: string, source: 'web' | 'tma', txnId: string | null): Promise<ReceiptResult> {
  return forScreen(await ingestReceiptLink(deps.ctx, deps.uploadsDir, text, linkReader(deps), source, txnId));
}

/** A link, or a whole message that has one in it. */
export const LinkText = z.string().min(8).max(4000);

export async function receiptRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  app.post('/api/receipts', h(async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('no_file', 'לא נשלח קובץ');
    const buf = await file.toBuffer();
    const txnId = (file.fields.txnId as { value?: string } | undefined)?.value ?? null;
    if (txnId && !/^[0-9a-f-]{36}$/.test(txnId)) throw new UserError('bad_txn', 'מזהה תנועה לא תקין');
    return storeReceipt(deps, buf, 'web', txnId);
  }));

  app.post('/api/receipts/link', h(async (req) => {
    const { text, txnId } = parse(z.object({ text: LinkText, txnId: z.string().uuid().nullable().optional() }), req.body);
    return storeReceiptLink(deps, text, 'web', txnId ?? null);
  }));

  app.get('/api/receipts/:id/url', h(async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const r = (await ctx.db.query('SELECT 1 FROM receipts WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rowCount;
    if (!r) throw new UserError('not_found', 'לא נמצא');
    return { url: receiptFileUrl('/api/receipt-file', id) };
  }));

  app.get('/api/receipts/:id', h(async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const r = await getReceipt(ctx, id);
    if (!r) throw new UserError('not_found', 'לא נמצא');
    return r;
  }));

  app.put('/api/receipts/:id/transaction', h(async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const { txnId } = parse(z.object({ txnId: z.string().uuid().nullable() }), req.body);
    await setTransaction(ctx, id, txnId, 'web');
    return { ok: true };
  }));

  /** Signed, short-lived file access (works in <img>/<a> without exposing the device token). */
  app.get('/api/receipt-file/:id', serveReceiptFile(deps));
}

/** Short-lived signed link to a receipt file (works in <img>/<a> without exposing any token). */
export function receiptFileUrl(prefix: string, id: string): string {
  return `${prefix}/${id}?t=${encodeURIComponent(signToken({ rid: id }, urlKey(), 300))}`;
}

export async function getReceipt(ctx: AppContext, id: string): Promise<Record<string, unknown> | null> {
  const r = (await ctx.db.query<Record<string, unknown>>('SELECT id, txn_id, file_name, mime, size_bytes, source, status, extracted_enc, url_enc, created_at FROM receipts WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
  if (!r) return null;
  return { ...r, extracted: ctx.cipher.decryptJson(r.extracted_enc as string | null), link: ctx.cipher.decrypt(r.url_enc as string | null), extracted_enc: undefined, url_enc: undefined };
}

export function serveReceiptFile(deps: ApiDeps) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const t = verifyToken<{ rid: string }>(String((req.query as { t?: string }).t ?? ''), urlKey());
    if (!t || t.rid !== id) return reply.code(403).send({ error: 'forbidden' });
    const r = (await deps.ctx.db.query<{ file_name: string; mime: string }>('SELECT file_name, mime FROM receipts WHERE id=$1', [id])).rows[0];
    if (!r) return reply.code(404).send();
    reply.header('cache-control', 'private, max-age=60').header('content-security-policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
    const file = path.join(deps.uploadsDir, path.basename(r.file_name));
    if ((req.query as { pdf?: string }).pdf) {
      const pdf = imageToPdf(await fs.promises.readFile(file), r.mime);
      if (pdf) return reply.header('content-type', 'application/pdf').header('content-disposition', 'inline; filename="receipt.pdf"').send(pdf);
    }
    reply.header('content-type', r.mime);
    return reply.send(fs.createReadStream(file));
  };
}
