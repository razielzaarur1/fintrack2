/** Device pairing, devices list/revoke, Telegram confirmation codes, MCP tokens. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, createConfirmCode, createMcpToken, createPairingCode, escapeHtml, pairDevice, revokeDevice } from '@fintrack/app';
import type { ApiDeps } from '../deps.ts';
import { ConfirmBody, h, parse, requireConfirm } from '../http.ts';
import { DEVICE_COOKIE } from '../server.ts';

const ACTIONS = ['hard_delete', 'danger_zone', 'full_export', 'bank_credentials', 'mcp_token', 'pair_device'] as const;
const ACTION_HE: Record<(typeof ACTIONS)[number], string> = {
  hard_delete: 'מחיקה לצמיתות', danger_zone: 'פעולה באזור הסכנה', full_export: 'ייצוא מלא של הנתונים', bank_credentials: 'שינוי פרטי התחברות לבנק',
  mcp_token: 'יצירת טוקן MCP ל-Claude', pair_device: 'חיבור מכשיר חדש',
};

export async function authRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  app.get('/api/auth/status', h(async (req) => {
    const tok = (req.cookies as Record<string, string | undefined>)[DEVICE_COOKIE];
    return { paired: !!tok && !!(await (await import('@fintrack/app')).verifyDevice(ctx, tok)) };
  }));

  app.post('/api/auth/pair', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, h(async (req, reply) => {
    const b = parse(z.object({ code: z.string().regex(/^\d{4}-\d{4}$/, 'קוד בפורמט 1234-5678'), name: z.string().min(1).max(80) }), req.body);
    const { deviceId, token } = await pairDevice(ctx, b.code, b.name, req.headers['user-agent'] ?? null);
    reply.setCookie(DEVICE_COOKIE, token, { httpOnly: true, secure: deps.secureCookies, sameSite: 'strict', path: '/', maxAge: 400 * 86400 });
    await deps.sendTelegram(`🔐 מכשיר חדש חובר: ${escapeHtml(b.name)}`);
    return { deviceId };
  }));

  app.post('/api/auth/logout', h(async (req, reply) => {
    if (req.deviceId) await revokeDevice(ctx, req.deviceId, 'web');
    reply.clearCookie(DEVICE_COOKIE, { path: '/' });
    return { ok: true };
  }));

  app.get('/api/devices', h(async (req) => {
    const rows = (await ctx.db.query('SELECT id, name, user_agent, created_at, last_seen_at, revoked_at FROM devices WHERE user_id=$1 ORDER BY created_at DESC', [ctx.userId])).rows;
    return rows.map((r) => ({ ...r, current: r.id === req.deviceId }));
  }));

  app.delete('/api/devices/:id', h(async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    await revokeDevice(ctx, id, 'web');
    return { ok: true };
  }));

  /** A paired device can show a pairing code / QR for another device (needs Telegram confirmation). */
  app.post('/api/devices/pairing-code', h(async (req) => {
    const b = parse(ConfirmBody, req.body ?? {});
    await requireConfirm(ctx, 'pair_device', {}, b);
    return createPairingCode(ctx, 'device');
  }));

  /** Ask Telegram for a confirmation code bound to (action, payload). */
  app.post('/api/confirm/request', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, h(async (req) => {
    const b = parse(z.object({ action: z.enum(ACTIONS), payload: z.unknown() }), req.body);
    const { id, code } = await createConfirmCode(ctx, b.action, b.payload ?? null);
    const sent = await deps.sendTelegram(`🔑 קוד אישור ל${ACTION_HE[b.action]}: <code>${code}</code>\nתקף ל-5 דקות. אם לא ביקשת – התעלם.`);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'confirm_requested', entity: 'confirm', entityId: id, after: { action: b.action, sent } });
    return { confirmId: id, sent };
  }));

  app.get('/api/mcp-tokens', h(async () => (await ctx.db.query('SELECT id, name, created_at, expires_at, revoked_at, last_used_at FROM mcp_tokens WHERE user_id=$1 ORDER BY created_at DESC', [ctx.userId])).rows));

  app.post('/api/mcp-tokens', h(async (req) => {
    const b = parse(ConfirmBody.extend({ name: z.string().min(1).max(60), expiresDays: z.number().int().min(1).max(3650).nullable().default(null) }), req.body);
    await requireConfirm(ctx, 'mcp_token', { name: b.name }, b);
    return createMcpToken(ctx, b.name, b.expiresDays);
  }));

  app.delete('/api/mcp-tokens/:id', h(async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    await ctx.db.query('UPDATE mcp_tokens SET revoked_at=now() WHERE id=$1 AND user_id=$2', [id, ctx.userId]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'revoke', entity: 'mcp_token', entityId: id });
    return { ok: true };
  }));
}
