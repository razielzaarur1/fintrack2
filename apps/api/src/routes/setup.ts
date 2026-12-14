/**
 * First-run wizard (plan §24.4): Telegram bot + owner detection, optional Gemini key, TMA URL.
 * Available ONLY until setup completes; the browser that finishes it is paired automatically.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createPairingCode, pairDevice, patchSettings, setSecret, telegramCall, UserError } from '@fintrack/app';
import { geminiProvider } from '@fintrack/ai';
import { safeEqual } from '@fintrack/crypto';
import type { ApiDeps } from '../deps.ts';
import { h, parse } from '../http.ts';
import { DEVICE_COOKIE, setupRequired } from '../server.ts';

/** Telegram failures as clear Hebrew messages (400) instead of a generic 500. */
export async function tg(token: string, method: string, body: Record<string, unknown>): Promise<unknown> {
  const t0 = Date.now();
  try {
    return await telegramCall(token, method, body);
  } catch (e) {
    const m = (e as Error).message ?? '';
    const cause = (e as { cause?: { code?: string } }).cause?.code ?? '';
    // Diagnostics only: never the token itself (bot id = the part before ':').
    console.warn(JSON.stringify({ level: 'warn', msg: 'setup telegram call failed', method, botId: token.split(':')[0], tokenLen: token.length, name: (e as Error).name, cause, detail: m.replace(token, '<token>').slice(0, 160), ms: Date.now() - t0 }));
    if ((e as Error).name === 'TimeoutError' || /abort|timeout|fetch failed/i.test(m)) throw new UserError('telegram_timeout', 'אין תשובה מטלגרם. בדוק חיבור אינטרנט ונסה שוב בעוד דקה.');
    const retry = /retry after (\d+)/.exec(m)?.[1];
    if (retry) throw new UserError('telegram_rate', `טלגרם מגביל זמנית את הבוט הזה. נסה שוב בעוד ${retry} שניות.`);
    if (/Conflict/i.test(m)) throw new UserError('telegram_conflict', 'תוכנה אחרת כבר קוראת הודעות של הבוט הזה (למשל המערכת הישנה עם אותו טוקן). צור בוט חדש ב-BotFather, או עצור את התוכנה האחרת ונסה שוב בעוד דקה.');
    if (/Unauthorized|Not Found/i.test(m)) throw new UserError('telegram_token', 'הטוקן לא תקין או בוטל. העתק אותו שוב מ-BotFather.');
    throw new UserError('telegram_error', `שגיאה מטלגרם: ${m.replace(/^telegram \w+: /, '')}`);
  }
}

/** Find the owner's private /start message and bind this Telegram account (used by the wizard and by Settings). */
export async function detectTelegramOwner(ctx: ApiDeps['ctx']): Promise<{ name: string; telegramUserId: string }> {
  const tok = (await ctx.db.query<{ value_enc: string }>(`SELECT value_enc FROM secrets WHERE name='telegram_bot_token'`)).rows[0];
  if (!tok) throw new UserError('no_token', 'קודם הזן טוקן בוט');
  const token = ctx.cipher.decrypt(tok.value_enc)!;
  const updates = (await tg(token, 'getUpdates', { timeout: 0, allowed_updates: ['message'] })) as { message?: { chat: { id: number; type: string }; from: { id: number; first_name?: string } } }[];
  const last = [...updates].reverse().find((u) => u.message?.chat.type === 'private');
  if (!last?.message) throw new UserError('no_start', 'לא נמצאה הודעה. שלח /start לבוט ונסה שוב.');
  await ctx.db.query(`INSERT INTO telegram_identity(user_id, telegram_user_id, chat_id) VALUES ($1,$2,$3)
    ON CONFLICT (user_id) DO UPDATE SET telegram_user_id=EXCLUDED.telegram_user_id, chat_id=EXCLUDED.chat_id, verified_at=now()`,
    [ctx.userId, String(last.message.from.id), String(last.message.chat.id)]);
  await tg(token, 'sendMessage', { chat_id: last.message.chat.id, text: '✅ FinTrack מחובר לחשבון הטלגרם הזה בלבד.' });
  return { name: last.message.from.first_name ?? '', telegramUserId: String(last.message.from.id) };
}

export async function setupRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;
  const guard = async (req: FastifyRequest) => {
    if (!(await setupRequired(deps))) throw new UserError('setup_done', 'ההגדרה הראשונית כבר הושלמה');
    // Only whoever has the link from the server's log may set up a new install (otherwise: the first one to reach the port).
    const t = req.headers['x-setup-token'];
    if (deps.setupToken && (typeof t !== 'string' || !safeEqual(t, deps.setupToken))) {
      throw new UserError('setup_token', 'ההגדרה הראשונית נפתחת רק מהקישור שהשרת מדפיס. הרץ בשרת: docker compose -p ft2 logs api | grep setup');
    }
  };

  app.get('/api/setup/status', h(async () => {
    const tg = await ctx.db.query('SELECT 1 FROM telegram_identity LIMIT 1');
    const gem = await ctx.db.query(`SELECT 1 FROM secrets WHERE name='gemini_api_key'`);
    const tok = await ctx.db.query(`SELECT 1 FROM secrets WHERE name='telegram_bot_token'`);
    return { setupRequired: await setupRequired(deps), telegramToken: !!tok.rowCount, telegramOwner: !!tg.rowCount, gemini: !!gem.rowCount };
  }));

  app.post('/api/setup/telegram', h(async (req) => {
    await guard(req);
    const { token } = parse(z.object({ token: z.string().regex(/^\d+:[\w-]{30,}$/, 'טוקן בוט לא תקין') }), req.body);
    // Same token as already saved → no need to ask Telegram again (it throttles repeated getMe).
    const saved = (await ctx.db.query<{ value_enc: string }>(`SELECT value_enc FROM secrets WHERE name='telegram_bot_token'`)).rows[0];
    if (saved && ctx.cipher.decrypt(saved.value_enc) === token) return { botUsername: '', next: 'הטוקן הזה כבר שמור. שלח /start לבוט ולחץ "זהה אותי"' };
    let me: { username: string } | null = null;
    let warning: string | undefined;
    try {
      me = (await tg(token, 'getMe', {})) as { username: string };
    } catch (e) {
      // Telegram not answering / throttling is not proof the token is wrong: keep it and let the next step verify.
      if (e instanceof UserError && (e.code === 'telegram_timeout' || e.code === 'telegram_rate')) warning = e.message;
      else throw e;
    }
    // A new/changed token means a new owner detection.
    await ctx.db.query('DELETE FROM telegram_identity WHERE user_id=$1', [ctx.userId]);
    await setSecret(ctx, 'telegram_bot_token', token);
    if (!me) return { botUsername: '', warning, next: 'הטוקן נשמר, אבל טלגרם לא אישר אותו עדיין. שלח /start לבוט ולחץ "זהה אותי".' };
    return { botUsername: me.username, next: `פתח את @${me.username} בטלגרם ושלח /start, ואז לחץ "זהה אותי"` };
  }));

  app.post('/api/setup/telegram/detect', h(async (req) => {
    await guard(req);
    return detectTelegramOwner(ctx);
  }));

  app.post('/api/setup/gemini', h(async (req) => {
    await guard(req);
    const { key } = parse(z.object({ key: z.string().min(20) }), req.body);
    const models = await geminiProvider(key).listModels();
    const flash = models.find((m) => /flash/.test(m) && !/lite|image|tts|live|preview/.test(m)) ?? models[0];
    await setSecret(ctx, 'gemini_api_key', key);
    if (flash) await patchSettings(ctx, { ai: { enabled: true, models: { classify: flash, audit: flash, receipts: flash, finql: flash, coach: flash } } }, 'web');
    return { models, selected: flash ?? null };
  }));

  app.post('/api/setup/general', h(async (req) => {
    await guard(req);
    const b = parse(z.object({ tmaBaseUrl: z.string().url().startsWith('https://').or(z.literal('')).optional(), monthStartDay: z.number().int().min(1).max(31).optional() }), req.body);
    await patchSettings(ctx, { general: { ...(b.tmaBaseUrl !== undefined ? { tmaBaseUrl: b.tmaBaseUrl } : {}), ...(b.monthStartDay ? { monthStartDay: b.monthStartDay } : {}) } }, 'web');
    return { ok: true };
  }));

  app.post('/api/setup/complete', h(async (req, reply) => {
    await guard(req);
    const skip = parse(z.object({ skipTelegram: z.boolean().optional() }), req.body ?? {}).skipTelegram === true;
    const owner = await ctx.db.query('SELECT 1 FROM telegram_identity LIMIT 1');
    // Skipping is allowed (Telegram can be connected later in Settings). Without Telegram no confirmation code can be
    // delivered, so dangerous actions (hard delete, new MCP token, pairing another device…) stay locked – fail closed.
    if (!owner.rowCount && !skip) throw new UserError('no_owner', 'חובה לחבר את חשבון הטלגרם שלך לפני הסיום, או לבחור "דלג על טלגרם"');
    // Skipped Telegram: drop any unverified token so the bot service doesn't poll with it.
    if (!owner.rowCount) await ctx.db.query(`DELETE FROM secrets WHERE name='telegram_bot_token'`);
    const { code } = await createPairingCode(ctx, 'setup');
    const { token } = await pairDevice(ctx, code, 'המכשיר שהגדיר את המערכת', req.headers['user-agent'] ?? null);
    await setSecret(ctx, 'setup_completed', new Date().toISOString());
    reply.setCookie(DEVICE_COOKIE, token, { httpOnly: true, secure: deps.secureCookies, sameSite: 'strict', path: '/', maxAge: 400 * 86400 });
    return { ok: true };
  }));
}
