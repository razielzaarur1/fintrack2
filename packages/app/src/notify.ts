/**
 * Notification outbox (plan §11.4, §6.4). Producers enqueue; a dispatcher (worker) sends.
 * - one alert per event (dedupe key); re-alert only if it got >10% worse (forecasts: also by ₪100 or more)
 * - critical alerts go first and are not held back by the hourly cap
 * - every new transaction gets its message: no quiet hours, hourly cap or minimum amount, and it is never given up on
 * - a failed send is retried at growing intervals
 * - per-type rules: enabled, channel, min amount
 * - quiet hours delay non-critical alerts
 */
import type { NotificationType, Settings } from '@fintrack/contracts';
import type { Q } from './context.ts';

/** What the message is about, by id. Names are looked up (and decrypted) only when it is sent. */
export interface NoticeRef {
  txnIds?: string[];
  accountId?: string;
  cardAccountId?: string;
  recurringId?: string;
  loginId?: string;
  handoffId?: string;
  findingKey?: string;
}

export interface Notice {
  type: NotificationType;
  dedupeKey: string;
  title: string;
  body: string;
  magnitude?: number;          // agorot – used for min-amount rules and "got worse" re-alerts
  critical?: boolean;          // ignores quiet hours
  data?: Record<string, unknown>;
  ref?: NoticeRef;
  /** Numbers, dates and codes for the message layout. Anything with names in it goes in `facts.enc`, encrypted. */
  facts?: Record<string, unknown>;
  buttons?: { label: string; action: string; payload?: Record<string, unknown> }[];
}

const FORECAST = new Set<NotificationType>(['card_over_balance', 'forecast_negative', 'forecast_over_limit', 'low_balance']);
const FORECAST_WORSE_AGOROT = 100_00;
/** Minutes to wait after the 1st, 2nd, … failed attempt. */
const RETRY_MINUTES = [1, 5, 30, 120, 360, 360, 360];
export const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;

const DEFAULT_CHANNEL: Partial<Record<NotificationType, 'telegram' | 'webpush' | 'none'>> = {
  new_transaction: 'telegram',
  ai_audit: 'telegram',
};

function inQuietHours(settings: Settings, now: Date): boolean {
  const q = settings.notifications.quietHours;
  if (!q.enabled) return false;
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: settings.general.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  return q.from <= q.to ? hm >= q.from && hm < q.to : hm >= q.from || hm < q.to;
}

function nextAllowed(settings: Settings, now: Date): Date {
  // Move forward in 15-minute steps until outside quiet hours (max 24h).
  const t = new Date(now);
  for (let i = 0; i < 96 && inQuietHours(settings, t); i++) t.setMinutes(t.getMinutes() + 15);
  return t;
}

export async function enqueue(q: Q, userId: string, settings: Settings, n: Notice, now: Date): Promise<'queued' | 'duplicate' | 'disabled' | 'below_min'> {
  const rule = settings.notifications.rules[n.type];
  const channel = rule?.channel ?? DEFAULT_CHANNEL[n.type] ?? 'telegram';
  if (rule && rule.enabled === false) return 'disabled';
  if (channel === 'none') return 'disabled';
  const always = n.type === 'new_transaction';
  if (!always && rule?.minAmount !== undefined && n.magnitude !== undefined && n.magnitude < rule.minAmount * 100) return 'below_min';
  const at = (n.critical || always ? now : nextAllowed(settings, now)).toISOString();
  const prev = (await q.query<{ id: string; severity_val: string | null; muted_at: string | null; sent_at: string | null; error: string | null; payload: Notice }>(
    'SELECT id, severity_val, muted_at, sent_at, error, payload FROM notifications_outbox WHERE dedupe_key=$1', [n.dedupeKey])).rows[0];
  if (prev) {
    if (prev.muted_at) return 'duplicate';
    const old = prev.severity_val === null ? null : Number(prev.severity_val);
    const delivered = !!prev.sent_at && prev.error !== 'skipped';
    const worse = old !== null && n.magnitude !== undefined && n.magnitude > old * 1.1 && (!FORECAST.has(n.type) || n.magnitude - old >= FORECAST_WORSE_AGOROT);
    if (!worse) {
      // Still waiting to be sent: send the newest numbers, and keep what it is compared with.
      if (!prev.sent_at) {
        const kept = prev.payload.facts?.previous;
        const facts = n.facts && kept !== undefined ? { ...n.facts, previous: kept } : n.facts;
        await q.query('UPDATE notifications_outbox SET payload=$2, severity_val=$3 WHERE id=$1', [prev.id, JSON.stringify({ ...n, facts }), n.magnitude ?? null]);
      }
      return 'duplicate';
    }
    const previous = delivered ? old : prev.payload.facts?.previous;
    const next: Notice = FORECAST.has(n.type) ? { ...n, facts: { ...n.facts, ...(previous === undefined || previous === null ? {} : { previous }) } } : n;
    await q.query(`UPDATE notifications_outbox SET payload=$2, severity_val=$3, sent_at=NULL, error=NULL, attempts=0, scheduled_for=$4 WHERE id=$1`,
      [prev.id, JSON.stringify(next), n.magnitude, at]);
    return 'queued';
  }
  await q.query(
    `INSERT INTO notifications_outbox(user_id, type, channel, dedupe_key, severity_val, payload, scheduled_for) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [userId, n.type, channel, n.dedupeKey, n.magnitude ?? null, JSON.stringify(n), at]);
  return 'queued';
}

export interface OutboxRow {
  id: string;
  type: NotificationType;
  channel: string;
  payload: Notice;
  attempts: number;
}

const CRITICAL = `COALESCE(payload->>'critical', 'false') = 'true'`;

const NEW_TXN = `type = 'new_transaction'`;
/** One round of sending; what does not fit goes in the next one, half a minute later at most. */
const NEW_TXN_PER_ROUND = 50;

/** Due messages: critical ones first, then new transactions (neither has an hourly cap), then the rest within it. */
export async function dueNotifications(q: Q, userId: string, settings: Settings, now: Date): Promise<OutboxRow[]> {
  const sentLastHour = Number((await q.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM notifications_outbox WHERE user_id=$1 AND sent_at > $2 AND NOT (${CRITICAL}) AND NOT (${NEW_TXN}) AND error IS DISTINCT FROM 'skipped'`,
    [userId, new Date(now.getTime() - 3600_000).toISOString()])).rows[0]!.n);
  const room = Math.max(0, settings.notifications.maxPerHour - sentLastHour);
  const pick = async (which: string, maxAttempts: number, limit: number) => limit <= 0 ? [] : (await q.query<OutboxRow>(
    `SELECT id, type, channel, payload, attempts FROM notifications_outbox
     WHERE user_id=$1 AND sent_at IS NULL AND muted_at IS NULL AND scheduled_for <= $2 AND attempts < $3 AND ${which} ORDER BY scheduled_for, created_at LIMIT $4`,
    [userId, now.toISOString(), maxAttempts, limit])).rows;
  return [
    ...(await pick(CRITICAL, MAX_ATTEMPTS, 20)),
    ...(await pick(`NOT (${CRITICAL}) AND ${NEW_TXN}`, 1_000_000, NEW_TXN_PER_ROUND)),
    ...(await pick(`NOT (${CRITICAL}) AND NOT (${NEW_TXN})`, MAX_ATTEMPTS, room)),
  ];
}

export async function markSent(q: Q, id: string, now: Date): Promise<void> {
  await q.query('UPDATE notifications_outbox SET sent_at = $2, error = NULL WHERE id=$1', [id, now.toISOString()]);
}

/** It stopped being relevant while it waited: closed without sending. */
export async function markSkipped(q: Q, id: string, now: Date): Promise<void> {
  await q.query(`UPDATE notifications_outbox SET sent_at = $2, error = 'skipped' WHERE id=$1`, [id, now.toISOString()]);
}

/** Not ready to be sent: look again in a minute. Not a failed attempt. */
export async function postpone(q: Q, id: string, now: Date): Promise<void> {
  await q.query('UPDATE notifications_outbox SET scheduled_for = $2 WHERE id=$1', [id, new Date(now.getTime() + 60_000).toISOString()]);
}

export async function markFailed(q: Q, id: string, attempts: number, error: string, now: Date, retryAfterSeconds = 0): Promise<void> {
  const minutes = RETRY_MINUTES[Math.min(attempts, RETRY_MINUTES.length - 1)]!;
  const at = new Date(now.getTime() + Math.max(minutes * 60_000, retryAfterSeconds * 1000));
  await q.query('UPDATE notifications_outbox SET attempts = attempts + 1, error=$2, scheduled_for=$3 WHERE id=$1', [id, error.slice(0, 500), at.toISOString()]);
}

export async function muteNotification(q: Q, dedupeKey: string): Promise<void> {
  await q.query('UPDATE notifications_outbox SET muted_at = now() WHERE dedupe_key=$1', [dedupeKey]);
}
