/**
 * Messages from anyone who is not the owner. Two things are answered, only in a private chat:
 * the owner's one-time link (connects that account as an additional user), and that account's /pair and /help.
 * There is no status, no scan, no receipts and no buttons here.
 */
import type { Context } from 'grammy';

type Api = <T>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;

const HELP = 'FinTrack 🤖\nכאן מגיעות הודעות על תנועות חדשות.\n/pair – קוד חד-פעמי לחיבור מכשיר לאתר\n/help – ההודעה הזו';

export function answerOthers(api: Api): { handle: (ctx: Context) => Promise<void>; forget: () => void } {
  // Remembered for a minute, so that a stranger writing again and again does not load the API.
  let known: Set<string> | null = null;
  let invites = new Map<string, number>();
  return {
    forget: () => { known = null; invites = new Map(); },
    async handle(ctx) {
      const text = ctx.message?.text;
      if (!text || !ctx.from || ctx.from.is_bot || ctx.chat?.type !== 'private') return;
      const userId = String(ctx.from.id);
      const invite = /^\/start join_([\w-]{32})$/.exec(text)?.[1];
      if (invite) {
        const tries = (invites.get(userId) ?? 0) + 1;
        invites.set(userId, tries);
        if (tries > 3 || invites.size > 50) return;
        const name = [ctx.from.first_name, ctx.from.last_name, ctx.from.username ? `(@${ctx.from.username})` : ''].filter(Boolean).join(' ').slice(0, 200);
        const r = await api<{ joined: boolean; taken?: boolean }>('/api/internal/member/join', { method: 'POST', body: { token: invite, userId, chatId: String(ctx.chat.id), name } });
        known = null;
        if (r.joined) await ctx.reply(`החשבון חובר ✅\n\n${HELP}`);
        else if (r.taken) await ctx.reply('חשבון הטלגרם הזה כבר מחובר למשתמש נוסף אחר.');
        return;
      }
      known ??= new Set((await api<{ telegramUserIds: string[] }>('/api/internal/member')).telegramUserIds);
      if (!known.has(userId)) return;
      if (/^\/(start|help)\b/.test(text)) await ctx.reply(HELP);
      else if (/^\/pair\b/.test(text)) {
        const r = await api<{ code: string }>('/api/internal/member/code', { method: 'POST', body: { userId } });
        await ctx.reply(`🔐 קוד חיבור: <code>${r.code}</code>\nתקף ל-15 דקות ולמכשיר אחד. מזינים אותו במסך הכניסה לאתר.\nלא להעביר את הקוד לאף אחד.`, { parse_mode: 'HTML' });
      }
    },
  };
}
