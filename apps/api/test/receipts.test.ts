import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { createTestDb } from '@fintrack/db/testing';
import { bootstrap, type Db } from '@fintrack/db';
import { FieldCipher, parseDataKey } from '@fintrack/crypto';
import { createPairingCode, pairDevice, setSecret, silentLogger, UserError, type AppContext } from '@fintrack/app';
import { buildServer } from '../src/server.ts';
import { buildTmaServer } from '../src/tma.ts';
import { receiptFileUrl } from '../src/routes/receipts.ts';
import { httpLinkReader } from '../src/link-reader.ts';
import { imageToPdf } from '../src/image-pdf.ts';
import type { ApiDeps } from '../src/deps.ts';

let db: Db;
let ctx: AppContext;
let api: FastifyInstance;
let tma: FastifyInstance;
let cookie: string;
let dir: string;
const chat: string[] = [];
/** The bot's answer is sent after the request was accepted. */
async function nextAnswer(): Promise<string> {
  for (let i = 0; i < 300 && !chat.length; i++) await new Promise((r) => setTimeout(r, 10));
  return chat.shift() ?? 'no answer';
}
const service = { 'x-service-token': 'svc-token-1234567890' };

before(async () => {
  db = await createTestDb();
  const userId = await db.tx((q) => bootstrap(q));
  ctx = { db, cipher: new FieldCipher(parseDataKey('2'.repeat(64))), userId, log: silentLogger, now: () => new Date() };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-receipts-'));
  const deps: ApiDeps = {
    ctx, readonly: db, credsPublicPem: 'unused', serviceToken: service['x-service-token'], uploadsDir: dir, secureCookies: false, sendTelegram: async () => true,
    telegramFetch: (async (_url: string | URL, init?: RequestInit) => { chat.push(JSON.parse(String(init!.body)).text); return new Response('{"ok":true,"result":{}}'); }) as typeof fetch,
    linksSubnet: '10.231.0.0/28', readLink: async () => ({ text: 'x'.repeat(50), pdf: Buffer.from('%PDF-1.4\n%%EOF\n') }),
  };
  api = await buildServer(deps);
  tma = await buildTmaServer(deps, null);
  await setSecret(ctx, 'setup_completed', 'yes');
  await setSecret(ctx, 'telegram_bot_token', '1:test-token-for-the-fake-api');
  await db.query('INSERT INTO telegram_identity(user_id, telegram_user_id, chat_id) VALUES ($1,1,1)', [userId]);
  const { code } = await createPairingCode(ctx, 'cli');
  cookie = `ft_dev=${(await pairDevice(ctx, code, 'test', 'node')).token}`;
});
after(async () => { await api.close(); await tma.close(); await db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('nothing is accepted from the link reader\'s network, whatever the request says about itself', async () => {
  for (const remoteAddress of ['10.231.0.3', '::ffff:10.231.0.14']) {
    for (const url of ['/health', '/api/internal/bot-token', '/api/settings']) {
      const r = await api.inject({ url, remoteAddress, headers: { ...service, cookie, 'x-forwarded-for': '192.168.1.5' } });
      assert.equal(r.statusCode, 403, `${remoteAddress} ${url}`);
    }
    assert.equal((await tma.inject({ url: '/tma/index.html', remoteAddress })).statusCode, 403);
  }
  assert.equal((await api.inject({ url: '/health', remoteAddress: '10.231.0.17' })).statusCode, 200);
});

test('a link or a file from the bot, even over 2MB, is accepted at once and answered in the chat', async () => {
  const link = await api.inject({ method: 'POST', url: '/api/internal/receipt', headers: service, payload: { text: 'קבלה: https://receipts.example.com/a1' } });
  assert.equal(link.statusCode, 200, link.body);
  assert.deepEqual(link.json(), { accepted: true });
  assert.equal(await nextAnswer(), '🧾 לא הצלחתי לקרוא את הקבלה: ה-AI כבוי בהגדרות');
  const big = Buffer.alloc(4 * 1024 * 1024); big.set([0xff, 0xd8, 0xff]);
  const file = await api.inject({ method: 'POST', url: '/api/internal/receipt', headers: service, payload: { dataBase64: big.toString('base64') } });
  assert.equal(file.statusCode, 200, file.body.slice(0, 200));
  await nextAnswer();
  const bad = await api.inject({ method: 'POST', url: '/api/internal/receipt', headers: service, payload: { dataBase64: Buffer.from('plain text').toString('base64') } });
  assert.equal(bad.statusCode, 200);
  assert.match(await nextAnswer(), /^🧾 לא הצלחתי לקרוא את הקבלה: סוג קובץ לא נתמך/);
});

test('a link added from a transaction is attached to it and shown with the link and a PDF copy', async () => {
  const added = await api.inject({ method: 'POST', url: '/api/receipts/link', headers: { cookie }, payload: { text: 'https://receipts.example.com/a2' } });
  assert.equal(added.statusCode, 200, added.body);
  const got = (await api.inject({ url: `/api/receipts/${added.json().id}`, headers: { cookie } })).json();
  assert.equal(got.link, 'https://receipts.example.com/a2');
  assert.equal(got.mime, 'application/pdf');
  assert.equal(got.url_enc, undefined);
  const bad = await api.inject({ method: 'POST', url: '/api/receipts/link', headers: { cookie }, payload: { text: 'http://receipts.example.com/a3' } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().message, /https/);
});

const chunk = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, 'latin1');
  return Buffer.concat([head, body, Buffer.alloc(4)]);
};
function png(width: number, height: number, color: number, lines: number[][]): Buffer {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = color;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.from(lines.flat()))), chunk('IEND', Buffer.alloc(0))]);
}
/** Every entry of the PDF's index must point at its object. */
function checkXref(pdf: Buffer) {
  const text = pdf.toString('latin1');
  const at = Number(/startxref\n(\d+)/.exec(text)![1]);
  assert.ok(text.slice(at).startsWith('xref'));
  [...text.slice(at).matchAll(/^(\d{10}) 00000 n $/gm)].forEach((m, i) => assert.ok(text.slice(Number(m[1])).startsWith(`${i + 1} 0 obj`), `object ${i + 1}`));
}

test('a PNG opens as a PDF; transparency is placed on white; what cannot be converted is shown as it is', async () => {
  const solid = imageToPdf(png(2, 1, 2, [[0, 255, 0, 0, 0, 0, 255]]), 'image/png')!;
  checkXref(solid);
  assert.match(solid.toString('latin1'), /\/MediaBox \[0 0 595 297\.5\][\s\S]*\/Predictor 15 \/Colors 3/);
  // Two pixels, black: one solid, one fully transparent (filter 1 = difference from the pixel to the left).
  const clear = imageToPdf(png(2, 1, 6, [[1, 0, 0, 0, 255, 0, 0, 0, 1]]), 'image/png')!;
  const stream = clear.subarray(clear.indexOf('stream\n', clear.indexOf('/Subtype /Image')) + 7, clear.lastIndexOf('\nendstream'));
  assert.deepEqual([...zlib.inflateSync(stream)], [0, 0, 0, 255, 255, 255]);
  assert.equal(imageToPdf(Buffer.from('RIFF0000WEBP'), 'image/webp'), null);
  assert.equal(imageToPdf(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg'), null);

  fs.writeFileSync(path.join(dir, 'shot.png'), png(2, 1, 2, [[0, 255, 0, 0, 0, 0, 255]]));
  const id = (await db.query<{ id: string }>(`INSERT INTO receipts(user_id, file_name, mime, size_bytes, sha256) VALUES ($1,'shot.png','image/png',1,'h') RETURNING id`, [ctx.userId])).rows[0]!.id;
  const url = receiptFileUrl('/api/receipt-file', id);
  const asPdf = await api.inject({ url: `${url}&pdf=1`, headers: { cookie } });
  assert.equal(asPdf.headers['content-type'], 'application/pdf');
  assert.equal(asPdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await api.inject({ url, headers: { cookie } })).headers['content-type'], 'image/png', 'the original is kept');
});

test('what the link reader answers becomes a page, a file or a readable reason', async () => {
  const reader = (body: unknown, status = 200) => httpLinkReader('http://linkreader:4300', (async () => new Response(JSON.stringify(body), { status })) as typeof fetch);
  assert.deepEqual(await reader({ fileBase64: Buffer.from('abc').toString('base64') })('https://a.example.com/'), { file: Buffer.from('abc') });
  await assert.rejects(reader({ error: 'timeout' }, 422)('https://a.example.com/'), (e: Error) => e instanceof UserError && e.message === 'הדף לא נטען בזמן');
  await assert.rejects(httpLinkReader('http://linkreader:4300', (async () => { throw new Error('connect https://a.example.com/'); }) as typeof fetch)('https://a.example.com/'), /לא זמין/);
});
