/**
 * Deterministic anomaly checks (plan §13.1). Each finding explains itself and proposes an
 * action. Findings never change data on their own.
 */
import { diffDays } from './dates.ts';
import { formatDay, formatIls } from './money.ts';
import type { Statement } from './links.ts';

export interface Finding {
  checkKey: string;
  dedupeKey: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  body: string;
  txnIds: string[];
  data: Record<string, unknown>;
  suggestion?: { action: string; label: string; payload?: Record<string, unknown> };
}

export interface CheckTxn {
  id: string;
  accountId: string;
  accountKind: string;
  txnDate: string;
  postedDate: string | null;
  amount: number;
  status: 'pending' | 'posted' | 'voided';
  pendingSince: string | null;
  kind: string;
  signature: string | null;
  categoryId: string | null;
  categorySource: string;
  categoryBehavior: string | null;
  originalCurrency: string | null;
  fxSpreadPct: number | null;
  isSplit: boolean;
  rawChargedAmount: number | null;    // from scraper raw data (agorot, signed)
  installment: { number: number; total: number; dealAmount: number | null } | null;
  linkedPurchaseAmount: number | null; // for fees linked via fee_of
}

const ILS = formatIls;

export function runTxnChecks(txns: CheckTxn[], today: string, p: { pendingFindingDays: number; fxSpreadPctWarn: number; disabled?: string[] }): Finding[] {
  const out: Finding[] = [];
  const off = new Set(p.disabled ?? []);
  const add = (f: Finding) => { if (!off.has(f.checkKey)) out.push(f); };
  const dupMap = new Map<string, CheckTxn[]>();

  for (const t of txns) {
    if (t.status === 'voided') continue;
    if (t.status === 'pending') {
      const since = String(t.pendingSince ?? t.txnDate).slice(0, 10);
      const age = diffDays(today, since);
      if (age > p.pendingFindingDays) {
        add({ checkKey: 'pending_old', dedupeKey: `pending_old:${t.id}`, severity: 'warning', title: 'תנועה זמנית תקועה', body: `התנועה זמנית כבר ${age} ימים (${ILS(t.amount)}). ייתכן שבוטלה או שלא חויבה.`, txnIds: [t.id], data: { age }, suggestion: { action: 'void', label: 'סמן כמבוטלת' } });
      }
    }
    if (t.rawChargedAmount !== null && t.rawChargedAmount !== undefined && Math.abs(Math.abs(t.rawChargedAmount) - Math.abs(t.amount)) > 1) {
      add({ checkKey: 'amount_vs_raw', dedupeKey: `amount_vs_raw:${t.id}`, severity: 'critical', title: 'סכום לא תואם לנתוני הבנק', body: `הסכום השמור ${ILS(t.amount)} שונה מהסכום שחויב לפי הנתונים הגולמיים ${ILS(t.rawChargedAmount)}.`, txnIds: [t.id], data: { stored: t.amount, raw: t.rawChargedAmount }, suggestion: { action: 'fix_amount', label: 'עדכן לסכום מהבנק', payload: { amount: t.rawChargedAmount } } });
    }
    if (t.installment?.dealAmount) {
      const total = Math.abs(t.amount) * t.installment.total;
      const diffPct = Math.abs(total - Math.abs(t.installment.dealAmount)) / Math.abs(t.installment.dealAmount) * 100;
      if (diffPct > 2) {
        add({ checkKey: 'installment_sum', dedupeKey: `installment_sum:${t.id}`, severity: total > Math.abs(t.installment.dealAmount) ? 'warning' : 'info', title: 'סכום התשלומים לא מסתדר', body: `${t.installment.total} תשלומים × ${ILS(Math.abs(t.amount))} = ${ILS(total)}, אבל סכום העסקה ${ILS(Math.abs(t.installment.dealAmount))} (פער ${diffPct.toFixed(1)}% – ריבית או טעות).`, txnIds: [t.id], data: { total, deal: t.installment.dealAmount } });
      }
    }
    if (t.fxSpreadPct !== null && t.fxSpreadPct > p.fxSpreadPctWarn) {
      add({ checkKey: 'fx_spread', dedupeKey: `fx_spread:${t.id}`, severity: 'warning', title: 'עמלת המרה גבוהה', body: `השער בפועל גבוה ב-${t.fxSpreadPct.toFixed(2)}% מהשער היציג (סף ${p.fxSpreadPctWarn}%).`, txnIds: [t.id], data: { spread: t.fxSpreadPct } });
    }
    if (t.kind === 'fee' && t.linkedPurchaseAmount) {
      const ratio = Math.abs(t.amount) / Math.abs(t.linkedPurchaseAmount);
      if (ratio > 0.05) add({ checkKey: 'fee_ratio', dedupeKey: `fee_ratio:${t.id}`, severity: 'warning', title: 'עמלה לא הגיונית ביחס לפעולה', body: `העמלה ${ILS(Math.abs(t.amount))} היא ${(ratio * 100).toFixed(1)}% מהעסקה.`, txnIds: [t.id], data: { ratio } });
    }
    if (diffDays(t.txnDate, today) > 1 && t.status !== 'pending' && t.accountKind !== 'credit_card') {
      add({ checkKey: 'invalid_date', dedupeKey: `future_date:${t.id}`, severity: 'warning', title: 'תאריך עתידי', body: `תאריך העסקה ${formatDay(t.txnDate)} נמצא בעתיד.`, txnIds: [t.id], data: {} });
    }
    if (t.postedDate && diffDays(t.txnDate, t.postedDate) > 3) {
      add({ checkKey: 'invalid_date', dedupeKey: `posted_before:${t.id}`, severity: 'info', title: 'תאריך חיוב לפני תאריך העסקה', body: `העסקה ${formatDay(t.txnDate)} חויבה ב-${formatDay(t.postedDate)}.`, txnIds: [t.id], data: {} });
    }
    if (t.categoryBehavior === 'expense' && t.amount > 0 && t.kind !== 'refund' && t.accountKind === 'checking') {
      add({ checkKey: 'direction_category', dedupeKey: `direction:${t.id}`, severity: 'info', title: 'זיכוי בקטגוריית הוצאה', body: 'זיכוי בעו"ש שאינו החזר סווג לקטגוריית הוצאה – הוא מקטין את ההוצאות.', txnIds: [t.id], data: {} });
    }
    if (t.status === 'posted' && t.signature && !t.isSplit) {
      const k = `${t.accountId}|${t.signature}|${t.amount}|${t.txnDate}`;
      (dupMap.get(k) ?? dupMap.set(k, []).get(k)!).push(t);
    }
  }
  for (const [k, list] of dupMap) {
    if (list.length < 2) continue;
    add({ checkKey: 'duplicate', dedupeKey: `duplicate:${k}`, severity: 'info', title: 'כפילות חשודה', body: `${list.length} תנועות זהות (אותו חשבון, עסק, סכום ויום). ייתכן שזה תקין (שתי קניות זהות).`, txnIds: list.map((t) => t.id), data: {}, suggestion: { action: 'review_duplicates', label: 'בדוק ובחר' } });
  }
  return out;
}

export interface BalanceMovement {
  postedDate: string | null; txnDate: string; amount: number; arrivedAt?: string | null;
  /** Left out = posted. A cancelled one matters only if it was pending once. */
  status?: 'posted' | 'pending' | 'voided'; pendingSince?: string | null; cancelledAt?: string | null;
}

/** Can up to three of these add up to exactly this? (Exact, so that a movement that is really missing is not explained away.) */
function addsUpTo(target: number, values: number[]): boolean {
  const search = (from: number, left: number, n: number): boolean => left === 0 || (n > 0 && values.some((v, i) => i >= from && search(i + 1, left - v, n - 1)));
  return search(0, target, 3);
}

/**
 * Movements the bank may count in its balance before or after it lists them as final, as what each would add to the gap:
 * one that waits (a request to buy securities can lower the balance at once, or only when it is carried out), and one
 * of the very day of a reading.
 */
function movementsAtTheEdge(a: string, b: string, txns: BalanceMovement[]): number[] {
  const dayA = a.slice(0, 10), dayB = b.slice(0, 10);
  const from = Date.parse(a), to = Date.parse(b);
  const out: number[] = [];
  for (const t of txns) {
    const status = t.status ?? 'posted';
    const day = t.postedDate ?? t.txnDate;
    const counted = status === 'posted' && day > dayA && day <= dayB;
    const waitedFrom = t.pendingSince ? Date.parse(t.pendingSince) : null;
    const waitedTo = status === 'pending' ? Infinity : Date.parse((status === 'voided' ? t.cancelledAt : t.arrivedAt) ?? '');
    const waitedAt = (time: number) => waitedFrom !== null && waitedFrom <= time && waitedTo > time;
    if (counted) { if (day === dayB || waitedAt(from)) out.push(-t.amount); continue; }
    if (waitedAt(to) || (status === 'posted' && day === dayA)) out.push(t.amount);
    if (waitedAt(from) && !waitedAt(to)) out.push(-t.amount);
  }
  return out;
}

/** Balance continuity: previous real balance + movements must equal the next scraped balance. */
export function checkBalanceContinuity(
  accountId: string,
  snapshots: { asOf: string; balance: number }[],
  txns: BalanceMovement[],
  tolerance = 100,
): Finding[] {
  const out: Finding[] = [];
  const postedTxns = txns.filter((t) => (t.status ?? 'posted') === 'posted');
  const s = [...snapshots].sort((a, b) => a.asOf.localeCompare(b.asOf));
  for (let i = 1; i < s.length; i++) {
    const a = s[i - 1]!;
    const b = s[i]!;
    const moved = postedTxns.filter((t) => { const d = t.postedDate ?? t.txnDate; return d > a.asOf.slice(0, 10) && d <= b.asOf.slice(0, 10); }).reduce((x, t) => x + t.amount, 0);
    const gap = b.balance - (a.balance + moved);
    // The bank dates a movement by its value date, which can be earlier than the day it reaches the balance.
    // So it also adds up if the movements that first arrived between the two reads explain the difference.
    const from = Date.parse(a.asOf), to = Date.parse(b.asOf);
    const arrived = postedTxns.filter((t) => { const at = Date.parse(t.arrivedAt ?? ''); return at > from && at <= to; }).reduce((x, t) => x + t.amount, 0);
    if (Math.abs(gap) > tolerance && Math.abs(b.balance - (a.balance + arrived)) > tolerance && !addsUpTo(gap, movementsAtTheEdge(a.asOf, b.asOf, txns))) {
      out.push({ checkKey: 'balance_continuity', dedupeKey: `continuity:${accountId}:${b.asOf.slice(0, 10)}`, severity: 'warning', title: 'יתרה לא מסתדרת עם התנועות', body: `יתרה קודמת ${ILS(a.balance)} + תנועות ${ILS(moved)} ≠ יתרה חדשה ${ILS(b.balance)} (פער ${ILS(gap)}). ייתכן שחסרות תנועות.`, txnIds: [], data: { gap, accountId, from: a.asOf, to: b.asOf } });
    }
  }
  return out;
}

export function checkStatement(st: Statement, bank: { id: string; amount: number } | null, tolerance = 100): Finding | null {
  if (!bank) return null;
  const gap = Math.abs(bank.amount) - Math.abs(st.itemsTotal);
  if (Math.abs(gap) <= tolerance) return null;
  return {
    checkKey: 'statement_mismatch', dedupeKey: `statement:${st.key}`, severity: 'warning', title: 'חיוב כרטיס לא תואם לעסקאות',
    body: `חיוב הבנק ${ILS(Math.abs(bank.amount))} מול סכום העסקאות בכרטיס לתאריך ${st.chargeDate}: ${ILS(Math.abs(st.itemsTotal))} (פער ${ILS(gap)}). חסרות עסקאות בסריקה?`,
    txnIds: [bank.id, ...st.txnIds], data: { gap, chargeDate: st.chargeDate },
  };
}

/** Auto classification that contradicts the majority of the user's confirmed choices for the merchant. */
export function checkSuspiciousClassification(t: { id: string; signature: string | null; categoryId: string | null; categorySource: string }, confirmed: Map<string, Map<string, number>>, catName: (id: string) => string): Finding | null {
  if (!t.signature || !t.categoryId || t.categorySource === 'manual') return null;
  const votes = confirmed.get(t.signature);
  if (!votes) return null;
  const total = [...votes.values()].reduce((a, b) => a + b, 0);
  const [topCat, topN] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]!;
  if (topCat !== t.categoryId && topN / total >= 0.7 && topN >= 2) {
    return { checkKey: 'suspicious_classification', dedupeKey: `suspicious:${t.id}`, severity: 'info', title: 'סיווג חשוד', body: `סווג ל"${catName(t.categoryId)}", אבל ${topN} מתוך ${total} הסיווגים שלך לעסק הזה הם "${catName(topCat)}".`, txnIds: [t.id], data: {}, suggestion: { action: 'set_category', label: `שנה ל"${catName(topCat)}"`, payload: { categoryId: topCat } } };
  }
  return null;
}
