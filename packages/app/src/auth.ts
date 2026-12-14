/**
 * Access control (plan §14.3): one-time device pairing (no passwords), device tokens stored as
 * hashes, and short Telegram confirmation codes for dangerous actions only.
 */
import { numericCode, randomToken, sha256, safeEqual } from '@fintrack/crypto';
import { audit } from './audit.ts';
import type { Actor, AppContext } from './context.ts';
import { UserError } from './ops.ts';

const PAIR_TTL_MIN = 15;
const CONFIRM_TTL_MIN = 5;
const MAX_ATTEMPTS = 5;

/** Creates a pairing code (shown in Telegram / CLI / on a paired device). Returns the plaintext code once. */
export async function createPairingCode(ctx: AppContext, createdBy: 'setup' | 'telegram' | 'device' | 'cli'): Promise<{ code: string; expiresAt: string }> {
  const code = `${numericCode(4)}-${numericCode(4)}`;
  const expiresAt = new Date(ctx.now().getTime() + PAIR_TTL_MIN * 60_000).toISOString();
  await ctx.db.query('INSERT INTO pairing_codes(code_hash, user_id, created_by, expires_at) VALUES ($1,$2,$3,$4)', [sha256(code), ctx.userId, createdBy, expiresAt]);
  await audit(ctx.db, ctx.userId, { actor: 'system', action: 'pairing_code', entity: 'device', after: { createdBy, expiresAt } });
  return { code, expiresAt };
}

const PAIR_FAIL_LIMIT = 20;

/**
 * Exchange a pairing code for a long-lived device token (returned once, stored hashed).
 * Brute-force guard: wrong codes are counted globally; after PAIR_FAIL_LIMIT failures in
 * PAIR_TTL_MIN minutes every open pairing code is burned (a new one must be requested).
 */
export async function pairDevice(ctx: AppContext, code: string, name: string, userAgent: string | null): Promise<{ deviceId: string; token: string }> {
  try {
    return await pairDeviceTx(ctx, code, name, userAgent);
  } catch (e) {
    if (e instanceof UserError && e.code === 'bad_code') {
      await audit(ctx.db, ctx.userId, { actor: 'web', action: 'pair_failed', entity: 'device' });
      const n = (await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE user_id=$1 AND action='pair_failed' AND ts > now() - make_interval(mins => $2)`, [ctx.userId, PAIR_TTL_MIN])).rows[0]!.n;
      if (n >= PAIR_FAIL_LIMIT) {
        const r = await ctx.db.query('UPDATE pairing_codes SET used_at=now() WHERE user_id=$1 AND used_at IS NULL', [ctx.userId]);
        if (r.rowCount) await audit(ctx.db, ctx.userId, { actor: 'system', action: 'pairing_locked', entity: 'device', after: { failures: n, burned: r.rowCount } });
      }
    }
    throw e;
  }
}

async function pairDeviceTx(ctx: AppContext, code: string, name: string, userAgent: string | null): Promise<{ deviceId: string; token: string }> {
  return ctx.db.tx(async (q) => {
    const row = (await q.query<{ code_hash: string; expires_at: string; used_at: string | null; attempts: number }>(
      'SELECT code_hash, expires_at, used_at, attempts FROM pairing_codes WHERE code_hash=$1', [sha256(code.trim())])).rows[0];
    if (!row || row.used_at || new Date(row.expires_at) < ctx.now() || row.attempts >= MAX_ATTEMPTS) {
      throw new UserError('bad_code', 'קוד חיבור לא תקין או שפג תוקפו');
    }
    await q.query('UPDATE pairing_codes SET used_at=now() WHERE code_hash=$1', [row.code_hash]);
    const token = randomToken(32);
    const deviceId = (await q.query<{ id: string }>('INSERT INTO devices(user_id, name, token_hash, user_agent) VALUES ($1,$2,$3,$4) RETURNING id',
      [ctx.userId, name.slice(0, 80) || 'מכשיר', sha256(token), userAgent?.slice(0, 300) ?? null])).rows[0]!.id;
    await audit(q, ctx.userId, { actor: 'web', action: 'pair', entity: 'device', entityId: deviceId, after: { name } });
    return { deviceId, token };
  });
}

/** Validates a device token. Returns the device id or null. Updates last_seen at most every 5 minutes. */
export async function verifyDevice(ctx: AppContext, token: string | undefined | null): Promise<string | null> {
  if (!token || token.length < 20) return null;
  const d = (await ctx.db.query<{ id: string; last_seen_at: string | null }>('SELECT id, last_seen_at FROM devices WHERE token_hash=$1 AND revoked_at IS NULL AND user_id=$2', [sha256(token), ctx.userId])).rows[0];
  if (!d) return null;
  if (!d.last_seen_at || ctx.now().getTime() - new Date(d.last_seen_at).getTime() > 300_000) {
    await ctx.db.query('UPDATE devices SET last_seen_at=now() WHERE id=$1', [d.id]);
  }
  return d.id;
}

export async function revokeDevice(ctx: AppContext, deviceId: string, actor: Actor): Promise<void> {
  await ctx.db.query('UPDATE devices SET revoked_at=now() WHERE id=$1 AND user_id=$2', [deviceId, ctx.userId]);
  await audit(ctx.db, ctx.userId, { actor, action: 'revoke', entity: 'device', entityId: deviceId });
}

/**
 * Telegram confirmation for a dangerous action. The code is bound to the exact request payload,
 * so a code issued for "delete account A" cannot confirm "export everything".
 */
export async function createConfirmCode(ctx: AppContext, action: string, payload: unknown): Promise<{ id: string; code: string }> {
  const code = numericCode(6);
  const id = (await ctx.db.query<{ id: string }>(
    'INSERT INTO confirm_codes(user_id, action, payload_hash, code_hash, expires_at) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [ctx.userId, action, sha256(JSON.stringify(payload ?? null)), sha256(code), new Date(ctx.now().getTime() + CONFIRM_TTL_MIN * 60_000).toISOString()])).rows[0]!.id;
  return { id, code };
}

export async function verifyConfirmCode(ctx: AppContext, id: string, code: string, action: string, payload: unknown): Promise<void> {
  await ctx.db.tx(async (q) => {
    const c = (await q.query<{ action: string; payload_hash: string; code_hash: string; expires_at: string; used_at: string | null; attempts: number }>(
      'SELECT action, payload_hash, code_hash, expires_at, used_at, attempts FROM confirm_codes WHERE id=$1 AND user_id=$2 FOR UPDATE', [id, ctx.userId])).rows[0];
    if (!c || c.used_at || new Date(c.expires_at) < ctx.now() || c.attempts >= MAX_ATTEMPTS) throw new UserError('confirm_expired', 'קוד האישור פג או לא קיים – בקש קוד חדש');
    if (c.action !== action || c.payload_hash !== sha256(JSON.stringify(payload ?? null))) throw new UserError('confirm_mismatch', 'הקוד שייך לפעולה אחרת');
    if (!safeEqual(c.code_hash, sha256(String(code).trim()))) {
      await q.query('UPDATE confirm_codes SET attempts = attempts + 1 WHERE id=$1', [id]);
      throw new UserError('confirm_wrong', 'קוד שגוי');
    }
    await q.query('UPDATE confirm_codes SET used_at=now() WHERE id=$1', [id]);
  });
}

/** MCP tokens: created only after a Telegram confirmation, stored hashed. */
export async function createMcpToken(ctx: AppContext, name: string, expiresDays: number | null): Promise<{ id: string; token: string }> {
  const token = `ftmcp_${randomToken(32)}`;
  const id = (await ctx.db.query<{ id: string }>('INSERT INTO mcp_tokens(user_id, name, token_hash, expires_at) VALUES ($1,$2,$3,$4) RETURNING id',
    [ctx.userId, name, sha256(token), expiresDays ? new Date(ctx.now().getTime() + expiresDays * 86400_000).toISOString() : null])).rows[0]!.id;
  await audit(ctx.db, ctx.userId, { actor: 'web', action: 'create', entity: 'mcp_token', entityId: id, after: { name, expiresDays } });
  return { id, token };
}

export async function verifyMcpToken(ctx: AppContext, token: string | undefined): Promise<{ id: string; name: string } | null> {
  if (!token?.startsWith('ftmcp_')) return null;
  const r = (await ctx.db.query<{ id: string; name: string }>(
    'SELECT id, name FROM mcp_tokens WHERE token_hash=$1 AND user_id=$2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())', [sha256(token), ctx.userId])).rows[0];
  if (r) await ctx.db.query('UPDATE mcp_tokens SET last_used_at=now() WHERE id=$1', [r.id]);
  return r ?? null;
}
