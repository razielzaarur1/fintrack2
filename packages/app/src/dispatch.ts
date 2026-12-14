/**
 * Notification dispatcher: sends due outbox rows over their channel. Telegram and Web Push are
 * independent – the system works fully with either one, or with none (in-app only).
 */
import type { AppContext } from './context.ts';
import { dueNotifications, markFailed, markSent, markSkipped, postpone } from './notify.ts';
import { renderNotice, type RenderedNotice } from './notice-render.ts';
import { loadSettings } from './settings.ts';
import { sendNotice, TelegramError } from './telegram.ts';
import type { Notice } from './notify.ts';

export interface PushSender {
  send(sub: { endpoint: string; keys: Record<string, string> }, payload: string, ttlSeconds?: number): Promise<{ gone: boolean }>;
}

/** One run at a time per database: a slow network must not let the next tick send the same rows again. */
const running = new WeakSet<object>();

export async function dispatchNotifications(ctx: AppContext, push: PushSender | null, fetchImpl: typeof fetch = fetch): Promise<{ sent: number; failed: number; skipped: number }> {
  let sent = 0, failed = 0, skipped = 0;
  if (running.has(ctx.db)) return { sent, failed, skipped };
  running.add(ctx.db);
  try {
    const s = await loadSettings(ctx.db, ctx.userId);
    for (const row of await dueNotifications(ctx.db, ctx.userId, s, ctx.now())) {
      try {
        const m = await renderNotice(ctx, row.type, row.payload);
        if ('defer' in m) {
          await postpone(ctx.db, row.id, ctx.now());
          continue;
        }
        if ('skip' in m) {
          ctx.log.info({ id: row.id, type: row.type, reason: m.skip }, 'notification skipped');
          await markSkipped(ctx.db, row.id, ctx.now());
          skipped++;
          continue;
        }
        if (row.channel === 'telegram') await sendNotice(ctx, m, row.payload, row.id, fetchImpl);
        else if (row.channel === 'webpush') await sendPush(ctx, push, m, row.payload, row.id);
        else if (row.channel === 'email') throw new Error('email channel not configured');
        await markSent(ctx.db, row.id, ctx.now());
        ctx.log.info({ id: row.id, type: row.type, channel: row.channel }, 'notification sent');
        sent++;
      } catch (e) {
        const retryAfter = e instanceof TelegramError ? e.retryAfter : 0;
        ctx.log.warn({ id: row.id, type: row.type, channel: row.channel, attempt: row.attempts + 1, err: (e as Error).message.slice(0, 200) }, 'notification failed');
        await markFailed(ctx.db, row.id, row.attempts, (e as Error).message, ctx.now(), retryAfter);
        failed++;
        if (retryAfter) break; // Telegram asked to slow down; the rest waits for a later run.
      }
    }
  } finally {
    running.delete(ctx.db);
  }
  return { sent, failed, skipped };
}

/** When the newest thing that waits to be sent became due (ms), 0 for nothing. Cheap: asked every two seconds. */
export async function newestWaiting(ctx: AppContext): Promise<number> {
  const r = (await ctx.db.query<{ at: string | null }>(
    `SELECT GREATEST((SELECT max(scheduled_for) FROM notifications_outbox WHERE user_id=$1 AND sent_at IS NULL AND muted_at IS NULL AND scheduled_for <= $2),
                     (SELECT max(created_at) FROM member_events WHERE notified_at IS NULL)) AS at`, [ctx.userId, ctx.now().toISOString()])).rows[0];
  return r?.at ? new Date(r.at).getTime() : 0;
}

async function sendPush(ctx: AppContext, push: PushSender | null, m: RenderedNotice, n: Notice, id: string): Promise<void> {
  if (!push) throw new Error('web push not configured');
  const subs = (await ctx.db.query<{ id: string; endpoint: string; keys: Record<string, string> }>('SELECT id, endpoint, keys FROM push_subscriptions WHERE user_id=$1', [ctx.userId])).rows;
  if (!subs.length) throw new Error('no push subscriptions');
  const txnId = n.ref?.txnIds?.[0] ?? n.data?.txnId;
  const payload = JSON.stringify({ title: m.title, body: m.lines.join('\n').slice(0, 500), id, data: txnId ? { txnId } : {} });
  for (const sub of subs) {
    const r = await push.send(sub, payload);
    if (r.gone) await ctx.db.query('DELETE FROM push_subscriptions WHERE id=$1', [sub.id]);
  }
}
