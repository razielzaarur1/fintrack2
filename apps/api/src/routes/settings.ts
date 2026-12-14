/** Settings (typed, PATCH-merge, history, revert) + write-only secrets. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, getSecret, loadSettings, noticeHtml, patchSettings, sampleNotice, revertSettings, setSecret, UserError, verifyConfirmCode } from '@fintrack/app';
import { geminiProvider } from '@fintrack/ai';
import { todayIn } from '@fintrack/core';
import { mergeSettings, type Settings, type SettingsPatch } from '@fintrack/contracts';
import type { ApiDeps } from '../deps.ts';
import { ConfirmBody, h, parse } from '../http.ts';
import { detectTelegramOwner, tg } from './setup.ts';

const SECRET_NAMES = ['gemini_api_key', 'telegram_bot_token'] as const;

export async function settingsRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  app.get('/api/settings', h(async () => loadSettings(ctx.db, ctx.userId)));

  /**
   * Removing an action from security.telegramConfirmFor weakens protection, so it ALWAYS needs a
   * Telegram code (action danger_zone, payload = the sorted removed actions) – regardless of the
   * current list. Otherwise any paired device could empty the list and then skip every code.
   */
  /**
   * Once an owner is bound, the Telegram channel (the bot and whose account it answers) is changed only with a code sent
   * through that channel – regardless of security.telegramConfirmFor. Otherwise one paired device could point the bot at
   * its own account and then receive every confirmation code. Lost access to Telegram: scripts/reset-telegram.ts on the server.
   */
  const confirmTelegramChange = async (b: { confirmId?: string; confirmCode?: string }): Promise<void> => {
    const owner = await ctx.db.query('SELECT 1 FROM telegram_identity WHERE user_id=$1', [ctx.userId]);
    if (!owner.rowCount) return;
    if (!b.confirmId || !b.confirmCode) throw new UserError('confirm_required', 'שינוי חיבור הטלגרם דורש קוד אישור מהבוט הנוכחי');
    await verifyConfirmCode(ctx, b.confirmId, b.confirmCode, 'danger_zone', { telegram: 'change' });
  };

  const removedConfirmations = (before: Settings, after: Settings): string[] =>
    before.security.telegramConfirmFor.filter((a) => !after.security.telegramConfirmFor.includes(a)).sort();

  app.patch('/api/settings', h(async (req) => {
    const before = await loadSettings(ctx.db, ctx.userId);
    let after: Settings;
    try {
      after = mergeSettings(before, req.body as SettingsPatch);
    } catch (e) {
      throw new UserError('validation', `ערך לא תקין: ${(e as Error).message.slice(0, 300)}`);
    }
    const removed = removedConfirmations(before, after);
    if (removed.length) {
      const id = req.headers['x-confirm-id'];
      const code = req.headers['x-confirm-code'];
      if (typeof id !== 'string' || typeof code !== 'string' || !id || !code) throw new UserError('confirm_required', 'הסרת הגנת קוד טלגרם דורשת קוד אישור מטלגרם');
      await verifyConfirmCode(ctx, id, code, 'danger_zone', { removeConfirm: removed });
    }
    return patchSettings(ctx, req.body as SettingsPatch, 'web');
  }));

  app.get('/api/settings/history', h(async () => (await ctx.db.query('SELECT id, grp, before, after, actor, changed_at FROM settings_history WHERE user_id=$1 ORDER BY id DESC LIMIT 200', [ctx.userId])).rows));

  app.post('/api/settings/history/:id/revert', h(async (req) => {
    const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
    const row = (await ctx.db.query<{ grp: string; before: unknown }>('SELECT grp, before FROM settings_history WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
    if (row?.grp === 'security') {
      const before = await loadSettings(ctx.db, ctx.userId);
      if (removedConfirmations(before, mergeSettings(before, { security: (row.before ?? null) as SettingsPatch['security'] })).length) {
        throw new UserError('confirm_use_security_tab', 'ההחזרה הזו מסירה הגנת קוד טלגרם. בצע את השינוי בלשונית "אבטחה" (נדרש קוד אישור).');
      }
    }
    return revertSettings(ctx, id, 'web');
  }));

  /** Which secrets are set – never their values. */
  app.get('/api/secrets', h(async () => {
    const out: Record<string, { set: boolean; hint: string | null }> = {};
    for (const n of SECRET_NAMES) {
      const v = await getSecret(ctx, n);
      out[n] = { set: !!v, hint: v ? `••••${v.slice(-4)}` : null };
    }
    return out;
  }));

  app.put('/api/secrets/:name', h(async (req) => {
    const { name } = parse(z.object({ name: z.enum(SECRET_NAMES) }), req.params);
    const { value, ...confirm } = parse(ConfirmBody.extend({ value: z.string().min(10).nullable() }), req.body);
    // The bot is where every confirmation code goes: changing or removing it is confirmed through the bot in use now.
    if (name === 'telegram_bot_token') await confirmTelegramChange(confirm);
    if (value && name === 'gemini_api_key') await geminiProvider(value).listModels(); // real check
    if (value && name === 'telegram_bot_token') await tg(value, 'getMe', {});
    // A new/removed bot token means the owner must be detected again (and the bot stays idle until then).
    if (name === 'telegram_bot_token') await ctx.db.query('DELETE FROM telegram_identity WHERE user_id=$1', [ctx.userId]);
    await setSecret(ctx, name, value);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: value ? 'set' : 'clear', entity: 'secret', entityId: name });
    return { ok: true };
  }));

  app.get('/api/ai/models', h(async () => {
    const key = await getSecret(ctx, 'gemini_api_key');
    if (!key) throw new UserError('ai_not_configured', 'לא הוגדר מפתח Gemini');
    return (ctx.ai ?? geminiProvider(key)).listModels();
  }));

  /** Which Gemini model each task uses right now (automatic by task + remaining quota) and the manual choice. */
  app.get('/api/ai/router', h(async () => {
    const { aiRouterStatus, availableModels, modelStates } = await import('@fintrack/app');
    const key = await getSecret(ctx, 'gemini_api_key');
    if (!key && !ctx.ai) throw new UserError('ai_not_configured', 'לא הוגדר מפתח Gemini');
    const p = ctx.ai ?? geminiProvider(key!);
    const models = (await availableModels(ctx, p)).filter((m) => /^gemini/.test(m));
    return { tasks: await aiRouterStatus(ctx), models: await modelStates(ctx, models) };
  }));

  app.get('/api/ai/usage', h(async () => (await ctx.db.query(
    `SELECT purpose, model, count(*)::int AS calls, sum(input_tokens)::int AS input_tokens, sum(output_tokens)::int AS output_tokens, round(sum(cost_usd)::numeric, 4)::float8 AS cost_usd
     FROM ai_usage WHERE ts > now() - interval '30 days' GROUP BY 1,2 ORDER BY 1`)).rows));

  /** Bind the owner's Telegram account after setup (e.g. when the wizard step was skipped). */
  app.post('/api/telegram/detect', h(async (req) => {
    await confirmTelegramChange(parse(ConfirmBody, req.body ?? {}));
    return detectTelegramOwner(ctx);
  }));

  app.post('/api/telegram/test', h(async () => {
    const s = await loadSettings(ctx.db, ctx.userId);
    return { sent: await deps.sendTelegram(noticeHtml(sampleNotice(todayIn(s.general.timezone, ctx.now())))) };
  }));
}
