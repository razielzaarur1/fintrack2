/**
 * Two stored rows that turned out to be one transaction: how one of them stops counting, and the message that says so.
 * Nothing is deleted, and the audit log can undo it.
 */
import { formatIls, toAgorot } from '@fintrack/core';
import type { Settings } from '@fintrack/contracts';
import { audit } from './audit.ts';
import type { Actor, AppContext, Q } from './context.ts';
import { resolveReview } from './findings.ts';
import { enqueue } from './notify.ts';

export interface Twin {
  /** `posted_as_other_row`: the posted charge was stored apart from its pending row. `renamed_duplicate`: the bank listed it again under another name. */
  reason: 'posted_as_other_row' | 'renamed_duplicate';
  actor: Actor;
  /** The row that stays is a final charge (not pending). */
  keptPosted: boolean;
  match?: unknown;
}

/**
 * The pending row `hiddenId` is a second copy of `keptId`: it is voided and everything the user added to it moves to
 * the row that stays. (Its "do not count" mark does not: the row that stays is the one that counts.)
 */
export async function voidPendingTwin(ctx: AppContext, q: Q, hiddenId: string, keptId: string, how: Twin): Promise<void> {
  await q.query(
    `UPDATE transactions t SET category_id = CASE WHEN p.category_source='manual' AND t.category_source <> 'manual' THEN p.category_id ELSE t.category_id END,
       is_reviewed = t.is_reviewed OR (p.category_source='manual' AND t.category_source <> 'manual'),
       category_source = CASE WHEN p.category_source='manual' THEN 'manual' ELSE t.category_source END,
       user_description_enc = COALESCE(t.user_description_enc, p.user_description_enc), trip_id = COALESCE(t.trip_id, p.trip_id), effective_date = COALESCE(t.effective_date, p.effective_date),
       is_flagged = t.is_flagged OR p.is_flagged, updated_at = now()
     FROM transactions p WHERE t.id=$2 AND p.id=$1`, [hiddenId, keptId]);
  for (const table of ['notes', 'receipts']) await q.query(`UPDATE ${table} SET txn_id=$2 WHERE txn_id=$1`, [hiddenId, keptId]);
  // Parts of an amount only fit a row with the same amount.
  for (const table of ['transaction_splits', 'amortization_schedules']) {
    await q.query(`UPDATE ${table} SET txn_id=$2 WHERE txn_id=$1 AND NOT EXISTS (SELECT 1 FROM ${table} x WHERE x.txn_id=$2)
      AND (SELECT count(DISTINCT (amount, currency)) FROM transactions WHERE id IN ($1,$2)) = 1`, [hiddenId, keptId]);
  }
  await q.query(`UPDATE transactions SET status='voided', voided_at=now(), void_reason=$2, updated_at=now() WHERE id=$1`, [hiddenId, how.reason]);
  await resolveReview(q, `classify:${hiddenId}`);
  await audit(q, ctx.userId, {
    actor: how.actor, action: 'auto_void', entity: 'transaction', entityId: hiddenId,
    before: { status: 'pending', voided_at: null, void_reason: null },
    after: { status: 'voided', sameAs: keptId, ...(how.keptPosted ? { postedAs: keptId } : {}), match: how.match },
  });
}

/** `merged`: one row was hidden. `unsure`: both were left. `returned`: a hidden row came back as a final charge. */
export type TwinNews = 'merged' | 'unsure' | 'returned';

const TITLE: Record<TwinNews, string> = {
  merged: 'תנועה כפולה אוחדה',
  unsure: 'ייתכן שתנועה נספרת פעמיים',
  returned: 'תנועה שהוסתרה חזרה להיספר',
};

/** `first` is the row that counts; for `unsure`, the newer one. */
export async function twinNotice(ctx: AppContext, q: Q, settings: Settings, news: TwinNews, first: string, second: string | null, why?: string): Promise<void> {
  const rows = (await q.query<{ id: string; amount: string; currency: string; txn_date: string; merchant_enc: string | null; account: string }>(
    `SELECT t.id, t.amount::text, t.currency, t.txn_date::text, t.merchant_enc, a.display_name AS account
     FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND t.id = ANY($2::uuid[])`, [ctx.userId, second ? [first, second] : [first]])).rows;
  const line = (id: string) => {
    const r = rows.find((x) => x.id === id)!;
    const a = toAgorot(r.amount);
    const currency = r.currency.trim();
    const money = currency === 'ILS' ? formatIls(Math.abs(a)) : `${(Math.abs(a) / 100).toLocaleString('en-US')} ${currency}`;
    return `${ctx.cipher.decrypt(r.merchant_enc) || 'ללא שם'} · ${money} · ${r.txn_date.slice(8, 10)}/${r.txn_date.slice(5, 7)}`;
  };
  const lines = [`חשבון: ${rows[0]!.account}`];
  if (news === 'merged') lines.push(`נשארה: ${line(first)}`, `הוסתרה ולא נספרת: ${line(second!)}`);
  if (news === 'unsure') lines.push(`חדשה: ${line(first)}`, `קודמת: ${line(second!)}`);
  if (news === 'returned') lines.push(`הבנק מציג אותה כסופית: ${line(first)}`, ...(second ? [`התנועה הזמנית שבאה במקומה הוסתרה: ${line(second)}`] : []));
  if (why) lines.push(`למה: ${why}`);
  if (news === 'merged') lines.push('אם אלה שתי תנועות נפרדות: מסך "מערכת" ← "יומן פעולות" ← "בטל".');
  if (news === 'unsure') lines.push('לא שיניתי כלום. אם זו אותה תנועה: לפתוח את הקודמת וללחוץ "סמן כמבוטלת".');
  await enqueue(q, ctx.userId, settings, {
    type: 'anomaly', dedupeKey: `twin:${news}:${first}:${second ?? ''}`, title: TITLE[news], body: '',
    ref: { txnIds: second ? [first, second] : [first] }, facts: { kind: 'twin', enc: ctx.cipher.encryptJson(lines) },
  }, ctx.now());
}
