/**
 * Push messages to the additional users' devices. Their site only stores where a device wants to be reached; the API,
 * which has internet access, sends. The text is encrypted for that browser, so the push service cannot read it.
 */
import type { AppContext } from './context.ts';
import { UserError } from './ops.ts';

export interface PushSubscriptionData { endpoint: string; keys: { p256dh: string; auth: string } }

/** Only the browsers' own push services: the address comes from outside, and the API will connect to it. */
const SERVICES = ['fcm.googleapis.com', 'jmt17.google.com', '.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];
export function isPushService(endpoint: string): boolean {
  let u: URL;
  try { u = new URL(endpoint); } catch { return false; }
  return u.protocol === 'https:' && !u.port && !u.username && !u.password && SERVICES.some((s) => (s.startsWith('.') ? u.hostname.endsWith(s) : u.hostname === s));
}

export async function memberPushOn(ctx: AppContext, deviceId: string): Promise<boolean> {
  return (await ctx.db.query('SELECT device_id FROM member_push WHERE device_id=$1', [deviceId])).rows.length > 0;
}

/** Turns it on, or updates the address a browser replaced by itself. */
export async function setMemberPush(ctx: AppContext, deviceId: string, sub: PushSubscriptionData): Promise<void> {
  if (!isPushService(sub.endpoint)) throw new UserError('push_service', 'הדפדפן הזה לא נתמך להתראות');
  const v = [deviceId, ctx.cipher.encryptJson(sub)];
  // Two steps: "ON CONFLICT DO UPDATE" would need the right to read the addresses, which their site does not have.
  if (!(await ctx.db.query('UPDATE member_push SET sub_enc=$2 WHERE device_id=$1', v)).rowCount) await ctx.db.query('INSERT INTO member_push(device_id, sub_enc) VALUES ($1,$2) ON CONFLICT DO NOTHING', v);
}

export async function removeMemberPush(ctx: AppContext, deviceId: string): Promise<void> {
  await ctx.db.query('DELETE FROM member_push WHERE device_id=$1', [deviceId]);
}
