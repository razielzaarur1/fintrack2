import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { FieldCipher, parseDataKey, signToken, verifyToken, verifyTelegramInitData } from '../src/index.ts';

const key = parseDataKey('a'.repeat(64));

test('field encrypt/decrypt roundtrip incl. hebrew', () => {
  const c = new FieldCipher(key);
  const e = c.encrypt('שופרסל דיל 123');
  assert.ok(e?.startsWith('e2:'));
  assert.notEqual(e, c.encrypt('שופרסל דיל 123'), 'random iv');
  assert.equal(c.decrypt(e), 'שופרסל דיל 123');
  assert.equal(c.encrypt(null), null);
});

test('tampered ciphertext throws', () => {
  const c = new FieldCipher(key);
  const e = c.encrypt('secret')!;
  const buf = Buffer.from(e.slice(3), 'base64');
  buf[buf.length - 1] = buf[buf.length - 1]! ^ 1;
  assert.throws(() => c.decrypt('e2:' + buf.toString('base64')));
});

test('legacy e1 values decrypt with legacy key', () => {
  const legacy = Buffer.alloc(32, 7);
  const iv = crypto.randomBytes(16);
  const ci = crypto.createCipheriv('aes-256-cbc', legacy, iv);
  const v = 'e1:' + Buffer.concat([iv, ci.update('ישן', 'utf8'), ci.final()]).toString('base64');
  assert.equal(new FieldCipher(key, legacy).decrypt(v), 'ישן');
  assert.throws(() => new FieldCipher(key).decrypt(v));
});

test('json + blind index deterministic', () => {
  const c = new FieldCipher(key);
  assert.deepEqual(c.decryptJson(c.encryptJson({ a: 1, b: 'ב' })), { a: 1, b: 'ב' });
  assert.equal(c.blindIndex('shufersal'), c.blindIndex('shufersal'));
  assert.notEqual(c.blindIndex('shufersal'), c.blindIndex('rami levy'));
});

test('signed tokens expire and reject tampering', () => {
  const t = signToken({ sub: 'x' }, 's', 60);
  assert.equal(verifyToken(t, 's')?.sub, 'x');
  assert.equal(verifyToken(t, 'other'), null);
  assert.equal(verifyToken(signToken({ sub: 'x' }, 's', -1), 's'), null);
});

test('telegram initData verification', () => {
  const bot = '123:ABC';
  const user = JSON.stringify({ id: 42, first_name: 'R' });
  const auth = String(Math.floor(Date.now() / 1000));
  const fields: Record<string, string> = { auth_date: auth, query_id: 'q', user };
  const dc = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(bot).digest();
  const hash = crypto.createHmac('sha256', secret).update(dc).digest('hex');
  const init = new URLSearchParams({ ...fields, hash }).toString();
  assert.deepEqual(verifyTelegramInitData(init, bot, { allowedUserId: 42 }), { ok: true, userId: '42' });
  assert.equal(verifyTelegramInitData(init, bot, { allowedUserId: 7 }).ok, false);
  assert.equal(verifyTelegramInitData(init, '999:X').ok, false);
});
