/**
 * Telegram bot (optional – the system works without it). Talks ONLY to the API's internal
 * routes with the service token; has no DB access. Serves only the owner's Telegram account.
 * Commands: /status /sync /pair /help, receipt photos/files, inline-button callbacks.
 * The additional user's account is answered by additional-user.ts alone and never gets to the owner's handlers.
 */
import { Bot, type Context } from 'grammy';
import { readKey } from '@fintrack/crypto';
import { answerOthers } from './additional-user.ts';

const API = process.env.API_URL ?? 'http://api:4000';
// Its own secret; a key tree sealed before it existed has only the shared one.
const serviceToken = (readKey('bot_service_token', { required: false }) ?? readKey('service_token', { required: true }))!;

async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'x-service-token': serviceToken, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const json = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `API ${res.status}`);
  return json;
}

/** The bot token lives encrypted in the DB (setup wizard); the API hands it to the bot over the internal network. */
async function waitForToken(): Promise<string> {
  for (;;) {
    const r = await api<{ token: string | null }>('/api/internal/bot-token').catch(() => null);
    if (r?.token) return r.token;
    await new Promise((res) => setTimeout(res, 30_000));
  }
}

const ILS = (n: number) => `₪${n.toLocaleString('he-IL', { maximumFractionDigits: 0 })}`;

const token = await waitForToken();
const bot = new Bot(token);
let ownerId: string | null = null;

async function isOwner(ctx: Context): Promise<boolean> {
  if (!ownerId) ownerId = (await api<{ telegram_user_id: string } | null>('/api/internal/owner'))?.telegram_user_id ?? null;
  return !!ownerId && String(ctx.from?.id) === ownerId;
}

// Only the owner gets past this point. Strangers are silently ignored.
const others = answerOthers(api);
bot.use(async (ctx, next) => {
  if (await isOwner(ctx)) await next();
  else await others.handle(ctx);
});

bot.command(['start', 'help'], (ctx) => ctx.reply(
  'FinTrack 🤖\n/status – מצב החודש ויתרות אמיתיות\n/sync – סריקה עכשיו\n/pair – קוד לחיבור מכשיר חדש לאתר\nשלח תמונה/PDF של קבלה – היא תותאם לתנועה אוטומטית.',
));

bot.command('status', async (ctx) => {
  const s = await api<{ month: string; income: number; expense: number; balances: { name: string; real: number; availableCredit: number | null }[]; logins: { display_name: string; last_success_at: string | null; stopped_reason: string | null; otp_pending_since: string | null }[]; review: number }>('/api/internal/status');
  const lines = [
    `📅 חודש ${s.month}`,
    `הכנסות ${ILS(s.income)} · הוצאות ${ILS(s.expense)} · נטו ${ILS(s.income - s.expense)}`,
    ...s.balances.map((b) => `🏦 ${b.name}: ${ILS(b.real)}${b.availableCredit !== null ? ` (מסגרת פנויה ${ILS(b.availableCredit)})` : ''}`),
    ...s.logins.map((l) => `${l.stopped_reason ? '⛔' : l.otp_pending_since ? '🔑' : '✅'} ${l.display_name}: ${l.stopped_reason ? `הופסק (${l.stopped_reason})` : l.otp_pending_since ? 'מחכה לקוד באתר' : l.last_success_at ? `נסרק ${new Date(l.last_success_at).toLocaleString('he-IL')}` : 'טרם נסרק'}`),
    s.review ? `📝 ${s.review} פריטים בתור הבדיקה` : '',
  ].filter(Boolean);
  await ctx.reply(lines.join('\n'));
});

bot.command('sync', async (ctx) => {
  const r = await api<{ scheduled: number }>('/api/internal/scrape-now', { method: 'POST' });
  await ctx.reply(`🔄 ${r.scheduled} חשבונות ייסרקו בדקה הקרובה.`);
});

bot.command('pair', async (ctx) => {
  const r = await api<{ code: string; expiresAt: string }>('/api/internal/pairing-code', { method: 'POST' });
  await ctx.reply(`🔐 קוד חיבור: <code>${r.code}</code>\nתקף ל-15 דקות. הזן אותו במסך החיבור באתר.\nאם לא ביקשת – אל תשתף.`, { parse_mode: 'HTML' });
});

/** The API only takes the receipt here, and sends the answer to the chat itself: reading it can take minutes. */
function inBackground(ctx: Context, work: () => Promise<unknown>): void {
  void work()
    .catch((e: Error) => ctx.reply(`🧾 לא הצלחתי לקרוא את הקבלה: ${e.message.slice(0, 200)}`))
    .catch((e: Error) => process.stderr.write(`bot: could not answer about a receipt: ${e.message}\n`));
}

const sendReceipt = (body: { dataBase64: string } | { text: string }): Promise<unknown> => api('/api/internal/receipt', { method: 'POST', body });

async function receiptFile(ctx: Context, fileId: string): Promise<unknown> {
  const f = await ctx.api.getFile(fileId);
  // A download error would quote the address, which holds the bot token.
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(30_000) })
    .catch(() => { throw new Error('הורדת הקובץ מטלגרם נכשלה'); });
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > 10 * 1024 * 1024 ? ctx.reply('🧾 לא הצלחתי לקרוא את הקבלה: הקובץ גדול מדי (עד 10MB)') : sendReceipt({ dataBase64: buf.toString('base64') });
}

bot.on('message:photo', (ctx) => inBackground(ctx, () => receiptFile(ctx, ctx.message.photo.at(-1)!.file_id)));
bot.on('message:document', (ctx) => inBackground(ctx, () => receiptFile(ctx, ctx.message.document.file_id)));
// A message with a link, e.g. a forwarded SMS. The link may be written out, or hidden behind a word.
bot.on('message:text', (ctx) => {
  if (ctx.message.text.startsWith('/')) return;
  const hidden = ctx.message.entities?.find((e) => e.type === 'text_link');
  const written = /https?:\/\/\S+/i.test(ctx.message.text);
  const text = written ? ctx.message.text : hidden?.type === 'text_link' ? hidden.url : null;
  if (text) inBackground(ctx, () => sendReceipt({ text: text.slice(0, 4000) }));
});

bot.on('callback_query:data', async (ctx) => {
  const [action, id] = ctx.callbackQuery.data.split(/:(.*)/s) as [string, string];
  try {
    const r = await api<{ message?: string; replaceText?: string }>('/api/internal/callback', { method: 'POST', body: { action, id } });
    await ctx.answerCallbackQuery({ text: r.message ?? 'בוצע' });
    // The buttons go away. A decision is also written under the message, so the chat shows what was chosen.
    const msg = ctx.callbackQuery.message;
    const done = r.replaceText ? ctx.editMessageText(r.replaceText)
      : action.startsWith('recurring_') && msg && 'text' in msg && msg.text
        ? ctx.editMessageText(`${msg.text}\n\n✅ ${r.message ?? 'בוצע'}`, { entities: msg.entities })
        : ctx.editMessageReplyMarkup();
    await done.catch((e: Error) => process.stderr.write(`bot: could not update the message: ${e.message}\n`));
  } catch (e) {
    await ctx.answerCallbackQuery({ text: (e as Error).message.slice(0, 180) });
  }
});

bot.catch((err) => process.stderr.write(`bot error: ${err.message}\n`));

// Token replaced in settings (or setup reopened) → restart cleanly with the new one.
setInterval(() => {
  void api<{ token: string | null }>('/api/internal/bot-token').then((r) => {
    if (r.token !== token) { process.stdout.write('bot: token changed – restarting\n'); void bot.stop().finally(() => process.exit(0)); }
  }).catch(() => {});
  others.forget();
  ownerId = null; // re-read the owner (it may have been re-detected with another Telegram account)
}, 60_000).unref();

try {
  await bot.start({ allowed_updates: ['message', 'callback_query'] });
} catch (e) {
  const code = (e as { error_code?: number }).error_code;
  if (code === 409) {
    // Another getUpdates reader on this token (an old poll still open, or another program using the
    // same bot). Crash-looping would get the token rate-limited by Telegram, so wait it out first.
    process.stderr.write('bot: Telegram 409 – another program is reading this bot\'s updates (old system with the same token?). Retrying in 60s.\n');
    await new Promise((r) => setTimeout(r, 60_000));
    process.exit(1);
  }
  throw e;
}
