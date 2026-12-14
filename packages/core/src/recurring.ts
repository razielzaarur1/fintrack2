/**
 * Recurring charges and expected income (plan §11.1–11.2).
 * Detection is statistical and explainable; nothing enters the forecast before approval
 * (unless the user disabled approval). Monitoring produces the alerts the user asked for:
 * price increase, charge that did not arrive, unusual amount, "maybe ended", salary missing.
 */
import { addDays, dateInMonth, diffDays, ym, addMonths } from './dates.ts';
import { isNamePrefix, cmpForm } from './text.ts';
import { median, pctDiff, formatDay, formatIls } from './money.ts';

export interface RecTxn {
  id: string;
  accountId: string;
  txnDate: string;
  amount: number;
  signature: string | null;
  categoryId: string | null;
  /** The business name as listed. */
  merchant?: string | null;
}

export interface RecurringCandidate {
  key: string;                    // accountId|signature|direction
  accountId: string;
  signature: string;
  direction: 'debit' | 'credit';
  frequency: 'monthly' | 'bimonthly' | 'yearly';
  dayOfMonth: number;
  dayFrom: number;
  dayTo: number;
  amountTypical: number;
  amountMin: number;
  amountMax: number;
  variable: boolean;
  occurrences: number;
  monthsSeen: string[];
  lastDate: string;
  lastAmount: number;
  confidence: number;
  explanation: string;
  categoryId: string | null;
}

export interface RecurringParams {
  minOccurrences: number;
  windowMonths: number;
  dayTolerance: number;
  amountTolerancePct: number;
}

/** Circular-aware spread of days-of-month (28→2 is a spread of 5, not 26). */
function daySpread(days: number[]): { center: number; spread: number; from: number; to: number } {
  const sorted = [...days].sort((a, b) => a - b);
  let best = { center: sorted[0]!, spread: Infinity, from: sorted[0]!, to: sorted[0]! };
  for (let shift = 0; shift < sorted.length; shift++) {
    const rot = sorted.map((d, i) => (i < shift ? d + 31 : d));
    const lo = Math.min(...rot);
    const hi = Math.max(...rot);
    if (hi - lo < best.spread) {
      const c = median(rot);
      best = { center: ((c - 1) % 31) + 1, spread: hi - lo, from: ((lo - 1) % 31) + 1, to: ((hi - 1) % 31) + 1 };
    }
  }
  return best;
}

export function detectRecurring(txns: RecTxn[], today: string, p: RecurringParams): RecurringCandidate[] {
  const { y, m } = ym(today);
  const startIdx = addMonths(y, m, -p.windowMonths);
  const windowStart = dateInMonth(startIdx.y, startIdx.m, 1);
  const groups = new Map<string, RecTxn[]>();
  for (const t of txns) {
    if (!t.signature || t.txnDate < windowStart || t.amount === 0) continue;
    const key = `${t.accountId}|${t.signature}|${t.amount < 0 ? 'debit' : 'credit'}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(t);
  }
  const out: RecurringCandidate[] = [];
  for (const [key, list] of groups) {
    // one occurrence per month (the largest), so a refund in the same month does not break it
    const byMonth = new Map<string, RecTxn>();
    for (const t of list) {
      const mk = t.txnDate.slice(0, 7);
      const prev = byMonth.get(mk);
      if (!prev || Math.abs(t.amount) > Math.abs(prev.amount)) byMonth.set(mk, t);
    }
    const occ = [...byMonth.values()].sort((a, b) => a.txnDate.localeCompare(b.txnDate));
    if (occ.length < p.minOccurrences) continue;
    const ds = daySpread(occ.map((t) => Number(t.txnDate.slice(8, 10))));
    if (ds.spread > p.dayTolerance * 2) continue;
    const amounts = occ.map((t) => Math.abs(t.amount));
    const typical = median(amounts);
    const min = Math.min(...amounts);
    const max = Math.max(...amounts);
    const variable = amounts.some((a) => pctDiff(a, typical) > p.amountTolerancePct);
    const gaps = occ.slice(1).map((t, i) => diffDays(t.txnDate, occ[i]!.txnDate));
    const g = median(gaps);
    const frequency = g > 300 ? 'yearly' : g > 50 ? 'bimonthly' : 'monthly';
    const [accountId, signature, direction] = key.split('|') as [string, string, 'debit' | 'credit'];
    const last = occ[occ.length - 1]!;
    const confidence = Math.min(1, (occ.length / p.windowMonths) * (variable ? 0.7 : 1) * (1 - ds.spread / 31));
    out.push({
      key, accountId, signature, direction, frequency,
      dayOfMonth: ds.center, dayFrom: ds.from, dayTo: ds.to,
      amountTypical: typical, amountMin: min, amountMax: max, variable,
      occurrences: occ.length, monthsSeen: occ.map((t) => t.txnDate.slice(0, 7)),
      lastDate: last.txnDate, lastAmount: Math.abs(last.amount),
      confidence: Number(confidence.toFixed(3)),
      explanation: `הופיע ב-${occ.length} חודשים (${occ.map((t) => `${t.txnDate.slice(5, 7)}/${t.txnDate.slice(2, 4)}`).join(', ')}), ${ds.from === ds.to ? `ביום ${ds.from}` : `בימים ${ds.from}–${ds.to}`}, סכום חציוני ${formatIls(typical)}${variable ? ` (משתנה: ${formatIls(min)}–${formatIls(max)})` : ''}`,
      categoryId: last.categoryId,
    });
  }
  return out.sort((a, b) => b.amountTypical - a.amountTypical);
}

export interface RecurringItem {
  id: string;
  accountId: string | null;
  signature: string | null;
  direction: 'debit' | 'credit';
  frequency: 'monthly' | 'bimonthly' | 'yearly' | 'weekly';
  dayOfMonth: number | null;
  amountTypical: number;
  amountMin: number | null;
  amountMax: number | null;
  status: 'pending' | 'active' | 'ended' | 'muted' | 'ignored';
  lastSeenDate: string | null;
  lastSeenAmount: number | null;
  viaCardAccountId: string | null;
  endDate: string | null;
  kind: string;
  name: string;
}

export interface RecurringAlert {
  type: 'recurring_price_up' | 'recurring_missing' | 'recurring_amount_off' | 'recurring_maybe_ended' | 'salary_missing' | 'salary_amount_off';
  itemId: string;
  dedupeKey: string;
  magnitude: number;
  message: string;
  data: Record<string, unknown>;
}

/** Expected date of the item in a given calendar month (clamped, weekend → next business day handled by forecast). */
export function expectedDateInMonth(item: Pick<RecurringItem, 'dayOfMonth'>, y: number, m: number): string | null {
  return item.dayOfMonth ? dateInMonth(y, m, item.dayOfMonth) : null;
}

/** Find this month's occurrence of an item among recent txns. */
export function findOccurrence(item: RecurringItem, txns: RecTxn[], expected: string, tolDays: number): RecTxn | null {
  let best: RecTxn | null = null;
  for (const t of txns) {
    if (item.accountId && t.accountId !== item.accountId) continue;
    // A pending charge may carry only the start of the name: then the amount has to fit too.
    if (t.signature !== item.signature && !(t.merchant && pctDiff(Math.abs(t.amount), item.amountTypical) <= 1 && isNamePrefix(cmpForm(t.merchant), cmpForm(item.name)))) continue;
    if ((t.amount < 0) !== (item.direction === 'debit')) continue;
    const d = Math.abs(diffDays(t.txnDate, expected));
    if (d > tolDays + 3) continue;
    if (!best || Math.abs(diffDays(best.txnDate, expected)) > d) best = t;
  }
  return best;
}

export function monitorRecurring(
  items: RecurringItem[],
  recentTxns: RecTxn[],
  today: string,
  p: { dayTolerance: number; amountTolerancePct: number; maybeEndedMonths: number },
): RecurringAlert[] {
  const alerts: RecurringAlert[] = [];
  const { y, m } = ym(today);
  for (const it of items) {
    if (it.status !== 'active' || !it.dayOfMonth || it.frequency !== 'monthly') continue;
    if (it.endDate && it.endDate < today) continue;
    const isIncome = it.direction === 'credit';
    const expected = expectedDateInMonth(it, y, m)!;
    const occ = findOccurrence(it, recentTxns, expected, p.dayTolerance);
    const monthKey = `${y}-${String(m).padStart(2, '0')}`;
    if (occ) {
      const amt = Math.abs(occ.amount);
      const prev = it.lastSeenAmount ?? it.amountTypical;
      // Fixed-price items (subscriptions, standing orders): ANY increase of ₪1+ over the previous charge is reported.
      const spread = (it.amountMax ?? it.amountTypical) - (it.amountMin ?? it.amountTypical);
      const fixedPrice = spread <= Math.max(100, it.amountTypical * 0.02) || prev === it.amountTypical;
      if (!isIncome && amt > prev && occ.txnDate.slice(0, 7) !== (it.lastSeenDate ?? '').slice(0, 7) && (fixedPrice ? amt - prev >= 100 : pctDiff(amt, it.amountTypical) > p.amountTolerancePct)) {
        alerts.push({
          type: 'recurring_price_up', itemId: it.id, dedupeKey: `price_up:${it.id}:${amt}`, magnitude: amt - prev,
          message: `"${it.name}" עלה מ-${formatIls(prev)} ל-${formatIls(amt)}`, data: { from: prev, to: amt, txnId: occ.id },
        });
      } else if (pctDiff(amt, it.amountTypical) > p.amountTolerancePct && !(it.amountMin && it.amountMax && amt >= it.amountMin && amt <= it.amountMax)) {
        alerts.push({
          type: isIncome ? 'salary_amount_off' : 'recurring_amount_off', itemId: it.id, dedupeKey: `amount_off:${it.id}:${monthKey}`, magnitude: Math.abs(amt - it.amountTypical),
          message: `"${it.name}" ${isIncome ? 'נכנס' : 'ירד'} בסכום חריג: ${formatIls(amt)} (בדרך כלל ${formatIls(it.amountTypical)})`, data: { amount: amt, typical: it.amountTypical, txnId: occ.id },
        });
      }
      continue;
    }
    const deadline = addDays(expected, p.dayTolerance + 1);
    if (today > deadline) {
      alerts.push({
        type: isIncome ? 'salary_missing' : 'recurring_missing', itemId: it.id, dedupeKey: `missing:${it.id}:${monthKey}`, magnitude: it.amountTypical,
        message: isIncome ? `"${it.name}" לא נכנס החודש (צפוי בסביבות ${formatDay(expected)})` : `"${it.name}" לא ירד החודש (צפוי בסביבות ${formatDay(expected)})`,
        data: { expected, typical: it.amountTypical },
      });
    }
    if (it.lastSeenDate) {
      const monthsSince = (y * 12 + m) - (Number(it.lastSeenDate.slice(0, 4)) * 12 + Number(it.lastSeenDate.slice(5, 7)));
      if (monthsSince >= p.maybeEndedMonths && !isIncome) {
        alerts.push({
          type: 'recurring_maybe_ended', itemId: it.id, dedupeKey: `ended:${it.id}:${it.lastSeenDate}`, magnitude: it.amountTypical,
          message: `"${it.name}" לא הופיע ${monthsSince} חודשים – אולי הסתיים?`, data: { lastSeen: it.lastSeenDate },
        });
      }
    }
  }
  return alerts;
}
