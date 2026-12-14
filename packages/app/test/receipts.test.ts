import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import type { AiProvider, GenerateRequest } from '@fintrack/ai';
import {
  answerReceiptInChat, chooseReceiptTransaction, dispatchNotifications, enqueue, findLink, ingestLogin, ingestReceiptFile, ingestReceiptLink, loadCatalogs, loadSettings,
  matchAndAskReceipts, matchPendingReceipts, patchSettings, receiptReply, setSecret, setTransaction, silentLogger, UserError,
  type AppContext, type LinkReader, type ScrapedTxn,
} from '../src/index.ts';

let db: Db;
let ctx: AppContext;
let login: string;
let dir: string;
const clock = new Date('2026-11-23T09:00:00Z');
const asked: GenerateRequest[] = [];
let answer: unknown = {};
const ai: AiProvider = {
  async generate(req) { asked.push(req); return { text: '', json: answer, usage: { model: req.model, inputTokens: 1, outputTokens: 1, costUsd: 0 }, sources: [] }; },
  async listModels() { return ['gemini-2.5-flash']; },
};
const messages: { text: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[] = [];
const telegram = (async (_url: string | URL, init?: RequestInit) => { messages.push(JSON.parse(String(init!.body))); return new Response('{"ok":true,"result":{}}'); }) as typeof fetch;

const PDF = Buffer.from('%PDF-1.4\nsample copy of a page\n%%EOF\n');
const PAGE = 'סופר לדוגמה\nלקוח: 050-1234567\nברקוד 7290000000001\nסה"כ לתשלום 123.40';
const opened: string[] = [];
const reader: LinkReader = async (url) => { opened.push(url); return { text: PAGE, pdf: Buffer.concat([PDF, Buffer.from(url)]) }; };
const SECRET = 'https://receipts.example.com/Zx9-private-token';

const tx = (date: string, amount: number, description: string): ScrapedTxn =>
  ({ date: new Date(`${date}T00:00:00+02:00`).toISOString(), processedDate: new Date(`${date}T00:00:00+02:00`).toISOString(), chargedAmount: amount, originalAmount: amount, description, status: 'completed' });
async function arrive(...txns: ScrapedTxn[]): Promise<string[]> {
  const r = await ingestLogin(ctx, login, [{ accountNumber: '1', txns }], (await loadCatalogs(db, ctx.userId)).lexicon);
  return r.changedTxnIds;
}
const receipts = async () => (await db.query<{ id: string; txn_id: string | null; status: string; mime: string; url_enc: string | null; file_name: string }>('SELECT * FROM receipts ORDER BY created_at')).rows;
const idOf = async (description: string) => {
  for (const t of (await db.query<{ id: string; merchant_enc: string | null; description_enc: string | null }>('SELECT id, merchant_enc, description_enc FROM transactions')).rows) {
    if ([ctx.cipher.decrypt(t.merchant_enc), ctx.cipher.decrypt(t.description_enc)].includes(description)) return t.id;
  }
  throw new Error(`no transaction ${description}`);
};
const jpg = (n: number) => Buffer.from([0xff, 0xd8, 0xff, n, 1, 2, 3]);

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('a'.repeat(64))), userId, log: silentLogger, now: () => clock, ai, sleep: async () => {} };
  // No model is chosen for receipts: the automatic choice must be used.
  await patchSettings(ctx, { ai: { enabled: true }, classify: { aiForLeftovers: false }, notifications: { quietHours: { enabled: false }, maxPerHour: 100, rules: { new_transaction: { enabled: true, channel: 'telegram' } } } }, 'system');
  await setSecret(ctx, 'telegram_bot_token', '1:test-token-for-the-fake-api');
  await db.query('INSERT INTO telegram_identity(user_id, telegram_user_id, chat_id) VALUES ($1,1,1)', [userId]);
  login = (await db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc) VALUES ($1,'max','x','x') RETURNING id`, [userId])).rows[0]!.id;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipts-'));
});
after(async () => { await db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a link is found inside a whole message; only plain https links are opened', () => {
  assert.deepEqual(findLink('התקבלה קבלה חדשה, לצפייה לחץ כאן https://a.example.com/x1.'), { url: 'https://a.example.com/x1' });
  for (const bad of ['שלום', 'http://a.example.com/x', 'https://user:pass@a.example.com/', 'https://a.example.com:8443/x']) assert.ok('problem' in findLink(bad), bad);
});

test('a link whose charge has not arrived: read from the page text, kept with a PDF copy, and the link stays private', async () => {
  answer = { merchant: 'סופר לדוגמה', date: '2026-11-22', total: 123.4, currency: 'ILS', items: [{ name: 'חלב', amount: 7.5, categoryId: 'invented' }] };
  const r = await ingestReceiptLink(ctx, dir, `קבלה חדשה: ${SECRET}`, reader, 'telegram', null);
  assert.deepEqual(r.outcome, { kind: 'waiting' });
  assert.equal((await receiptReply(ctx, r)).text, '🧾 הקבלה נקלטה. התנועה עוד לא נקלטה.\nעסק: סופר לדוגמה\nסכום: ₪123.40\nתאריך: 22/11/26');
  const sent = asked.at(-1)!;
  assert.equal(sent.image ?? null, null, 'of a page only the text is sent, not the PDF copy');
  assert.match(sent.prompt, /סופר לדוגמה/);
  assert.doesNotMatch(sent.prompt, /050-1234567|7290000000001|private-token/);
  assert.equal(r.extracted!.items![0]!.categoryId, undefined, 'a category that does not exist is dropped');
  const row = (await receipts())[0]!;
  assert.equal(row.mime, 'application/pdf');
  assert.ok(fs.readFileSync(path.join(dir, row.file_name)).subarray(0, 5).toString() === '%PDF-');
  assert.equal(ctx.cipher.decrypt(row.url_enc), SECRET);
  const everything = JSON.stringify([await receipts(), (await db.query('SELECT * FROM audit_log')).rows]);
  assert.doesNotMatch(everything, /private-token/, 'the link is stored only encrypted');
});

test('the charge arrives: the receipt is attached and the new-transaction message says so', async () => {
  const changed = await arrive(tx('2026-11-23', -123.4, 'SUPER SAMPLE'), tx('2026-11-23', -50, 'OTHER SHOP'));
  assert.deepEqual(await matchPendingReceipts(ctx), { matched: 1, questions: [] });
  assert.equal((await receipts())[0]!.txn_id, await idOf('SUPER SAMPLE'));
  for (const id of changed) await enqueue(db, ctx.userId, await loadSettings(db, ctx.userId), { type: 'new_transaction', dedupeKey: `new_tx:${id}`, title: 'חיוב חדש', body: 'x', ref: { txnIds: [id] }, facts: {} }, clock);
  await dispatchNotifications(ctx, null, telegram);
  const withReceipt = messages.filter((m) => m.text.includes('חשבונית: צורפה'));
  assert.equal(withReceipt.length, 1);
  assert.match(withReceipt[0]!.text, /SUPER SAMPLE/);
  messages.length = 0;
});

test('a file whose charge is already here: the answer names the transaction; sent again it is not saved twice', async () => {
  answer = { merchant: 'x', date: '2026-11-23', total: 50 };
  const r = await ingestReceiptFile(ctx, dir, jpg(1), 'telegram', null);
  assert.equal(r.outcome.kind, 'matched');
  assert.match((await receiptReply(ctx, r)).text, /^🧾 נמצאה התאמה, הקבלה צורפה לתנועה\nעסק: OTHER SHOP\nסכום: −₪50\nתאריך: 23\/11\/26\nחשבון: .+$/);
  const count = (await receipts()).length;
  const again = await ingestReceiptFile(ctx, dir, jpg(1), 'telegram', null);
  assert.equal((await receiptReply(ctx, again)).text, '🧾 הקבלה כבר קיימת');
  const linkAgain = await ingestReceiptLink(ctx, dir, SECRET, reader, 'telegram', null);
  assert.equal(linkAgain.outcome.kind, 'exists');
  assert.equal(opened.filter((u) => u === SECRET).length, 1, 'a known link is not opened again');
  assert.equal((await receipts()).length, count);
});

test('several charges fit: one button each, and the chosen one gets the receipt', async () => {
  await arrive(tx('2026-11-20', -200, 'CAFE A'), tx('2026-11-21', -200, 'CAFE B'));
  answer = { merchant: 'cafe', date: '2026-11-21', total: 200 };
  const r = await ingestReceiptFile(ctx, dir, jpg(2), 'telegram', null);
  const m = await receiptReply(ctx, r);
  assert.equal(m.text, '🧾 יש כמה תנועות מתאימות. לאיזו לצרף?');
  assert.deepEqual(m.buttons!.map((b) => b.text), ['21/11/26 · CAFE B · −₪200', '20/11/26 · CAFE A · −₪200']);
  assert.ok(m.buttons!.every((b) => Buffer.byteLength(b.data) <= 64 && b.data.startsWith('rcpt:')), JSON.stringify(m.buttons));
  assert.deepEqual(await matchPendingReceipts(ctx), { matched: 0, questions: [] }, 'the bot answer already asked');
  const text = await chooseReceiptTransaction(ctx, m.buttons![1]!.data.slice('rcpt:'.length));
  assert.match(text, /נמצאה התאמה[\s\S]*CAFE A/);
  assert.equal((await receipts()).find((x) => x.id === r.id)!.txn_id, await idOf('CAFE A'));
  await assert.rejects(chooseReceiptTransaction(ctx, m.buttons![0]!.data.slice('rcpt:'.length)), UserError);
});

test('several charges arrive later: Telegram asks once', async () => {
  answer = { merchant: 'pizza', date: '2026-11-22', total: 77 };
  assert.equal((await ingestReceiptFile(ctx, dir, jpg(3), 'telegram', null)).outcome.kind, 'waiting');
  await arrive(tx('2026-11-22', -77, 'PIZZA ONE'), tx('2026-11-23', -77, 'PIZZA TWO'));
  assert.deepEqual(await matchAndAskReceipts(ctx, telegram), { matched: 0, asked: 1 });
  assert.deepEqual(await matchAndAskReceipts(ctx, telegram), { matched: 0, asked: 0 });
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.reply_markup!.inline_keyboard.length, 2);
});

test('part paid with a voucher: the amount paid by card is what is matched', async () => {
  await arrive(tx('2026-11-19', -80, 'MARKET'));
  answer = { merchant: 'market', date: '2026-11-19', total: 130, cardPaid: 80 };
  const r = await ingestReceiptFile(ctx, dir, jpg(4), 'telegram', null);
  assert.deepEqual(r.outcome, { kind: 'matched', txnId: await idOf('MARKET') });
});

test('a receipt without a date is only matched near the day it arrived when tried again', async () => {
  answer = { merchant: 'no date', total: 333 };
  const r = await ingestReceiptFile(ctx, dir, jpg(5), 'telegram', null);
  assert.equal(r.outcome.kind, 'waiting');
  await db.query('UPDATE receipts SET created_at=$2 WHERE id=$1', [r.id, clock.toISOString()]);
  await arrive(tx('2026-10-01', -333, 'OLD CHARGE'));
  assert.equal((await matchPendingReceipts(ctx)).matched, 0);
  await arrive(tx('2026-11-24', -333, 'NEW CHARGE'));
  assert.equal((await matchPendingReceipts(ctx)).matched, 1);
  assert.equal((await receipts()).find((x) => x.id === r.id)!.txn_id, await idOf('NEW CHARGE'));

  await setTransaction(ctx, r.id!, null, 'web');
  assert.equal((await matchPendingReceipts(ctx)).matched, 0, 'what you detached is not put back');
});

test('failures give a reason; a link that cannot be opened saves nothing, and an unread receipt is read again', async () => {
  const count = (await receipts()).length;
  const down: LinkReader = async () => { throw new UserError('link_failed', 'הדף לא נטען בזמן'); };
  const r = await ingestReceiptLink(ctx, dir, 'https://receipts.example.com/slow', down, 'telegram', null);
  assert.equal((await receiptReply(ctx, r)).text, '🧾 לא הצלחתי לקרוא את הקבלה: הדף לא נטען בזמן');
  assert.equal((await receipts()).length, count);

  await patchSettings(ctx, { ai: { enabled: false } }, 'system');
  const off = await ingestReceiptFile(ctx, dir, jpg(6), 'telegram', null);
  assert.equal((await receiptReply(ctx, off)).text, '🧾 לא הצלחתי לקרוא את הקבלה: ה-AI כבוי בהגדרות');
  await patchSettings(ctx, { ai: { enabled: true } }, 'system');
  answer = { total: 0 };
  assert.deepEqual((await ingestReceiptFile(ctx, dir, jpg(6), 'telegram', null)).outcome, { kind: 'failed', reason: 'לא נמצא סכום בקבלה' });
  answer = { merchant: 'now it works', date: '2026-11-23', total: 9999 };
  assert.equal((await ingestReceiptFile(ctx, dir, jpg(6), 'telegram', null)).outcome.kind, 'waiting');
  assert.equal((await receipts()).length, count + 1, 'one row for the same file');
});

test('sent again while still being read: the first reading is not disturbed', async () => {
  const count = (await receipts()).length;
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const slow: AiProvider = { ...ai, async generate(req) { await gate; return ai.generate(req); } };
  const c = { ...ctx, ai: slow };
  answer = { merchant: 'slow shop', date: '2026-11-23', total: 4321 };
  const first = ingestReceiptFile(c, dir, jpg(7), 'telegram', null);
  const second = ingestReceiptFile(c, dir, jpg(7), 'telegram', null);
  setTimeout(release, 200);
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.outcome.kind, b.outcome.kind], ['waiting', 'exists']);
  const rows = await receipts();
  assert.equal(rows.length, count + 1);
  assert.equal(rows.find((x) => x.id === a.id)!.status, 'analyzed');
});

test('the bot answer is sent when reading ends; a question that did not arrive is asked again', async () => {
  await arrive(tx('2026-11-22', -61, 'BAKERY ONE'), tx('2026-11-23', -61, 'BAKERY TWO'));
  answer = { merchant: 'bakery', date: '2026-11-22', total: 61 };
  messages.length = 0;
  const broken = (async () => new Response('{"ok":false,"description":"Bad Request"}')) as typeof fetch;
  await assert.rejects(answerReceiptInChat(ctx, () => ingestReceiptFile(ctx, dir, jpg(8), 'telegram', null), broken), /Bad Request/);
  assert.deepEqual(await matchAndAskReceipts(ctx, telegram), { matched: 0, asked: 1 });
  assert.equal(messages[0]!.reply_markup!.inline_keyboard.length, 2);
  messages.length = 0;
  await answerReceiptInChat(ctx, () => ingestReceiptFile(ctx, dir, jpg(8), 'telegram', null), telegram);
  assert.deepEqual(messages.map((m) => m.text), ['🧾 הקבלה כבר קיימת']);
});

test('a link receipt marked to be read anew: replaced in place, and kept if the link no longer opens', async () => {
  const url = 'https://receipts.example.com/old-copy';
  await arrive(tx('2026-11-23', -888, 'HARDWARE'));
  answer = { merchant: 'hardware', date: '2026-11-23', total: 888, items: [{ name: 'a', amount: 888 }] };
  const first = await ingestReceiptLink(ctx, dir, url, reader, 'telegram', null);
  assert.equal(first.outcome.kind, 'matched');
  const old = (await receipts()).find((x) => x.id === first.id)!;
  const count = (await receipts()).length;
  await db.query('UPDATE receipts SET reread=true WHERE id=$1', [first.id]);
  const gone: LinkReader = async () => { throw new UserError('link_failed', 'פג'); };
  assert.equal((await ingestReceiptLink(ctx, dir, url, gone, 'telegram', null)).outcome.kind, 'failed');
  assert.ok((await receipts()).some((x) => x.id === first.id) && fs.existsSync(path.join(dir, old.file_name)));
  const anew = await ingestReceiptLink(ctx, dir, url, reader, 'telegram', null);
  assert.deepEqual(anew.outcome, { kind: 'attached', txnId: old.txn_id });
  assert.match((await receiptReply(ctx, anew)).text, /^🧾 נמצאה התאמה[\s\S]*HARDWARE/);
  assert.equal((await receipts()).length, count);
  assert.ok(!fs.existsSync(path.join(dir, old.file_name)));
  assert.equal((await ingestReceiptLink(ctx, dir, url, reader, 'telegram', null)).outcome.kind, 'exists');
});
