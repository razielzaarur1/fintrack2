/**
 * Minimal Telegram Bot API client (sending only). Used by the worker's notification dispatcher
 * and by the API for confirmation codes. Receiving updates is the bot app's job.
 */
import type { AppContext } from './context.ts';
import { getSecret } from './ai-service.ts';
import type { Notice } from './notify.ts';
import type { RenderedNotice } from './notice-render.ts';
import { loadSettings } from './settings.ts';

export interface TelegramTarget {
  token: string;
  chatId: string;
}

export async function telegramTarget(ctx: AppContext): Promise<TelegramTarget | null> {
  const token = await getSecret(ctx, 'telegram_bot_token');
  const id = (await ctx.db.query<{ chat_id: string }>('SELECT chat_id FROM telegram_identity WHERE user_id=$1', [ctx.userId])).rows[0];
  return token && id ? { token, chatId: id.chat_id } : null;
}

export class TelegramError extends Error {
  /** Seconds Telegram asked to wait before trying again (rate limit). */
  readonly retryAfter: number;
  constructor(message: string, retryAfter = 0) { super(message); this.retryAfter = retryAfter; }
}

/**
 * One Bot API call. Network failures/timeouts (often a stale pooled connection) are retried
 * on a fresh connection: 2 attempts × 10s. Telegram API errors (401, 409, 429…) are not retried.
 */
export async function telegramCall(token: string, method: string, body: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      continue;
    }
    const json = (await res.json()) as { ok: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number } };
    if (!json.ok) throw new TelegramError(`telegram ${method}: ${json.description ?? res.status}`, json.parameters?.retry_after ?? 0);
    return json.result;
  }
  throw lastErr;
}

async function sendPhoto(t: TelegramTarget, photo: Buffer, fetchImpl: typeof fetch): Promise<void> {
  const form = new FormData();
  form.set('chat_id', t.chatId);
  form.set('caption', 'צילום המסך בזמן הכישלון');
  form.set('photo', new Blob([new Uint8Array(photo)], { type: 'image/jpeg' }), 'screen.jpg');
  const res = await fetchImpl(`https://api.telegram.org/bot${t.token}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
  const json = (await res.json()) as { ok: boolean; description?: string };
  if (!json.ok) throw new TelegramError(`telegram sendPhoto: ${json.description ?? res.status}`);
}

export function escapeHtml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Bold title and the lines under it. Whole lines are dropped when too long, so no HTML entity is ever cut. */
export function noticeHtml(m: RenderedNotice, max = 3900): string {
  let out = `<b>${escapeHtml(m.title.slice(0, 300))}</b>`;
  for (const line of m.lines) {
    const next = `\n${escapeHtml(line.slice(0, 700))}`;
    if (out.length + next.length > max) return `${out}\n…`;
    out += next;
  }
  return out;
}

/** Send a rendered notice. Buttons only where pressing one does something (their callbacks are handled by the bot app). */
export async function sendNotice(ctx: AppContext, m: RenderedNotice, n: Notice, outboxId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const t = await telegramTarget(ctx);
  if (!t) throw new Error('telegram not configured');
  const s = await loadSettings(ctx.db, ctx.userId);
  const rows: Record<string, unknown>[][] = [];
  for (const b of n.buttons ?? []) {
    if (b.action === 'open_tma') {
      if (s.general.tmaBaseUrl) rows.push([{ text: b.label, web_app: { url: `${s.general.tmaBaseUrl.replace(/\/$/, '')}/tma/t/${encodeURIComponent(String(b.payload?.txnId ?? ''))}` } }]);
    } else {
      rows.push([{ text: b.label, callback_data: `${b.action}:${String(b.payload?.id ?? outboxId).slice(0, 40)}` }]);
    }
  }
  await telegramCall(t.token, 'sendMessage', {
    chat_id: t.chatId, parse_mode: 'HTML', disable_web_page_preview: true,
    text: noticeHtml(m),
    ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
  }, fetchImpl);
  if (m.photo) {
    // The text already arrived, so a picture that fails is only logged: retrying would repeat the text.
    await sendPhoto(t, m.photo, fetchImpl).catch((e: Error) => ctx.log.warn({ err: e.message.replaceAll(t.token, '***').slice(0, 200) }, 'sending the screenshot failed'));
  }
}
