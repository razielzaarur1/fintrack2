/** Request helpers: zod validation, typed errors, confirmation gate for dangerous actions. */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { UserError, verifyConfirmCode, type AppContext } from '@fintrack/app';
import { loadSettings } from '@fintrack/app';

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) throw new UserError('validation', r.error.issues.map((i) => `${i.path.join('.') || 'קלט'}: ${i.message}`).join('; '));
  return r.data;
}

export function sendError(reply: FastifyReply, e: unknown): FastifyReply {
  if (e instanceof UserError) {
    const status = e.code === 'not_found' ? 404 : e.code.startsWith('confirm') ? 403 : e.code === 'ai_budget' ? 429 : 400;
    return reply.code(status).send({ error: e.code, message: e.message });
  }
  if (e instanceof Error && /must be|invalid|Too (small|big)/.test(e.message) && e.name === 'ZodError') return reply.code(400).send({ error: 'validation', message: e.message });
  reply.log.error(e);
  return reply.code(500).send({ error: 'internal', message: 'שגיאה פנימית' });
}

/** Wrap a handler so thrown UserErrors become clean JSON responses. */
export function h<Req extends FastifyRequest = FastifyRequest>(fn: (req: Req, reply: FastifyReply) => Promise<unknown>) {
  return async (req: Req, reply: FastifyReply) => {
    try {
      const out = await fn(req, reply);
      if (reply.sent) return reply;
      return reply.send(out ?? { ok: true });
    } catch (e) {
      return sendError(reply, e);
    }
  };
}

export const ConfirmBody = z.object({ confirmId: z.string().uuid().optional(), confirmCode: z.string().optional() });

/**
 * Dangerous actions require a Telegram code bound to the exact payload (plan §14.3) –
 * only for actions listed in settings.security.telegramConfirmFor.
 */
export async function requireConfirm(ctx: AppContext, action: 'hard_delete' | 'danger_zone' | 'full_export' | 'bank_credentials' | 'mcp_token' | 'pair_device', payload: unknown, body: { confirmId?: string; confirmCode?: string }): Promise<void> {
  const s = await loadSettings(ctx.db, ctx.userId);
  if (!s.security.telegramConfirmFor.includes(action)) return;
  if (!body.confirmId || !body.confirmCode) throw new UserError('confirm_required', 'נדרש קוד אישור מטלגרם');
  await verifyConfirmCode(ctx, body.confirmId, body.confirmCode, action, payload);
}
