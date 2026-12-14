/**
 * Receipts: a file or a link comes in, Gemini reads it, and it is matched to a charge by amount and date. A receipt
 * whose charge has not arrived yet is tried again when transactions come in. When several charges fit, you choose.
 * A receipt link is private: it is stored encrypted and never written to a log.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatDay, formatIls, todayIn, toAgorot } from '@fintrack/core';
import { aiReadReceipt, TECH_KINDS, type ReceiptData } from './ai-service.ts';
import { audit } from './audit.ts';
import type { Actor, AppContext } from './context.ts';
import { merchantOf, signed, txns } from './notice-render.ts';
import { UserError } from './ops.ts';
import { loadSettings } from './settings.ts';
import { telegramCall, telegramTarget } from './telegram.ts';

const MAGIC: { mime: string; ext: string; test: (b: Buffer) => boolean }[] = [
  { mime: 'image/jpeg', ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', ext: 'png', test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/webp', ext: 'webp', test: (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' },
  { mime: 'application/pdf', ext: 'pdf', test: (b) => b.subarray(0, 5).toString() === '%PDF-' },
  { mime: 'image/heic', ext: 'heic', test: (b) => b.subarray(4, 12).toString().startsWith('ftypheic') || b.subarray(4, 12).toString().startsWith('ftypmif1') },
];

export function detectMime(buf: Buffer): { mime: string; ext: string } | null {
  const m = MAGIC.find((x) => x.test(buf));
  return m ? { mime: m.mime, ext: m.ext } : null;
}

export type ReceiptSource = 'web' | 'telegram' | 'tma';
/** What the link reader returns: a page (its text and a PDF copy of it), or the file the link leads to. */
export type LinkContent = { text: string; pdf: Buffer } | { file: Buffer };
export type LinkReader = (url: string) => Promise<LinkContent>;

export type ReceiptOutcome =
  | { kind: 'attached'; txnId: string }          // the transaction was given (uploaded from its screen)
  | { kind: 'matched'; txnId: string }           // found by amount and date
  | { kind: 'several'; txnIds: string[] }
  | { kind: 'waiting' }                          // read, but no transaction fits yet
  | { kind: 'exists' }
  | { kind: 'failed'; reason: string };

export interface ReceiptResult { id: string | null; outcome: ReceiptOutcome; matchedTxnId: string | null; extracted: ReceiptData | null }

const MAX_BYTES = 10 * 1024 * 1024;
const BAD_FILE = 'סוג קובץ לא נתמך (JPG, PNG, WEBP, HEIC, PDF)';
const MAX_CHOICES = 8;

const actorOf = (source: ReceiptSource): Actor => (source === 'web' ? 'web' : source === 'tma' ? 'tma' : 'bot');
const hashOf = (data: Buffer | string): string => crypto.createHash('sha256').update(data).digest('hex');
const done = (id: string | null, outcome: ReceiptOutcome, extracted: ReceiptData | null = null): ReceiptResult =>
  ({ id, outcome, matchedTxnId: 'txnId' in outcome ? outcome.txnId : null, extracted });

/** The first web address in a pasted text, e.g. a whole SMS message. */
export function findLink(text: string): { url: string } | { problem: string } {
  const raw = /https?:\/\/[^\s<>"'`]+/i.exec(text)?.[0]?.replace(/[.,;:!?)\]}׳״]+$/, '');
  if (!raw) return { problem: 'לא נמצא קישור בהודעה' };
  let url: URL;
  try { url = new URL(raw); } catch { return { problem: 'הקישור לא תקין' }; }
  if (url.protocol !== 'https:') return { problem: 'נפתחים רק קישורים שמתחילים ב-https' };
  if (url.username || url.password || (url.port && url.port !== '443') || url.href.length > 2000) return { problem: 'הקישור לא תקין' };
  return { url: url.href };
}

const reading = new Map<string, Promise<unknown>>();
/** Reading can take minutes. The same receipt sent again meanwhile waits for the first reading to finish. */
async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (reading.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  reading.set(key, next);
  try { return await next; } finally { if (reading.get(key) === next) reading.delete(key); }
}

interface Existing { id: string; txn_id: string | null; analyzed: boolean; reread: boolean; file_name: string }

/**
 * The same file or link sent again. One that could not be read the first time, or that is marked to be read anew,
 * is replaced. The old one goes only when the new copy is here, so a link that no longer opens loses nothing.
 */
async function takeDuplicate(ctx: AppContext, hash: string, txnId: string | null, source: ReceiptSource): Promise<{ answer: ReceiptResult } | { txnId: string | null; replaces: Existing | null }> {
  const old = (await ctx.db.query<Existing>('SELECT id, txn_id, extracted_enc IS NOT NULL AS analyzed, reread, file_name FROM receipts WHERE user_id=$1 AND sha256=$2 ORDER BY created_at DESC LIMIT 1', [ctx.userId, hash])).rows[0];
  if (!old) return { txnId, replaces: null };
  if (!old.analyzed || old.reread) return { txnId: txnId ?? old.txn_id, replaces: old };
  if (txnId && !old.txn_id) {
    await setTransaction(ctx, old.id, txnId, actorOf(source));
    return { answer: done(old.id, { kind: 'attached', txnId }) };
  }
  return { answer: done(old.id, { kind: 'exists' }) };
}

interface Incoming { file: Buffer; kind: { mime: string; ext: string }; hash: string; url: string | null; pageText: string | null; txnId: string | null; source: ReceiptSource; replaces: Existing | null }

async function store(ctx: AppContext, uploadsDir: string, x: Incoming): Promise<ReceiptResult> {
  const name = `${crypto.randomUUID()}.${x.kind.ext}`;
  fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(uploadsDir, name), x.file, { mode: 0o600 });
  if (x.replaces) {
    await ctx.db.query('DELETE FROM receipts WHERE id=$1', [x.replaces.id]);
    fs.rmSync(path.join(uploadsDir, path.basename(x.replaces.file_name)), { force: true });
  }
  const id = (await ctx.db.query<{ id: string }>('INSERT INTO receipts(user_id, txn_id, file_name, mime, size_bytes, sha256, source, url_enc) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    [ctx.userId, x.txnId, name, x.kind.mime, x.file.length, x.hash, x.source, x.url ? ctx.cipher.encrypt(x.url) : null])).rows[0]!.id;
  await audit(ctx.db, ctx.userId, { actor: actorOf(x.source), action: 'upload', entity: 'receipt', entityId: id, after: { txnId: x.txnId, link: !!x.url } });

  const fail = async (reason: string): Promise<ReceiptResult> => {
    await ctx.db.query(`UPDATE receipts SET status='failed' WHERE id=$1`, [id]);
    return done(id, x.txnId ? { kind: 'attached', txnId: x.txnId } : { kind: 'failed', reason });
  };
  const s = await loadSettings(ctx.db, ctx.userId);
  if (!s.ai.enabled) {
    return x.txnId ? done(id, { kind: 'attached', txnId: x.txnId }) : done(id, { kind: 'failed', reason: 'ה-AI כבוי בהגדרות' });
  }
  let data: ReceiptData;
  try {
    data = await aiReadReceipt(ctx, x.pageText === null ? { mime: x.kind.mime, data: x.file } : { text: x.pageText });
  } catch (e) {
    ctx.log.warn({ err: (e as Error).message.slice(0, 200) }, 'receipt analysis failed');
    return fail(e instanceof UserError ? e.message : 'הניתוח ב-AI נכשל');
  }
  if (!data.total) return fail('לא נמצא סכום בקבלה');
  await ctx.db.query(`UPDATE receipts SET extracted_enc=$2, status=CASE WHEN txn_id IS NULL THEN 'analyzed' ELSE 'matched' END WHERE id=$1`, [id, ctx.cipher.encryptJson(data)]);
  if (x.txnId) return done(id, { kind: 'attached', txnId: x.txnId }, data);

  const found = await candidates(ctx, data, data.date ?? null);
  if (found.length === 1 && await attach(ctx, id, found[0]!, 'system')) return done(id, { kind: 'matched', txnId: found[0]! }, data);
  if (found.length > 1) {
    // In Telegram the answer itself asks. For other sources the API sends the question.
    if (x.source === 'telegram') await ctx.db.query('UPDATE receipts SET asked_at=$2 WHERE id=$1', [id, ctx.now()]);
    return done(id, { kind: 'several', txnIds: found }, data);
  }
  return done(id, { kind: 'waiting' }, data);
}

export async function ingestReceiptFile(ctx: AppContext, uploadsDir: string, buf: Buffer, source: ReceiptSource, txnId: string | null): Promise<ReceiptResult> {
  const kind = detectMime(buf);
  if (!kind) throw new UserError('bad_file', BAD_FILE);
  const hash = hashOf(buf);
  return oneAtATime(`${ctx.userId}:${hash}`, async () => {
    const dup = await takeDuplicate(ctx, hash, txnId, source);
    if ('answer' in dup) return dup.answer;
    return store(ctx, uploadsDir, { file: buf, kind, hash, url: null, pageText: null, txnId: dup.txnId, replaces: dup.replaces, source });
  });
}

/** Nothing is saved when the link cannot be opened. */
export async function ingestReceiptLink(ctx: AppContext, uploadsDir: string, text: string, read: LinkReader, source: ReceiptSource, txnId: string | null): Promise<ReceiptResult> {
  const link = findLink(text);
  if ('problem' in link) return done(null, { kind: 'failed', reason: link.problem });
  const url = link.url;
  const hash = hashOf(`link:${url}`);
  return oneAtATime(`${ctx.userId}:${hash}`, async () => {
    const dup = await takeDuplicate(ctx, hash, txnId, source);
    if ('answer' in dup) return dup.answer;
    let content: LinkContent;
    try {
      content = await read(url);
    } catch (e) {
      return done(null, { kind: 'failed', reason: e instanceof UserError ? e.message : 'לא הצלחתי לפתוח את הקישור' });
    }
    const file = 'file' in content ? content.file : content.pdf;
    const kind = detectMime(file);
    if (!kind || file.length > MAX_BYTES) return done(null, { kind: 'failed', reason: !kind ? BAD_FILE : 'הקובץ גדול מדי (עד 10MB)' });
    return store(ctx, uploadsDir, { file, kind, hash, url, pageText: 'text' in content ? content.text : null, txnId: dup.txnId, replaces: dup.replaces, source });
  });
}

// ── matching ──────────────────────────────────────────────────────────────────────────

/**
 * Charges this receipt can belong to: the amount (up to 1% or ₪1 apart) and the date (up to 3 days apart).
 * When only part was paid by card, that part is the amount the card was charged.
 */
async function candidates(ctx: AppContext, data: ReceiptData, date: string | null): Promise<string[]> {
  const amount = data.cardPaid ?? data.total;
  return (await ctx.db.query<{ id: string }>(
    `SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE a.user_id=$1 AND abs(abs(t.amount) - $2) <= greatest(1, $2 * 0.01) AND ($3::date IS NULL OR t.txn_date BETWEEN $3::date - 3 AND $3::date + 3)
       AND t.status <> 'voided' AND NOT (t.tx_kind = ANY($4::text[])) AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.txn_id = t.id)
     ORDER BY t.txn_date DESC, t.id LIMIT ${MAX_CHOICES}`, [ctx.userId, amount, date, TECH_KINDS])).rows.map((r) => r.id);
}

/** Attach a waiting receipt, unless it or the transaction has been taken in the meantime. */
async function attach(ctx: AppContext, receiptId: string, txnId: string, actor: Actor): Promise<boolean> {
  const r = await ctx.db.query(
    `UPDATE receipts SET txn_id=$2, status='matched' WHERE id=$1 AND user_id=$3 AND txn_id IS NULL
       AND EXISTS (SELECT 1 FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id=$2 AND a.user_id=$3 AND t.status <> 'voided')
       AND NOT EXISTS (SELECT 1 FROM receipts o WHERE o.txn_id=$2)`, [receiptId, txnId, ctx.userId]);
  if (r.rowCount) await audit(ctx.db, ctx.userId, { actor, action: 'match', entity: 'receipt', entityId: receiptId, after: { txnId } });
  return !!r.rowCount;
}

/** Your own choice. Detaching also stops the automatic matching, so that it is not put back. */
export async function setTransaction(ctx: AppContext, receiptId: string, txnId: string | null, actor: Actor): Promise<void> {
  await ctx.db.query(`UPDATE receipts SET txn_id=$2, auto_match=$4, status=CASE WHEN $2::uuid IS NOT NULL THEN 'matched' WHEN extracted_enc IS NULL THEN 'new' ELSE 'analyzed' END WHERE id=$1 AND user_id=$3`,
    [receiptId, txnId, ctx.userId, txnId !== null]);
  await audit(ctx.db, ctx.userId, { actor, action: 'move', entity: 'receipt', entityId: receiptId, after: { txnId } });
}

export interface ReceiptQuestion { receiptId: string; txnIds: string[] }

/** Try the waiting receipts again. Attaches the clear ones and returns those with several choices, not yet asked. */
export async function matchPendingReceipts(ctx: AppContext): Promise<{ matched: number; questions: ReceiptQuestion[] }> {
  const waiting = (await ctx.db.query<{ id: string; extracted_enc: string; created_at: string | Date; asked: boolean }>(
    'SELECT id, extracted_enc, created_at, asked_at IS NOT NULL AS asked FROM receipts WHERE user_id=$1 AND txn_id IS NULL AND auto_match AND extracted_enc IS NOT NULL ORDER BY created_at', [ctx.userId])).rows;
  let matched = 0;
  const questions: ReceiptQuestion[] = [];
  if (!waiting.length) return { matched, questions };
  const tz = (await loadSettings(ctx.db, ctx.userId)).general.timezone;
  for (const w of waiting) {
    const data = ctx.cipher.decryptJson<ReceiptData>(w.extracted_enc);
    if (!data?.total) continue;
    // A receipt without a date is compared with the day it arrived, so that an old charge is never picked for it.
    const found = await candidates(ctx, data, data.date ?? todayIn(tz, new Date(w.created_at)));
    if (found.length === 1) { if (await attach(ctx, w.id, found[0]!, 'system')) matched++; }
    else if (found.length > 1 && !w.asked) questions.push({ receiptId: w.id, txnIds: found });
  }
  return { matched, questions };
}

// ── Telegram ──────────────────────────────────────────────────────────────────────────

export interface ChatReply { text: string; buttons?: { text: string; data: string }[] }

/** Two ids in a button: Telegram allows 64 bytes, so each is packed into 22 characters. */
const pack = (id: string): string => Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url');
const unpack = (s: string): string | null => {
  const hex = Buffer.from(s, 'base64url').toString('hex');
  return /^[0-9a-f]{32}$/.test(hex) ? hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-') : null;
};
export const CHOICE_ACTION = 'rcpt';

async function matchedText(ctx: AppContext, txnId: string): Promise<string> {
  const t = (await txns(ctx, [txnId]))[0];
  return ['🧾 נמצאה התאמה, הקבלה צורפה לתנועה', ...(t ? [`עסק: ${merchantOf(ctx, t)}`, `סכום: ${signed(t)}`, `תאריך: ${formatDay(t.txn_date)}`, `חשבון: ${t.account}`] : [])].join('\n');
}

async function question(ctx: AppContext, q: ReceiptQuestion): Promise<ChatReply> {
  const rows = await txns(ctx, q.txnIds);
  return {
    text: '🧾 יש כמה תנועות מתאימות. לאיזו לצרף?',
    buttons: rows.map((t) => ({ text: `${formatDay(t.txn_date)} · ${merchantOf(ctx, t).slice(0, 30)} · ${signed(t)}`, data: `${CHOICE_ACTION}:${pack(q.receiptId)}.${pack(t.id)}` })),
  };
}

export async function receiptReply(ctx: AppContext, r: ReceiptResult): Promise<ChatReply> {
  const o = r.outcome;
  if (o.kind === 'failed') return { text: `🧾 לא הצלחתי לקרוא את הקבלה: ${o.reason}` };
  if (o.kind === 'exists') return { text: '🧾 הקבלה כבר קיימת' };
  if (o.kind === 'several') return question(ctx, { receiptId: r.id!, txnIds: o.txnIds });
  if (o.kind !== 'waiting') return { text: await matchedText(ctx, o.txnId) };
  const x = r.extracted!;
  const currency = !x.currency || x.currency === 'ILS' ? null : x.currency;
  return {
    text: ['🧾 הקבלה נקלטה. התנועה עוד לא נקלטה.', x.merchant && `עסק: ${x.merchant}`,
      `סכום: ${currency ? `${x.total.toLocaleString('en-US')} ${currency}` : formatIls(toAgorot(x.total))}`, x.date && `תאריך: ${formatDay(x.date)}`].filter(Boolean).join('\n'),
  };
}

async function sendReply(target: { token: string; chatId: string }, m: ChatReply, fetchImpl: typeof fetch): Promise<void> {
  const keyboard = m.buttons ? { reply_markup: { inline_keyboard: m.buttons.map((b) => [{ text: b.text, callback_data: b.data }]) } } : {};
  await telegramCall(target.token, 'sendMessage', { chat_id: target.chatId, text: m.text, ...keyboard }, fetchImpl);
}

/**
 * A receipt sent to the bot: read it and send the answer to the chat. This runs in the background, because reading
 * can take longer than any request is willing to wait (a busy Gemini model is given minutes before the next one).
 */
export async function answerReceiptInChat(ctx: AppContext, work: () => Promise<ReceiptResult>, fetchImpl: typeof fetch = fetch): Promise<void> {
  const started = Date.now();
  let r: ReceiptResult;
  try {
    r = await work();
  } catch (e) {
    if (!(e instanceof UserError)) ctx.log.warn({ err: (e as Error).message.slice(0, 200) }, 'reading a receipt from the bot failed');
    r = done(null, { kind: 'failed', reason: e instanceof UserError ? e.message : 'הניתוח ב-AI נכשל' });
  }
  ctx.log.info({ outcome: r.outcome.kind, seconds: Math.round((Date.now() - started) / 1000) }, 'receipt from the bot read');
  try {
    const target = await telegramTarget(ctx);
    if (!target) throw new Error('telegram not configured');
    await sendReply(target, await receiptReply(ctx, r), fetchImpl);
  } catch (e) {
    // The question did not arrive: let the next round ask it.
    if (r.outcome.kind === 'several') await ctx.db.query('UPDATE receipts SET asked_at=NULL WHERE id=$1', [r.id]);
    throw e;
  }
}

/** A button under the question was pressed. Returns the text that replaces the question. */
export async function chooseReceiptTransaction(ctx: AppContext, packed: string): Promise<string> {
  const [receiptId, txnId] = packed.split('.').map(unpack);
  if (!receiptId || !txnId || !await attach(ctx, receiptId, txnId, 'bot')) throw new UserError('not_attached', 'הצירוף לא בוצע: הקבלה או התנועה כבר תפוסות');
  return matchedText(ctx, txnId);
}

const asking = new WeakSet<object>();

/** Run by the API (it can reach Telegram): attach what has become clear, and ask about the rest, once each. */
export async function matchAndAskReceipts(ctx: AppContext, fetchImpl: typeof fetch = fetch): Promise<{ matched: number; asked: number }> {
  if (asking.has(ctx.db)) return { matched: 0, asked: 0 };
  asking.add(ctx.db);
  try {
    const { matched, questions } = await matchPendingReceipts(ctx);
    let asked = 0;
    const target = questions.length ? await telegramTarget(ctx) : null;
    for (const q of target ? questions : []) {
      await sendReply(target!, await question(ctx, q), fetchImpl);
      await ctx.db.query('UPDATE receipts SET asked_at=$2 WHERE id=$1', [q.receiptId, ctx.now()]);
      asked++;
    }
    return { matched, asked };
  } finally {
    asking.delete(ctx.db);
  }
}
