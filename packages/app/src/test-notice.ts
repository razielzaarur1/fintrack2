/**
 * "Send a test message" on the main site: to the owner or to one additional user, over every way that account is
 * reached – the Telegram chat and each device with push messages. The text is fixed and holds no figures.
 */
import crypto from 'node:crypto';
import { getSecret } from './ai-service.ts';
import type { AppContext } from './context.ts';
import type { PushSender } from './dispatch.ts';
import { isPushService, removeMemberPush, type PushSubscriptionData } from './member-push.ts';
import type { RenderedNotice } from './notice-render.ts';
import { UserError } from './ops.ts';
import { noticeHtml, telegramCall } from './telegram.ts';

const NOTICE: RenderedNotice = { title: '🔵 בדיקת התראה', lines: ['זו הודעת בדיקה מ-FinTrack. אין תנועה חדשה.'] };

/** `id`: "owner" or an additional user. `telegram`: connected. `devices`: names of the devices with push messages on. */
export interface TestTarget { id: string; name: string; telegram: boolean; devices: string[] }
export interface TestResult { channel: 'telegram' | 'push'; device: string | null; ok: boolean; error?: string }

interface Way { channel: TestResult['channel']; device: string | null; send: () => Promise<void> }
interface Account { id: string; name: string; ways: Way[] }

async function accounts(ctx: AppContext, push: PushSender | null, fetchImpl: typeof fetch): Promise<Account[]> {
  const token = await getSecret(ctx, 'telegram_bot_token');
  const chat = (chatId: string | null | undefined): Way[] => (token && chatId
    ? [{ channel: 'telegram', device: null, send: async () => { await telegramCall(token, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: noticeHtml(NOTICE) }, fetchImpl); } }]
    : []);
  const toDevice = (device: string, sub: PushSubscriptionData, forget: () => Promise<unknown>, data: Record<string, unknown> = {}): Way => ({
    channel: 'push', device,
    send: async () => {
      if (!push) throw new UserError('no_push', 'התראות דחיפה לא זמינות בשרת');
      // A new tag each time, so a second test does not silently replace the first one on the screen.
      const r = await push.send(sub, JSON.stringify({ title: NOTICE.title, body: NOTICE.lines.join('\n'), id: `test:${crypto.randomUUID()}`, data }), 600);
      if (r.gone) { await forget(); throw new UserError('gone', 'המכשיר ביטל את ההתראות. צריך להפעיל אותן בו מחדש'); }
    },
  });

  const owner = (await ctx.db.query<{ chat_id: string }>('SELECT chat_id FROM telegram_identity WHERE user_id=$1', [ctx.userId])).rows[0];
  const ownSubs = (await ctx.db.query<{ id: string; endpoint: string; keys: PushSubscriptionData['keys']; name: string | null }>(
    'SELECT p.id, p.endpoint, p.keys, d.name FROM push_subscriptions p LEFT JOIN devices d ON d.id=p.device_id WHERE p.user_id=$1 ORDER BY p.id', [ctx.userId])).rows;
  const members = (await ctx.db.query<{ id: string; name: string; chat_id: string | null }>(
    'SELECT id, name, chat_id FROM members WHERE user_id=$1 AND removed_at IS NULL ORDER BY created_at', [ctx.userId])).rows;
  const theirs = (await ctx.db.query<{ member_id: string; device_id: string; name: string; sub_enc: string }>(
    `SELECT d.member_id, p.device_id, d.name, p.sub_enc FROM member_push p JOIN member_devices d ON d.id=p.device_id JOIN members m ON m.id=d.member_id
     WHERE m.user_id=$1 AND m.removed_at IS NULL AND d.revoked_at IS NULL ORDER BY p.since`, [ctx.userId])).rows;

  return [
    {
      id: 'owner', name: 'החשבון הראשי',
      ways: [...chat(owner?.chat_id), ...ownSubs.map((s) => toDevice(s.name ?? 'דפדפן', { endpoint: s.endpoint, keys: s.keys }, () => ctx.db.query('DELETE FROM push_subscriptions WHERE id=$1', [s.id])))],
    },
    ...members.map((m) => ({
      id: m.id, name: m.name,
      ways: [...chat(m.chat_id), ...theirs.filter((d) => d.member_id === m.id).flatMap((d): Way[] => {
        const sub = ctx.cipher.decryptJson<PushSubscriptionData>(d.sub_enc);
        return sub && isPushService(sub.endpoint) ? [toDevice(d.name, sub, () => removeMemberPush(ctx, d.device_id), { report: true })] : [];
      })],
    })),
  ];
}

export async function testTargets(ctx: AppContext): Promise<TestTarget[]> {
  return (await accounts(ctx, null, fetch)).map((a) => ({ id: a.id, name: a.name, telegram: a.ways.some((w) => w.channel === 'telegram'), devices: a.ways.flatMap((w) => (w.device === null ? [] : [w.device])) }));
}

/** "ok" means Telegram or the browser's push service took the message – not that the person saw it. */
export async function sendTestNotice(ctx: AppContext, id: string, push: PushSender | null, fetchImpl: typeof fetch = fetch): Promise<TestResult[]> {
  const account = (await accounts(ctx, push, fetchImpl)).find((a) => a.id === id);
  if (!account) throw new UserError('not_found', 'המשתמש לא נמצא');
  if (!account.ways.length) throw new UserError('no_channel', 'אין לאן לשלוח: לא חובר טלגרם ואף מכשיר לא הפעיל התראות');
  return Promise.all(account.ways.map(async (w): Promise<TestResult> => {
    try {
      await w.send();
      return { channel: w.channel, device: w.device, ok: true };
    } catch (e) {
      ctx.log.warn({ channel: w.channel, to: id, err: (e as Error).message.slice(0, 200) }, 'test message failed');
      const error = e instanceof UserError ? e.message : w.channel === 'telegram' ? 'טלגרם לא קיבל את ההודעה (בוט חסום, או אין חיבור)' : 'שירות ההתראות לא קיבל את ההודעה';
      return { channel: w.channel, device: w.device, ok: false, error };
    }
  }));
}
