/** Real balances (plan §9.10): recompute after overdraft settings change, detect "includes limit". */
import { detectIncludesLimit, realBalance, toAgorot } from '@fintrack/core';
import type { AppContext } from './context.ts';
import { openReview } from './findings.ts';

/** Recompute balance_actual for ALL snapshots of an account from balance_raw and current settings. */
export async function realBalanceForAccount(ctx: AppContext, accountId: string): Promise<void> {
  const a = (await ctx.db.query<{ overdraft_limit: string; scraped_balance_includes_limit: boolean | null }>('SELECT overdraft_limit, scraped_balance_includes_limit FROM accounts WHERE id=$1 AND user_id=$2', [accountId, ctx.userId])).rows[0];
  if (!a) return;
  const limit = toAgorot(a.overdraft_limit);
  const snaps = (await ctx.db.query<{ id: number; balance_raw: string }>('SELECT id, balance_raw FROM balances WHERE account_id=$1', [accountId])).rows;
  for (const s of snaps) {
    const rb = realBalance(toAgorot(s.balance_raw), limit, a.scraped_balance_includes_limit);
    await ctx.db.query('UPDATE balances SET balance_actual=$2, available_credit=$3 WHERE id=$1', [s.id, rb.actual / 100, rb.availableCredit === null ? null : rb.availableCredit / 100]);
  }
}

/**
 * Propose "the bank's balance includes the overdraft limit" when the scraped balance jumped
 * by exactly the limit compared with the movements. Never changes anything by itself.
 */
export async function proposeIncludesLimit(ctx: AppContext, accountId: string): Promise<void> {
  const a = (await ctx.db.query<{ overdraft_limit: string; scraped_balance_includes_limit: boolean | null; display_name: string }>('SELECT overdraft_limit, scraped_balance_includes_limit, display_name FROM accounts WHERE id=$1', [accountId])).rows[0];
  if (!a || a.scraped_balance_includes_limit !== null || toAgorot(a.overdraft_limit) <= 0) return;
  const snaps = (await ctx.db.query<{ as_of: string; balance_raw: string }>('SELECT as_of::text, balance_raw FROM balances WHERE account_id=$1 ORDER BY as_of DESC LIMIT 2', [accountId])).rows;
  if (snaps.length < 2) return;
  const [now, prev] = snaps as [{ as_of: string; balance_raw: string }, { as_of: string; balance_raw: string }];
  const moved = (await ctx.db.query<{ s: string | null }>(`SELECT sum(amount)::text AS s FROM transactions WHERE account_id=$1 AND status='posted' AND COALESCE(posted_date, txn_date) > $2::date AND COALESCE(posted_date, txn_date) <= $3::date`, [accountId, prev.as_of.slice(0, 10), now.as_of.slice(0, 10)])).rows[0]!.s;
  // Implied current balance if the previous snapshot were a REAL balance: only meaningful when they differ by the limit.
  const implied = toAgorot(prev.balance_raw) - toAgorot(a.overdraft_limit) + toAgorot(moved ?? 0);
  const d = detectIncludesLimit(toAgorot(now.balance_raw), implied, toAgorot(a.overdraft_limit));
  if (d.proposal === true) {
    await openReview(ctx.db, ctx.userId, 'balance_limit', null, { accountId, accountName: a.display_name, detail: d.detail, question: 'נראה שהיתרה שהבנק מציג כוללת את מסגרת האשראי. להציג יתרה אמיתית (בלי המסגרת)?' }, `balance_limit:${accountId}`);
  }
}
