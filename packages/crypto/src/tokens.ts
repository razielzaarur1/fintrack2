/** Small signed tokens (HMAC-SHA256) and safe comparisons. No external JWT library needed. */
import crypto from 'node:crypto';

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function signToken(payload: Record<string, unknown>, secret: Buffer | string, ttlSec: number): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyToken<T extends Record<string, unknown>>(token: string, secret: Buffer | string): (T & { exp: number }) | null {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  if (!safeEqual(sig, expect)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof p.exp !== 'number' || p.exp < Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch {
    return null;
  }
}

/** Short numeric code (Telegram confirmation / pairing). */
export function numericCode(digits = 6): string {
  return String(crypto.randomInt(0, 10 ** digits)).padStart(digits, '0');
}

/**
 * Telegram WebApp initData verification (https://core.telegram.org/bots/webapps).
 * secret = HMAC_SHA256(key="WebAppData", msg=bot_token); hash = HMAC_SHA256(secret, data_check_string).
 */
export function verifyTelegramInitData(
  initData: string,
  botToken: string,
  opts: { maxAgeSec?: number; allowedUserId?: string | number | null } = {},
): { ok: true; userId: string } | { ok: false; reason: string } {
  if (!initData || !botToken) return { ok: false, reason: 'missing' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { ok: false, reason: 'no_hash' };
  params.delete('hash');
  const dataCheck = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expect = crypto.createHmac('sha256', secret).update(dataCheck).digest('hex');
  if (!safeEqual(hash, expect)) return { ok: false, reason: 'bad_signature' };
  const authDate = Number(params.get('auth_date'));
  const maxAge = opts.maxAgeSec ?? 3600;
  if (!Number.isFinite(authDate) || Date.now() / 1000 - authDate > maxAge) return { ok: false, reason: 'expired' };
  let userId = '';
  try {
    userId = String(JSON.parse(params.get('user') || '{}').id ?? '');
  } catch {
    return { ok: false, reason: 'bad_user' };
  }
  if (!userId) return { ok: false, reason: 'no_user' };
  if (opts.allowedUserId !== undefined && opts.allowedUserId !== null && String(opts.allowedUserId) !== userId) {
    return { ok: false, reason: 'wrong_user' };
  }
  return { ok: true, userId };
}
