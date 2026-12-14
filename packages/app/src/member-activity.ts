/**
 * Everything an additional user does on their site, for the owner. What they change and how they connect is written by
 * their server (members.ts). What they look at is reported by the page itself, which knows a real tap from a refresh.
 * Their site can only add to this list: its database user cannot read, change or delete it.
 */
import { formatDay } from '@fintrack/core';
import type { AppContext } from './context.ts';
import { MEMBER_ALERTS, oneLine, writeMemberEvent, type MemberAlert } from './members.ts';
import { merchantOf, signed, txns } from './notice-render.ts';

/** What the page reports. Kept in the list only, never sent as a message. */
export const SEEN = {
  open: 'פתיחת האתר',
  push_open: 'פתיחת התראה',
  page: 'מעבר לעמוד',
  tab: 'מעבר ללשונית',
  txn: 'צפייה בתנועה',
  receipt: 'צפייה בקבלה',
  details: 'צפייה בפירוט',
  search: 'חיפוש או סינון תנועות',
} as const;
export type Seen = keyof typeof SEEN;
const PUSH = { push_on: 'הפעלת התראות במכשיר', push_off: 'כיבוי התראות במכשיר' } as const;
export type QuietKind = `seen_${Seen}` | keyof typeof PUSH;

const PAGES: Record<string, string> = {
  '/': 'בית', '/month': 'סיכום חודש', '/transactions': 'תנועות', '/analytics': 'ניתוח', '/cashflow': 'תזרים וקבועים', '/budgets': 'תקציבים ויעדים', '/liabilities': 'התחייבויות', '/trips': 'טיולים',
  '/app': 'אפליקציה והתראות', '/more': 'עוד',
};

export type ActivityGroup = 'access' | 'views' | 'changes';
const VIEWS: QuietKind[] = ['seen_page', 'seen_tab', 'seen_txn', 'seen_receipt', 'seen_details', 'seen_search'];
export const groupOfKind = (kind: string): ActivityGroup => (kind.startsWith('txn') ? 'changes' : (VIEWS as string[]).includes(kind) ? 'views' : 'access');
const labelOf = (kind: string): string => MEMBER_ALERTS[kind as MemberAlert]?.label ?? SEEN[kind.replace('seen_', '') as Seen] ?? PUSH[kind as keyof typeof PUSH] ?? 'שינוי בתנועה';

/** The lines that say which transaction it was. */
export async function txnLines(ctx: AppContext, id: string): Promise<string[] | null> {
  const t = (await txns(ctx, [id]))[0];
  return t ? [`עסק: ${merchantOf(ctx, t)}`, `סכום: ${signed(t)}`, `תאריך: ${formatDay(t.txn_date)}`] : null;
}

export interface SeenReport { what: Seen; page?: string; txnId?: string; text?: string }

export async function recordSeen(ctx: AppContext, d: { id: string; memberId: string }, r: SeenReport): Promise<void> {
  const lines: string[] = [];
  if (r.page !== undefined) {
    if (!Object.hasOwn(PAGES, r.page)) return;
    lines.push(`עמוד: ${PAGES[r.page]}`);
  }
  if (r.txnId) {
    const t = await txnLines(ctx, r.txnId);
    if (!t) return;
    lines.push(...t);
  }
  if (r.text) lines.push(r.text);
  await writeMemberEvent(ctx, ctx.db, `seen_${r.what}`, d.memberId, lines, null, { deviceId: d.id, txnId: r.txnId, quiet: true });
}

// ── the owner's side ──────────────────────────────────────────────────────────────────

export interface Activity { id: string; memberId: string; member: string; kind: string; label: string; group: ActivityGroup; lines: string[]; txnId: string | null; device: string | null; at: string }

const PAGE_SIZE = 200;

/** Newest first. `before`: the cursor of the previous page. */
export async function memberActivity(ctx: AppContext, f: { memberId?: string; group?: ActivityGroup; before?: { at: string; id: string } } = {}): Promise<{ items: Activity[]; next: { at: string; id: string } | null }> {
  // The text form keeps the microseconds, which a JS date loses.
  const rows = (await ctx.db.query<{ id: string; member_id: string; name: string; kind: string; lines_enc: string; txn_id: string | null; device: string | null; created_at: string; cursor: string }>(
    `SELECT e.id, e.member_id, m.name, e.kind, e.lines_enc, e.txn_id, d.name AS device, e.created_at, e.created_at::text AS cursor
     FROM member_events e JOIN members m ON m.id = e.member_id LEFT JOIN member_devices d ON d.id = e.device_id
     WHERE m.user_id = $1 AND ($2::uuid IS NULL OR e.member_id = $2)
       AND ($3::text IS NULL OR $3 = CASE WHEN e.kind LIKE 'txn%' THEN 'changes' WHEN e.kind = ANY($4::text[]) THEN 'views' ELSE 'access' END)
       AND ($5::timestamptz IS NULL OR (e.created_at, e.id) < ($5::timestamptz, $6::uuid))
     ORDER BY e.created_at DESC, e.id DESC LIMIT ${PAGE_SIZE + 1}`,
    [ctx.userId, f.memberId ?? null, f.group ?? null, VIEWS, f.before?.at ?? null, f.before?.id ?? null])).rows;
  const shown = rows.slice(0, PAGE_SIZE), last = shown.at(-1);
  return {
    items: shown.map((r) => ({
      id: r.id, memberId: r.member_id, member: oneLine(r.name), kind: r.kind, label: labelOf(r.kind), group: groupOfKind(r.kind),
      lines: (ctx.cipher.decryptJson<string[]>(r.lines_enc) ?? []).map(oneLine), txnId: r.txn_id, device: r.device && oneLine(r.device), at: new Date(r.created_at).toISOString(),
    })),
    next: rows.length > PAGE_SIZE && last ? { at: last.cursor, id: last.id } : null,
  };
}
