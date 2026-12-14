/**
 * The additional users: see the figures and edit transactions on an internet-facing site of their own. All of them use
 * the same address and have the same rights; the code a device was connected with says whose it is.
 * - Access is separate from the owner's: own codes, own devices, own tables. Neither side accepts the other's.
 * - Their Telegram account is connected with a one-time link from the owner. It gets new transactions only.
 *   Telegram is optional: without it, the owner makes their codes on the main site.
 * - Everything they (or a stranger at their site) do is written as an event, and the owner is told about it.
 */
import crypto from 'node:crypto';
import { randomToken, sha256 } from '@fintrack/crypto';
import { audit } from './audit.ts';
import { getSecret } from './ai-service.ts';
import type { AppContext, Q } from './context.ts';
import type { PushSender } from './dispatch.ts';
import type { QuietKind } from './member-activity.ts';
import { isPushService, removeMemberPush, type PushSubscriptionData } from './member-push.ts';
import { renderNotice, type RenderedNotice } from './notice-render.ts';
import { enqueue } from './notify.ts';
import { UserError } from './ops.ts';
import { loadSettings } from './settings.ts';
import { noticeHtml, telegramCall, TelegramError } from './telegram.ts';

const INVITE_MINUTES = 60;
const CODE_MINUTES = 15;

export interface Member { id: string; name: string; linkedAt: string | null; telegramName: string | null; inviteExpiresAt: string | null; devices: Record<string, unknown>[] }

/** Who is at the other end of a request to the site. */
export interface Visitor { ip: string; country: string; device: string }

/** What an additional user does that the owner can be told about, each with its own switch. */
export const MEMBER_ALERTS = {
  login: { label: 'כניסה לאתר', hint: 'כשמכשיר מחובר פותח את האתר אחרי חצי שעה לפחות בלי פעילות' },
  paired: { label: 'חיבור מכשיר חדש', hint: null },
  code_issued: { label: 'בקשת קוד כניסה בטלגרם', hint: null },
  linked: { label: 'חיבור חשבון טלגרם', hint: null },
  new_place: { label: 'כניסה ממדינה אחרת', hint: null },
  logout: { label: 'ניתוק מכשיר', hint: null },
  txn_category: { label: 'שינוי קטגוריה', hint: null },
  txn_text: { label: 'תיאור והערות', hint: null },
  txn_marks: { label: 'סימון כנבדקה או לחזור אליה', hint: null },
  txn_details: { label: 'שינוי תאריך, סוג תנועה או טיול', hint: null },
  txn_split: { label: 'פיצול ופריסה על חודשים', hint: null },
  txn_excluded: { label: 'הוצאה מהסטטיסטיקה וביטול תנועה', hint: null },
} as const;
export type MemberAlert = keyof typeof MEMBER_ALERTS;
/** `visit` and `bad_code` come from strangers, so nobody's switch turns them off. `txn` is an edit from before the edits had types. */
export type MemberEventKind = MemberAlert | 'visit' | 'bad_code' | 'txn';
const LOGIN_AFTER_MINUTES = 30;

/** `memberId`: who did it, null for a stranger. `quiet`: only for the owner's list (member-activity.ts), without a message. */
export async function writeMemberEvent(ctx: AppContext, q: Q, kind: MemberEventKind | QuietKind, memberId: string | null, lines: string[], dedupeKey: string | null = null, about: { deviceId?: string; txnId?: string; quiet?: boolean } = {}): Promise<void> {
  await q.query('INSERT INTO member_events(kind, member_id, dedupe_key, lines_enc, device_id, txn_id, notified_at) VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::boolean THEN now() END) ON CONFLICT DO NOTHING',
    [kind, memberId, dedupeKey, ctx.cipher.encryptJson(lines), about.deviceId ?? null, about.txnId ?? null, about.quiet ?? false]);
}

// ── the owner's side ──────────────────────────────────────────────────────────────────

export async function listMembers(ctx: AppContext): Promise<Member[]> {
  const rows = (await ctx.db.query<{ id: string; name: string; linked_at: string | null; telegram_name_enc: string | null; invite_expires_at: string | null }>(
    'SELECT id, name, linked_at, telegram_name_enc, invite_expires_at FROM members WHERE user_id=$1 AND removed_at IS NULL ORDER BY created_at', [ctx.userId])).rows;
  const devices = (await ctx.db.query<{ member_id: string }>(
    `SELECT id, member_id, name, device, last_ip, last_country, created_at, last_seen_at FROM member_devices WHERE member_id = ANY($1::uuid[]) AND revoked_at IS NULL ORDER BY created_at DESC`, [rows.map((r) => r.id)])).rows;
  return rows.map((r) => ({ id: r.id, name: r.name, linkedAt: r.linked_at, telegramName: ctx.cipher.decrypt(r.telegram_name_enc), inviteExpiresAt: r.invite_expires_at, devices: devices.filter((d) => d.member_id === r.id) }));
}

/** Adds an additional user. Telegram is connected with `inviteMember`; without it, their devices connect with codes the owner makes. */
export async function addMember(ctx: AppContext, name: string): Promise<string> {
  return ctx.db.tx(async (q) => {
    const id = (await q.query<{ id: string }>('INSERT INTO members(user_id, name) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id', [ctx.userId, name])).rows[0]?.id;
    if (!id) throw new UserError('exists', 'כבר יש משתמש נוסף בשם הזה');
    await audit(q, ctx.userId, { actor: 'web', action: 'add', entity: 'member', entityId: id, after: { name } });
    return id;
  });
}

/** A new one-time link for them; the one before it stops working. Connecting a Telegram account again replaces the old one. */
export async function inviteMember(ctx: AppContext, id: string): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken(24);
  const expiresAt = new Date(ctx.now().getTime() + INVITE_MINUTES * 60_000).toISOString();
  await ctx.db.tx(async (q) => {
    const r = await q.query('UPDATE members SET invite_hash=$3, invite_expires_at=$4 WHERE id=$1 AND user_id=$2 AND removed_at IS NULL', [id, ctx.userId, sha256(token), expiresAt]);
    if (!r.rowCount) throw new UserError('not_found', 'המשתמש לא נמצא');
    await audit(q, ctx.userId, { actor: 'web', action: 'invite', entity: 'member', entityId: id, after: { expiresAt } });
  });
  return { token, expiresAt };
}

/** Closes everything of theirs at once: devices, open codes, the link and the Telegram account. */
export async function removeMember(ctx: AppContext, id: string): Promise<void> {
  await ctx.db.tx(async (q) => {
    const r = await q.query('UPDATE members SET removed_at=now(), invite_hash=NULL, telegram_user_id=NULL, chat_id=NULL WHERE id=$1 AND user_id=$2 AND removed_at IS NULL', [id, ctx.userId]);
    if (!r.rowCount) throw new UserError('not_found', 'המשתמש לא נמצא');
    await q.query('UPDATE member_devices SET revoked_at=now() WHERE member_id=$1 AND revoked_at IS NULL', [id]);
    await q.query('DELETE FROM member_codes WHERE member_id=$1', [id]);
    await audit(q, ctx.userId, { actor: 'web', action: 'remove', entity: 'member', entityId: id });
  });
}

export async function revokeMemberDevice(ctx: AppContext, id: string): Promise<void> {
  const r = await ctx.db.query('UPDATE member_devices SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL AND member_id IN (SELECT id FROM members WHERE user_id=$2)', [id, ctx.userId]);
  if (!r.rowCount) throw new UserError('not_found', 'המכשיר לא נמצא');
  await audit(ctx.db, ctx.userId, { actor: 'web', action: 'revoke', entity: 'member_device', entityId: id });
}

/** The alerts about each additional user, and which of them are switched off. */
export async function memberAlerts(ctx: AppContext): Promise<{ types: { id: string; label: string; hint: string | null }[]; members: { id: string; name: string; off: string[] }[] }> {
  const rows = (await ctx.db.query<{ id: string; name: string; off: string[] }>('SELECT id, name, muted_alerts AS off FROM members WHERE user_id=$1 AND removed_at IS NULL ORDER BY created_at', [ctx.userId])).rows;
  return { types: Object.entries(MEMBER_ALERTS).map(([id, a]) => ({ id, ...a })), members: rows };
}

export async function setMemberAlert(ctx: AppContext, id: string, alert: MemberAlert, on: boolean): Promise<void> {
  await ctx.db.tx(async (q) => {
    const r = await q.query(`UPDATE members SET muted_alerts = array_remove(muted_alerts, $3) || CASE WHEN $4::boolean THEN '{}'::text[] ELSE ARRAY[$3::text] END WHERE id=$1 AND user_id=$2 AND removed_at IS NULL`, [id, ctx.userId, alert, on]);
    if (!r.rowCount) throw new UserError('not_found', 'המשתמש לא נמצא');
    await audit(q, ctx.userId, { actor: 'web', action: 'alerts', entity: 'member', entityId: id, after: { [alert]: on } });
  });
}

// ── Telegram (the bot asks; only the API decides) ─────────────────────────────────────

/** Someone opened a one-time link: their Telegram account becomes that additional user's. An account belongs to one of them. */
export async function joinMember(ctx: AppContext, token: string, tg: { userId: string; chatId: string; name: string }): Promise<{ name: string } | 'taken' | null> {
  const owner = (await ctx.db.query<{ telegram_user_id: string }>('SELECT telegram_user_id FROM telegram_identity WHERE user_id=$1', [ctx.userId])).rows[0];
  if (owner?.telegram_user_id === tg.userId) return null;
  return ctx.db.tx(async (q) => {
    const taken = await q.query(
      `SELECT 1 FROM members o JOIN members m ON m.id <> o.id AND m.invite_hash=$1 AND m.invite_expires_at > $3 AND m.removed_at IS NULL
       WHERE o.telegram_user_id=$2 AND o.removed_at IS NULL`, [sha256(token), tg.userId, ctx.now().toISOString()]);
    if (taken.rows.length) return 'taken';
    const m = (await q.query<{ id: string; name: string }>(
      `UPDATE members SET telegram_user_id=$2, chat_id=$3, telegram_name_enc=$4, linked_at=$5, invite_hash=NULL, invite_expires_at=NULL
       WHERE invite_hash=$1 AND invite_expires_at > $5 AND removed_at IS NULL AND user_id=$6 RETURNING id, name`,
      [sha256(token), tg.userId, tg.chatId, ctx.cipher.encrypt(tg.name), ctx.now().toISOString(), ctx.userId])).rows[0];
    if (!m) return null;
    await audit(q, ctx.userId, { actor: 'bot', action: 'link_telegram', entity: 'member', entityId: m.id });
    await writeMemberEvent(ctx, q, 'linked', m.id, [`חשבון הטלגרם: ${tg.name}`, 'אם זה לא מי שהתכוונת אליו: להסיר אותו באתר, ב"מצב מערכת".']);
    return { name: m.name };
  });
}

export async function memberTelegramIds(ctx: AppContext): Promise<string[]> {
  return (await ctx.db.query<{ telegram_user_id: string }>('SELECT telegram_user_id FROM members WHERE user_id=$1 AND removed_at IS NULL AND telegram_user_id IS NOT NULL', [ctx.userId])).rows.map((r) => r.telegram_user_id);
}

/** No 0/O, 1/I/L. Twelve of these are about 2^59 options: guessing is hopeless, so strangers' guesses never have to burn a real code. */
const CODE_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const codeHash = (code: string): string => sha256(`member:${code.toUpperCase().replace(/[^0-9A-Z]/g, '')}`);

/** A one-time code for their site, asked for by them in Telegram or by the owner. A new one cancels their one before it. */
export async function createMemberCode(ctx: AppContext, by: { telegramUserId: string } | { memberId: string }): Promise<{ code: string; expiresAt: string }> {
  const owner = 'memberId' in by;
  const m = (await ctx.db.query<{ id: string }>(`SELECT id FROM members WHERE user_id=$1 AND removed_at IS NULL AND ${owner ? 'id=$2' : 'telegram_user_id=$2'}`, [ctx.userId, owner ? by.memberId : by.telegramUserId])).rows[0];
  if (!m) throw new UserError('not_found', 'המשתמש לא נמצא');
  const code = Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('')).join('-');
  const expiresAt = new Date(ctx.now().getTime() + CODE_MINUTES * 60_000).toISOString();
  await ctx.db.tx(async (q) => {
    await q.query('DELETE FROM member_codes WHERE member_id=$1 AND used_at IS NULL', [m.id]);
    await q.query('INSERT INTO member_codes(code_hash, member_id, created_by, expires_at) VALUES ($1,$2,$3,$4)', [codeHash(code), m.id, owner ? 'owner' : 'telegram', expiresAt]);
    await audit(q, ctx.userId, { actor: owner ? 'web' : 'bot', action: 'pairing_code', entity: 'member', entityId: m.id, after: { expiresAt } });
    if (!owner) await writeMemberEvent(ctx, q, 'code_issued', m.id, [`הקוד הונפק בטלגרם ותקף ${CODE_MINUTES} דקות. הקוד עצמו לא נשלח אליך.`]);
  });
  return { code, expiresAt };
}

// ── their site's side (runs with the restricted database user) ────────────────────────

/** Strangers cannot fill the database: so many of their events a day are kept, and the rest are only counted in the log. */
const STRANGER_EVENTS_PER_DAY = 1000;
const strangers = { day: '', count: 0 };

async function writeStrangerEvent(ctx: AppContext, kind: 'visit' | 'bad_code', v: Visitor, period: string): Promise<void> {
  const day = ctx.now().toISOString().slice(0, 10);
  if (strangers.day !== day) Object.assign(strangers, { day, count: 0 });
  if (++strangers.count > STRANGER_EVENTS_PER_DAY) return ctx.log.warn({ kind, count: strangers.count }, 'too many strangers today, not recorded');
  // One home or phone has a whole IPv6 /64, so its first half is what identifies it.
  const where = v.ip.includes(':') ? v.ip.split(':').slice(0, 4).join(':') : v.ip;
  await writeMemberEvent(ctx, ctx.db, kind, null, visitorLines(v), `${kind}:${sha256(where)}:${period}`);
}

const visitorLines = (v: Visitor): string[] => [`מדינה: ${v.country}`, `מכשיר: ${v.device}`, `כתובת: ${v.ip}`];

/** `home`: connected over the home network's plain HTTP. The mark is part of the token, so removing it breaks the token. */
export async function pairMemberDevice(ctx: AppContext, code: string, name: string, v: Visitor, home = false): Promise<{ token: string }> {
  const token = `${home ? 'lan.' : ''}${randomToken(32)}`;
  const ok = await ctx.db.tx(async (q) => {
    const now = ctx.now().toISOString();
    const c = (await q.query<{ member_id: string }>('UPDATE member_codes SET used_at=$2 WHERE code_hash=$1 AND used_at IS NULL AND expires_at > $2 RETURNING member_id', [codeHash(code), now])).rows[0];
    if (!c || !(await q.query('SELECT 1 FROM members WHERE id=$1 AND removed_at IS NULL', [c.member_id])).rows.length) return false;
    const deviceId = (await q.query<{ id: string }>('INSERT INTO member_devices(member_id, name, token_hash, device, last_ip, last_country, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [c.member_id, name, sha256(`member:${token}`), v.device, v.ip, v.country, now])).rows[0]!.id;
    await writeMemberEvent(ctx, q, 'paired', c.member_id, [`שם המכשיר: ${name}`, ...visitorLines(v), 'לא מוכר? אפשר לנתק אותו באתר, ב"מצב מערכת".'], null, { deviceId });
    return true;
  });
  if (!ok) {
    await writeStrangerEvent(ctx, 'bad_code', v, ctx.now().toISOString().slice(0, 13)); // once an hour for each address
    throw new UserError('bad_code', 'קוד לא תקין או שפג תוקפו');
  }
  return { token };
}

/** The device behind a cookie, or null. A connected device that shows up from another country is reported. */
export async function verifyMemberDevice(ctx: AppContext, token: string | null | undefined, v: Visitor): Promise<{ id: string; memberId: string } | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const d = (await ctx.db.query<{ id: string; name: string; last_seen_at: string | null; last_ip: string | null; last_country: string | null; member_id: string }>(
    `SELECT d.id, d.name, d.last_seen_at, d.last_ip, d.last_country, d.member_id FROM member_devices d JOIN members m ON m.id=d.member_id
     WHERE d.token_hash=$1 AND d.revoked_at IS NULL AND m.removed_at IS NULL AND m.user_id=$2`, [sha256(`member:${token}`), ctx.userId])).rows[0];
  if (!d) return null;
  const moved = d.last_country !== v.country;
  const away = !d.last_seen_at || ctx.now().getTime() - new Date(d.last_seen_at).getTime() > LOGIN_AFTER_MINUTES * 60_000;
  if (moved || d.last_ip !== v.ip || !d.last_seen_at || ctx.now().getTime() - new Date(d.last_seen_at).getTime() > 300_000) {
    await ctx.db.query('UPDATE member_devices SET last_seen_at=$2, last_ip=$3, last_country=$4 WHERE id=$1', [d.id, ctx.now().toISOString(), v.ip, v.country]);
    if (moved) await writeMemberEvent(ctx, ctx.db, 'new_place', d.member_id, [`שם המכשיר: ${d.name}`, `קודם: ${d.last_country ?? 'לא ידוע'}`, ...visitorLines(v)], `place:${d.id}:${v.country}:${ctx.now().toISOString().slice(0, 10)}`, { deviceId: d.id });
  }
  // The site asks for several things at once when it opens: the key makes them one visit.
  if (away && !moved) await writeMemberEvent(ctx, ctx.db, 'login', d.member_id, [`שם המכשיר: ${d.name}`, ...visitorLines(v)], `login:${d.id}:${d.last_seen_at ? new Date(d.last_seen_at).getTime() : 0}`, { deviceId: d.id });
  return { id: d.id, memberId: d.member_id };
}

/** Someone without a connected device opened the site: once a day for each address. */
export async function recordVisit(ctx: AppContext, v: Visitor): Promise<void> {
  await writeStrangerEvent(ctx, 'visit', v, ctx.now().toISOString().slice(0, 10));
}

export async function logoutMemberDevice(ctx: AppContext, d: { id: string; memberId: string }, v: Visitor): Promise<void> {
  await ctx.db.query('UPDATE member_devices SET revoked_at=now() WHERE id=$1', [d.id]);
  await writeMemberEvent(ctx, ctx.db, 'logout', d.memberId, visitorLines(v), null, { deviceId: d.id });
}

// ── messages (the API's tick) ─────────────────────────────────────────────────────────

const edited = (w: string) => `✏️ ${w}: שינוי בתנועות`;
const TITLE: Record<MemberEventKind, (who: string) => string> = {
  login: (w) => `🔐 ${w}: כניסה לאתר`,
  linked: (w) => `🔐 ${w}: חשבון טלגרם חובר`,
  code_issued: (w) => `🔐 ${w}: הונפק קוד כניסה`,
  paired: (w) => `🔐 ${w}: מכשיר חדש חובר לאתר`,
  visit: () => '👀 האתר של המשתמשים הנוספים נפתח ממכשיר לא מחובר',
  bad_code: () => '⚠️ ניסיון כניסה עם קוד שגוי לאתר של המשתמשים הנוספים',
  new_place: (w) => `⚠️ ${w}: כניסה ממדינה אחרת`,
  logout: (w) => `🔐 ${w}: מכשיר התנתק מהאתר`,
  txn: edited, txn_category: edited, txn_text: edited, txn_marks: edited, txn_details: edited, txn_split: edited, txn_excluded: edited,
};
/** Strangers decide how often these happen, so they are collected: one message in ten minutes at most. */
const COLLECTED = new Set<MemberEventKind>(['visit', 'bad_code']);
const COLLECT_MINUTES = 10;
const PER_MESSAGE = 8;

/** Texts they typed stay on their own line: line breaks and direction marks could imitate other lines of the alert. */
export const oneLine = (s: string) => s.replace(/[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]+/gu, ' ');

/** Turns what happened since the last round into messages to the owner. */
export async function queueMemberAlerts(ctx: AppContext): Promise<number> {
  const waiting = (await ctx.db.query<{ id: string; kind: MemberEventKind; member_id: string | null; lines_enc: string; created_at: string }>(
    'SELECT id, kind, member_id, lines_enc, created_at FROM member_events WHERE notified_at IS NULL ORDER BY created_at LIMIT 500')).rows;
  if (!waiting.length) return 0;
  const members = (await ctx.db.query<{ id: string; name: string; muted_alerts: string[] }>('SELECT id, name, muted_alerts FROM members WHERE user_id=$1', [ctx.userId])).rows;
  // Switched off: handled without a message, so turning it on later does not send what already passed.
  const off = new Map(members.map((m) => [m.id, new Set(m.muted_alerts)]));
  const muted = waiting.filter((r) => r.member_id && off.get(r.member_id)?.has(r.kind));
  if (muted.length) await ctx.db.query('UPDATE member_events SET notified_at=$2 WHERE id = ANY($1::uuid[])', [muted.map((r) => r.id), ctx.now().toISOString()]);
  const rows = waiting.filter((r) => !muted.includes(r));
  if (!rows.length) return 0;
  const s = await loadSettings(ctx.db, ctx.userId);
  const now = ctx.now();
  const names = new Map(members.map((m) => [m.id, oneLine(m.name)]));
  const who = (id: string | null) => { const name = id && names.get(id); return name && name !== 'משתמש נוסף' ? `משתמש נוסף (${name})` : 'משתמש נוסף'; };
  const at = (d: string) => new Date(d).toLocaleString('he-IL', { timeZone: s.general.timezone, dateStyle: 'short', timeStyle: 'short' });
  let n = 0;
  // One message speaks of one kind of event of one person.
  const groupOf = (r: (typeof rows)[number]) => `${r.kind.startsWith('txn') ? 'txn' : r.kind}:${r.member_id}`;
  for (const g of new Set(rows.map(groupOf))) {
    const mine = rows.filter((r) => groupOf(r) === g);
    const { kind, member_id } = mine[0]!;
    if (!TITLE[kind]) continue;
    const collected = COLLECTED.has(kind);
    if (collected && (await ctx.db.query('SELECT 1 FROM member_events WHERE kind=$1 AND notified_at > $2 LIMIT 1', [kind, new Date(now.getTime() - COLLECT_MINUTES * 60_000).toISOString()])).rows.length) continue;
    for (let i = 0; i < mine.length; i += collected ? mine.length : PER_MESSAGE) {
      const group = collected ? mine : mine.slice(i, i + PER_MESSAGE);
      const lines = group.slice(0, PER_MESSAGE).flatMap((r, j) => [...(j ? [''] : []), ...(ctx.cipher.decryptJson<string[]>(r.lines_enc) ?? []).map(oneLine), `מתי: ${at(r.created_at)}`]);
      if (group.length > PER_MESSAGE) lines.push('', `ועוד ${group.length - PER_MESSAGE} פעמים`);
      await ctx.db.tx(async (q) => {
        await enqueue(q, ctx.userId, s, { type: 'security', dedupeKey: `member:${group[0]!.id}`, title: TITLE[kind](who(member_id)), body: '', critical: !kind.startsWith('txn') && kind !== 'login', facts: { enc: ctx.cipher.encryptJson(lines) } }, now);
        await q.query('UPDATE member_events SET notified_at=$2 WHERE id = ANY($1::uuid[])', [group.map((r) => r.id), now.toISOString()]);
      });
      n++;
    }
  }
  return n;
}

const sending = new WeakSet<object>();
/** By chat or device: one that fails does not hold back the others. */
const pausedUntil = new Map<string, number>();

interface Target { id: string; since: string; sent: { table: 'member_sent_txns'; key: 'member_id' } | { table: 'member_push_sent'; key: 'device_id' }; send: (n: RenderedNotice, txnId: string) => Promise<void> }

/**
 * New transactions to the additional users: to the chat of whoever connected Telegram, and to every device that turned
 * on push messages. The same text the owner gets, without buttons, and nothing else. Sent once the scan has finished
 * with a transaction (its message to the owner is queued), or after 15 minutes.
 */
export async function sendMemberTransactions(ctx: AppContext, push: PushSender | null, fetchImpl: typeof fetch = fetch): Promise<number> {
  if (sending.has(ctx.db)) return 0;
  sending.add(ctx.db);
  let sent = 0;
  try {
    for (const t of [...(await chats(ctx, fetchImpl)), ...(push ? await pushDevices(ctx, push) : [])]) {
      if (ctx.now().getTime() < (pausedUntil.get(t.id) ?? 0)) continue;
      try {
        sent += await sendTo(ctx, t);
      } catch (e) {
        // Blocked bot, no network, rate limit: the rest waits, and nothing is marked as sent.
        pausedUntil.set(t.id, ctx.now().getTime() + Math.max(120_000, e instanceof TelegramError ? e.retryAfter * 1000 : 0));
        ctx.log.warn({ to: t.sent.key, id: t.id, err: (e as Error).message.slice(0, 200) }, 'sending new transactions to an additional user failed');
      }
    }
  } finally {
    sending.delete(ctx.db);
  }
  return sent;
}

async function chats(ctx: AppContext, fetchImpl: typeof fetch): Promise<Target[]> {
  const rows = (await ctx.db.query<{ id: string; chat_id: string; linked_at: string }>(
    'SELECT id, chat_id, linked_at FROM members WHERE user_id=$1 AND removed_at IS NULL AND chat_id IS NOT NULL ORDER BY created_at', [ctx.userId])).rows;
  const token = rows.length ? await getSecret(ctx, 'telegram_bot_token') : null;
  if (!token) return [];
  return rows.map((m) => ({
    id: m.id, since: m.linked_at, sent: { table: 'member_sent_txns', key: 'member_id' },
    send: async (n) => { await telegramCall(token, 'sendMessage', { chat_id: m.chat_id, parse_mode: 'HTML', disable_web_page_preview: true, text: noticeHtml(n) }, fetchImpl); },
  }));
}

/** A disconnected device or a removed user gets nothing from that moment. */
async function pushDevices(ctx: AppContext, push: PushSender): Promise<Target[]> {
  const rows = (await ctx.db.query<{ id: string; since: string; sub_enc: string }>(
    `SELECT p.device_id AS id, p.since, p.sub_enc FROM member_push p JOIN member_devices d ON d.id=p.device_id JOIN members m ON m.id=d.member_id
     WHERE m.user_id=$1 AND m.removed_at IS NULL AND d.revoked_at IS NULL ORDER BY p.since`, [ctx.userId])).rows;
  return rows.flatMap((d): Target[] => {
    const sub = ctx.cipher.decryptJson<PushSubscriptionData>(d.sub_enc);
    // Checked here too: this process is the one that connects to the address.
    if (!sub || !isPushService(sub.endpoint)) return [];
    return [{
      id: d.id, since: d.since, sent: { table: 'member_push_sent', key: 'device_id' },
      send: async (n, txnId) => {
        const r = await push.send(sub, JSON.stringify({ title: n.title, body: n.lines.join('\n').slice(0, 500), id: txnId, data: { txnId, report: true } }), 86_400);
        if (r.gone) { await removeMemberPush(ctx, d.id); throw new Error('the browser gave up this address; push is off for the device'); }
      },
    }];
  });
}

async function sendTo(ctx: AppContext, to: Target): Promise<number> {
  const now = ctx.now();
  let sent = 0;
  const due = (await ctx.db.query<{ id: string; created_at: string }>(
    `SELECT t.id, t.created_at FROM transactions t JOIN accounts a ON a.id=t.account_id
     WHERE a.user_id=$1 AND t.created_at > $2 AND t.created_at > $3
       AND (t.created_at < $4 OR EXISTS (SELECT 1 FROM notifications_outbox o WHERE o.dedupe_key = 'new_tx:' || t.id::text))
       AND NOT EXISTS (SELECT 1 FROM notifications_outbox o WHERE o.dedupe_key = 'new_tx:' || t.id::text AND o.muted_at IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM ${to.sent.table} s WHERE s.${to.sent.key}=$5 AND s.txn_id=t.id)
     ORDER BY t.txn_date, t.created_at LIMIT 30`,
    [ctx.userId, to.since, new Date(now.getTime() - 7 * 86400_000).toISOString(), new Date(now.getTime() - 15 * 60_000).toISOString(), to.id])).rows;
  for (const t of due) {
    const r = await renderNotice(ctx, 'new_transaction', { type: 'new_transaction', dedupeKey: '', title: '', body: '', ref: { txnIds: [t.id] }, facts: { queuedAt: new Date(t.created_at).toISOString() } });
    if ('defer' in r) continue;
    if (!('skip' in r)) {
      await to.send(r, t.id);
      sent++;
    }
    await ctx.db.query(`INSERT INTO ${to.sent.table}(${to.sent.key}, txn_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [to.id, t.id]);
  }
  return sent;
}
