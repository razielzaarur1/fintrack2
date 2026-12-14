/**
 * Ledger builder (plan §7.3): one row per economic effect. Every statistic, budget, FinQL
 * query, Gemini payload and MCP answer reads ONLY from these rows, so a shekel can never be
 * counted twice (card charge + card purchases, cash withdrawal + wallet spending, prepaid load
 * + prepaid purchases…). Each row carries a human-readable `reason`.
 */
import type { AccountKind, Settings, TxKind } from '@fintrack/contracts';
import { TECHNICAL_KINDS } from '@fintrack/contracts';
import { financialMonthKey, financialMonthRange } from './dates.ts';
import type { CategoryInfo } from './classify.ts';

type StatsSettings = Settings['stats'];

export interface LedgerAccount {
  id: string;
  kind: AccountKind;
  currency: string;
  includeInStats: boolean;
  closed: boolean;
  prepaid?: { countMode: 'purchase' | 'load'; discountPct: number } | null;
}

export interface LedgerCategory extends CategoryInfo {
  defaultFixed: boolean;
  isSavings: boolean;
  essentiality: string;
}

export interface LedgerTxn {
  id: string;
  accountId: string;
  amount: number;                  // agorot in account currency
  currency: string;
  txnDate: string;
  effectiveDate: string | null;
  status: 'pending' | 'posted' | 'voided';
  kind: TxKind;
  isExcluded: boolean;
  categoryId: string | null;
  signature: string | null;
  tripId: string | null;
  recurringActive: boolean;
  installment: { number: number; total: number; firstSeen: boolean } | null;
  splits: { id: string; amount: number; categoryId: string | null }[];
  amortization: { month: string; amount: number }[] | null;
  refundOfDate: string | null;     // date of the purchase this refund is linked to
  fundsPrepaidAccountId: string | null; // this charge funded a prepaid card (prepaid_load_pair b-side)
  fxEstimated: boolean;
}

export interface LedgerEntry {
  txnId: string;
  splitId: string | null;
  entryDate: string;
  monthKey: string;
  amountIls: number;
  bucket: 'expense' | 'income' | 'none';
  isFixed: boolean;
  isSavings: boolean;
  essentiality: string | null;
  categoryId: string | null;
  accountId: string;
  signature: string | null;
  tripId: string | null;
  isPending: boolean;
  isEstimated: boolean;
  reason: string;
}

export interface LedgerSkip {
  txnId: string;
  reason: string;
}

export interface LedgerOptions {
  stats: StatsSettings;
  monthStartDay: number;
  accounts: Map<string, LedgerAccount>;
  categories: Map<string, LedgerCategory>;
  /** Convert an amount in `currency` on `date` to ILS agorot. Must be deterministic. */
  toIls: (amount: number, currency: string, date: string) => number;
}

export function buildLedger(txns: LedgerTxn[], o: LedgerOptions): { entries: LedgerEntry[]; skipped: LedgerSkip[] } {
  const entries: LedgerEntry[] = [];
  const skipped: LedgerSkip[] = [];
  const skip = (t: LedgerTxn, reason: string) => skipped.push({ txnId: t.id, reason });

  for (const t of txns) {
    const acc = o.accounts.get(t.accountId);
    if (!acc) { skip(t, 'חשבון לא קיים'); continue; }
    if (t.status === 'voided') { skip(t, 'תנועה מבוטלת'); continue; }
    if (t.isExcluded) { skip(t, 'סומנה "לא נספר"'); continue; }
    if (!acc.includeInStats) { skip(t, 'החשבון לא כלול בסטטיסטיקה'); continue; }
    if (acc.closed && !o.stats.includeClosedAccounts) { skip(t, 'חשבון סגור (לפי ההגדרה)'); continue; }
    if (t.status === 'pending' && !o.stats.includePending) { skip(t, 'זמנית (לפי ההגדרה)'); continue; }
    if (TECHNICAL_KINDS.includes(t.kind)) { skip(t, `תנועה טכנית (${t.kind}) – העברה בין כיסים שלי`); continue; }
    if (t.kind === 'loan' && t.amount > 0) { skip(t, 'הלוואה שהתקבלה אינה הכנסה'); continue; }
    if (t.kind === 'cash_withdrawal' && o.stats.cashWithdrawal === 'transfer_to_wallet') { skip(t, 'משיכת מזומן = העברה לארנק (ההוצאות נספרות מהארנק)'); continue; }
    if (acc.kind === 'wallet' && t.amount < 0 && o.stats.cashWithdrawal === 'expense') { skip(t, 'הוצאת ארנק לא נספרת כי המשיכה כבר נספרה כהוצאה'); continue; }

    let factor = 1;
    let extraReason = '';
    if (acc.kind === 'prepaid' && acc.prepaid) {
      if (acc.prepaid.countMode === 'load') { skip(t, 'כרטיס נטען במצב "ספירה בטעינה" – הקניות לא נספרות'); continue; }
      if (acc.prepaid.discountPct > 0 && t.amount < 0) {
        factor = 1 - acc.prepaid.discountPct / 100;
        extraReason = ` · עלות אפקטיבית אחרי הנחה ${acc.prepaid.discountPct}%`;
      }
    }
    if (t.fundsPrepaidAccountId) {
      const pp = o.accounts.get(t.fundsPrepaidAccountId);
      if (pp?.prepaid?.countMode !== 'load') { skip(t, 'מימון טעינת כרטיס נטען – ההוצאה נספרת בקניות בכרטיס'); continue; }
    }

    const toIls = (amt: number, date: string) => Math.round(o.toIls(amt, t.currency, date) * factor);
    let baseDate = t.effectiveDate ?? t.txnDate;
    if (t.kind === 'refund' && t.refundOfDate && o.stats.refundMonth === 'purchase_month') baseDate = t.refundOfDate;

    const push = (amount: number, categoryId: string | null, date: string, splitId: string | null, reason: string, monthKey?: string) => {
      const cat = categoryId ? o.categories.get(categoryId) : undefined;
      const behavior = cat?.behavior ?? (t.amount > 0 && acc.kind === 'checking' ? 'income' : 'expense');
      if (behavior === 'exclude') { skip(t, `קטגוריה "${cat?.name}" מוגדרת "לא נספר"`); return; }
      entries.push({
        txnId: t.id,
        splitId,
        entryDate: date,
        monthKey: monthKey ?? financialMonthKey(date, o.monthStartDay),
        amountIls: amount,
        bucket: behavior,
        isFixed: !!cat?.defaultFixed || t.recurringActive,
        isSavings: !!cat?.isSavings,
        essentiality: cat?.essentiality ?? null,
        categoryId,
        accountId: t.accountId,
        signature: t.signature,
        tripId: t.tripId,
        isPending: t.status === 'pending',
        isEstimated: t.fxEstimated,
        reason: reason + extraReason,
      });
    };

    // Installments "by deal": the remaining deal lands on the deal date on the first payment we
    // have (payment 1, or the earliest one scraped); later payments add nothing.
    if (t.installment && o.stats.installmentMode === 'by_deal') {
      if (!t.installment.firstSeen) { skip(t, `תשלום ${t.installment.number}/${t.installment.total} – במצב "לפי עסקה" נספר כבר בתשלום הראשון`); continue; }
      const count = t.installment.total - t.installment.number + 1;
      push(toIls(t.amount * count, t.txnDate), t.categoryId, t.txnDate, null, `עסקת תשלומים – ${count} תשלומים × ₪${Math.abs(t.amount) / 100} בתאריך העסקה`);
      continue;
    }

    if (t.amortization?.length) {
      for (const a of t.amortization) {
        const { start } = financialMonthRange(a.month, o.monthStartDay);
        push(toIls(a.amount, t.txnDate), t.categoryId, start, null, `פריסה ידנית: חלק לחודש ${a.month}`, a.month);
      }
      continue;
    }

    if (t.splits.length) {
      let rest = t.amount;
      for (const s of t.splits) {
        rest -= s.amount;
        push(toIls(s.amount, baseDate), s.categoryId ?? t.categoryId, baseDate, s.id, 'חלק מפיצול');
      }
      if (rest !== 0) push(toIls(rest, baseDate), t.categoryId, baseDate, null, 'יתרת פיצול');
      continue;
    }

    const why = t.kind === 'refund' ? 'זיכוי – מקטין את ההוצאה בקטגוריה' : t.amount > 0 ? 'הכנסה' : t.installment ? `תשלום ${t.installment.number}/${t.installment.total} (לפי חיוב)` : 'הוצאה';
    push(toIls(t.amount, baseDate), t.categoryId, baseDate, null, why);
  }
  return { entries, skipped };
}

/** Invariant: every economic txn is either in the ledger or skipped with a reason, and amounts add up. */
export function ledgerInvariant(txns: LedgerTxn[], built: { entries: LedgerEntry[]; skipped: LedgerSkip[] }): string[] {
  const problems: string[] = [];
  const seen = new Set([...built.entries.map((e) => e.txnId), ...built.skipped.map((s) => s.txnId)]);
  for (const t of txns) if (!seen.has(t.id)) problems.push(`תנועה ${t.id} לא נכנסה ולא דולגה`);
  const byTxn = new Map<string, number>();
  for (const e of built.entries) byTxn.set(e.txnId, (byTxn.get(e.txnId) ?? 0) + e.amountIls);
  for (const t of txns) {
    const sum = byTxn.get(t.id);
    if (sum === undefined || t.installment || t.amortization?.length || t.currency !== 'ILS') continue;
    if (Math.abs(sum - t.amount) > 1 && !built.skipped.some((s) => s.txnId === t.id)) {
      // prepaid discount is the only legitimate difference
      if (!built.entries.some((e) => e.txnId === t.id && e.reason.includes('הנחה'))) problems.push(`סכום ב-ledger (${sum}) שונה מהתנועה (${t.amount}) – ${t.id}`);
    }
  }
  return problems;
}
