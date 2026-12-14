/**
 * Cash-flow forecast per checking account (plan §11.3–11.4), always on the REAL balance.
 * Conservative by design: debits are placed on their earliest possible date, income on its
 * latest typical date (moved to the next business day). A card charge on the 10th is covered
 * by the salary only if the salary is expected BEFORE the 10th.
 */
import { addDays, dateInMonth, diffDays, nextBusinessDay, ym, addMonths } from './dates.ts';
import { formatDay, formatIls } from './money.ts';

export interface ForecastEvent {
  date: string;
  amount: number;                 // signed agorot
  label: string;
  source: 'card' | 'card_estimate' | 'recurring' | 'installment' | 'income' | 'income_estimate' | 'avg_income' | 'avg_expense' | 'check' | 'manual';
  confidence: number;
  ref?: string;
}

export interface ForecastAccount {
  id: string;
  name: string;
  realBalance: number;
  balanceAsOf: string;            // date of the last scrape
  overdraftLimit: number;
  lowThreshold: number | null;
}

export interface ForecastAlert {
  type: 'card_over_balance' | 'forecast_negative' | 'forecast_over_limit' | 'low_balance';
  accountId: string;
  date: string;
  daysUntil: number;
  dedupeKey: string;
  magnitude: number;
  message: string;
  details: Record<string, unknown>;
}

export interface ForecastResult {
  accountId: string;
  cards?: CardProjection[];
  days: { date: string; balance: number; events: ForecastEvent[] }[];
  lowest: { date: string; balance: number; causes: ForecastEvent[] };
  alerts: ForecastAlert[];
  stale: boolean;
}

const ILS = formatIls;

export function simulate(acc: ForecastAccount, events: ForecastEvent[], today: string, horizonDays: number): ForecastResult {
  const end = addDays(today, horizonDays);
  const inRange = events.filter((e) => e.date >= today && e.date <= end).sort((a, b) => a.date.localeCompare(b.date) || Math.sign(a.amount) - Math.sign(b.amount));
  // same day: debits before credits (conservative)
  const days: ForecastResult['days'] = [];
  let bal = acc.realBalance;
  let lowest = { date: today, balance: bal, causes: [] as ForecastEvent[] };
  const sinceLowestStart: ForecastEvent[] = [];
  for (let d = today; d <= end; d = addDays(d, 1)) {
    const todays = inRange.filter((e) => e.date === d);
    for (const e of todays) {
      bal += e.amount;
      if (e.amount < 0) sinceLowestStart.push(e);
      if (bal < lowest.balance) lowest = { date: d, balance: bal, causes: sinceLowestStart.filter((x) => x.amount < 0).slice(-5) };
    }
    days.push({ date: d, balance: bal, events: todays });
  }

  const alerts: ForecastAlert[] = [];
  // Card charge larger than what will be in the account on that day.
  let running = acc.realBalance;
  for (const e of inRange) {
    if (e.source === 'card' && e.amount < 0) {
      const before = running;
      if (before + e.amount < 0) {
        const incomeBefore = inRange.filter((x) => x.amount > 0 && x.date < e.date);
        const incomeAfter = inRange.filter((x) => x.amount > 0 && x.date >= e.date && diffDays(x.date, e.date) <= 7);
        alerts.push({
          type: 'card_over_balance', accountId: acc.id, date: e.date, daysUntil: diffDays(e.date, today),
          dedupeKey: `card_over:${acc.id}:${e.ref ?? e.label}:${e.date}`, magnitude: -(before + e.amount),
          message: `חיוב ${e.label} של ${ILS(-e.amount)} ב-${formatDay(e.date)} גדול מהיתרה הצפויה (${ILS(before)})`,
          details: {
            cardId: e.ref ?? null,
            balanceNow: acc.realBalance,
            incomeBefore: incomeBefore.map((x) => ({ date: x.date, amount: x.amount, label: x.label })),
            incomeAfterCharge: incomeAfter.map((x) => ({ date: x.date, amount: x.amount, label: x.label })),
            charge: -e.amount,
            balanceAfter: before + e.amount,
          },
        });
      }
    }
    running += e.amount;
  }
  const threshold = acc.lowThreshold ?? 0;
  if (lowest.balance < -acc.overdraftLimit && acc.overdraftLimit > 0) {
    alerts.push({
      type: 'forecast_over_limit', accountId: acc.id, date: lowest.date, daysUntil: diffDays(lowest.date, today),
      dedupeKey: `over_limit:${acc.id}:${lowest.date.slice(0, 7)}`, magnitude: -(lowest.balance + acc.overdraftLimit),
      message: `צפי לחריגה ממסגרת ב-${formatDay(lowest.date)}: יתרה ${ILS(lowest.balance)} (מסגרת ${ILS(acc.overdraftLimit)})`,
      details: { causes: lowest.causes },
    });
  } else if (lowest.balance < threshold) {
    alerts.push({
      type: 'forecast_negative', accountId: acc.id, date: lowest.date, daysUntil: diffDays(lowest.date, today),
      dedupeKey: `negative:${acc.id}:${lowest.date.slice(0, 7)}`, magnitude: threshold - lowest.balance,
      message: `צפי ל${lowest.balance < 0 ? 'מינוס' : 'יתרה נמוכה'} ב-${formatDay(lowest.date)}: ${ILS(lowest.balance)}`,
      details: { causes: lowest.causes, threshold },
    });
  }
  return { accountId: acc.id, days, lowest, alerts, stale: diffDays(today, acc.balanceAsOf) >= 1 };
}

// ── event builders ──────────────────────────────────────────────────────────────────────

export interface ExpectedIncome {
  id: string;
  accountId: string;
  name: string;
  dayFrom: number;
  dayTo: number;
  amountTypical: number;
  confidence: number;
  lastSeenDate: string | null;
}

/** Income goes on its LATEST typical day, moved to the next business day if needed. */
export function incomeEvents(items: ExpectedIncome[], today: string, horizonDays: number, minConfidence = 0.5): ForecastEvent[] {
  const out: ForecastEvent[] = [];
  const end = addDays(today, horizonDays);
  const { y, m } = ym(today);
  for (const it of items) {
    if (it.confidence < minConfidence) continue;
    for (let i = 0; i <= Math.ceil(horizonDays / 28); i++) {
      const p = addMonths(y, m, i);
      const date = nextBusinessDay(dateInMonth(p.y, p.m, it.dayTo));
      if (date < today || date > end) continue;
      // already received this month?
      if (it.lastSeenDate && it.lastSeenDate.slice(0, 7) === `${p.y}-${String(p.m).padStart(2, '0')}`) continue;
      out.push({ date, amount: it.amountTypical, label: it.name, source: 'income', confidence: it.confidence, ref: it.id });
    }
  }
  return out;
}

export interface RecurringDebit {
  id: string;
  name: string;
  dayOfMonth: number;
  amountTypical: number;
  amountMax: number | null;
  lastSeenDate: string | null;
}

/** Recurring debits on their earliest date; amount = the max seen (conservative). */
export function recurringEvents(items: RecurringDebit[], today: string, horizonDays: number): ForecastEvent[] {
  const out: ForecastEvent[] = [];
  const end = addDays(today, horizonDays);
  const { y, m } = ym(today);
  for (const it of items) {
    for (let i = 0; i <= Math.ceil(horizonDays / 28); i++) {
      const p = addMonths(y, m, i);
      const date = dateInMonth(p.y, p.m, it.dayOfMonth);
      if (date < today || date > end) continue;
      if (it.lastSeenDate && it.lastSeenDate.slice(0, 7) === `${p.y}-${String(p.m).padStart(2, '0')}`) continue;
      out.push({ date, amount: -(it.amountMax ?? it.amountTypical), label: it.name, source: 'recurring', confidence: 0.8, ref: it.id });
    }
  }
  return out;
}

// ── card charge projection (pace) ─────────────────────────────────────────────────────

export interface CycleTxn { txnDate: string; amount: number; installment: boolean } // amount: positive spend (agorot)
export interface CardProjection {
  accountId: string;
  name: string;
  chargeDate: string;           // the next charge date
  known: number;                // what the card company already lists for that date (agorot, positive)
  knownInstallments: number;
  average: number;              // average charge of recent cycles, purchases only (no installments)
  typicalShareByNow: number;    // 0..1: share of a cycle's purchases usually made by this many days before the charge
  paceProjection: number | null;// purchases so far ÷ typical share
  projected: number;            // expected final charge for that date (agorot, positive)
  remaining: number;            // projected − known (≥ 0) – what is still expected to be added
  cycles: number;
  explanation: string;
}

/** The card's billing day of month: what you set, otherwise the most common day of the past bills. */
export function usualChargeDay(billingDay: number | null, pastBillDates: string[]): number | null {
  if (billingDay) return billingDay;
  const freq = new Map<number, number>();
  for (const d of pastBillDates) freq.set(Number(d.slice(8, 10)), (freq.get(Number(d.slice(8, 10))) ?? 0) + 1);
  return [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/**
 * The next regular bill among the charge dates the card company lists. A posting on another day (an immediate
 * charge, or a credit paid out right away) is listed too, but it is not "the next bill". A weekend or a holiday
 * may move a bill by a few days. Without a known billing day, the date with the most transactions is the bill.
 */
export function nextRegularBill(upcoming: { date: string; count: number }[], day: number | null): string | null {
  const sorted = [...upcoming].sort((a, b) => a.date.localeCompare(b.date));
  if (!day) return sorted.sort((a, b) => b.count - a.count)[0]?.date ?? null;
  return sorted.find((u) => { const gap = Math.abs(Number(u.date.slice(8, 10)) - day); return Math.min(gap, 30 - gap) <= 3; })?.date ?? null;
}

/**
 * Expected charge of the next card bill. Known purchases so far are scaled by the usual pace of past cycles
 * ("by 10 days before the charge you usually reach 50%") and blended with the average: early in the cycle the
 * average dominates, later the actual pace does (weight = √share). Installments are added as known.
 */
export function projectCardCycle(p: { accountId: string; name: string; chargeDate: string; today: string; current: CycleTxn[]; past: { chargeDate: string; txns: CycleTxn[] }[] }): CardProjection {
  const purchases = (t: CycleTxn[]) => t.filter((x) => !x.installment).reduce((a, x) => a + x.amount, 0);
  const knownInst = p.current.filter((x) => x.installment).reduce((a, x) => a + x.amount, 0);
  const soFar = purchases(p.current);
  const daysLeft = Math.max(0, diffDays(p.chargeDate, p.today));
  const past = p.past.filter((c) => purchases(c.txns) > 0);
  const average = past.length ? Math.round(past.reduce((a, c) => a + purchases(c.txns), 0) / past.length) : soFar;
  // Share of each past cycle's purchases already made `daysLeft` days before its charge.
  const shares = past.map((c) => {
    const tot = purchases(c.txns);
    const cut = addDays(c.chargeDate, -daysLeft);
    return c.txns.filter((x) => !x.installment && x.txnDate <= cut).reduce((a, x) => a + x.amount, 0) / tot;
  });
  const share = shares.length ? Math.min(1, Math.max(0, shares.reduce((a, b) => a + b, 0) / shares.length)) : daysLeft === 0 ? 1 : 0;
  const pace = share >= 0.08 ? Math.round(soFar / share) : null;
  const w = Math.sqrt(share);
  let projectedPurchases = pace === null ? Math.max(soFar, average) : Math.round(w * pace + (1 - w) * average);
  if (daysLeft === 0) projectedPurchases = soFar; // charge day: the bill is final
  projectedPurchases = Math.max(projectedPurchases, soFar);
  const projected = projectedPurchases + knownInst;
  const known = soFar + knownInst;
  const pct = Math.round(share * 100);
  const explanation = daysLeft === 0 ? `החיוב היום – הסכום סופי.`
    : !past.length ? `אין עדיין היסטוריה של חיובים – לפי מה שכבר נרשם.`
    : `בדרך כלל ${daysLeft} ימים לפני החיוב כבר נצברים ~${pct}% מהקניות של המחזור. עד עכשיו נצברו ${ILS(soFar)}${pace !== null ? ` → בקצב הזה ${ILS(pace)}` : ''}; ממוצע ${past.length} המחזורים האחרונים ${ILS(average)}. שקלול (${Math.round(w * 100)}% קצב, ${100 - Math.round(w * 100)}% ממוצע) + תשלומים ${ILS(knownInst)} = ${ILS(projected)}.`;
  return { accountId: p.accountId, name: p.name, chargeDate: p.chargeDate, known, knownInstallments: knownInst, average, typicalShareByNow: share, paceProjection: pace, projected, remaining: Math.max(0, projected - known), cycles: past.length, explanation };
}

/** Spread a monthly amount as weekly events from `from` until `to` (inclusive). */
export function weeklyEvents(monthly: number, from: string, to: string, label: string, source: ForecastEvent['source']): ForecastEvent[] {
  const out: ForecastEvent[] = [];
  if (!monthly) return out;
  const perWeek = Math.round((monthly * 12) / 52);
  for (let d = addDays(from, 6); d <= to; d = addDays(d, 7)) out.push({ date: d, amount: perWeek, label, source, confidence: 0.5 });
  return out;
}

/** Spread a total evenly over weekly dates between `from` (exclusive) and `to` (inclusive); at least one event. */
export function spreadEvents(total: number, from: string, to: string, label: string, source: ForecastEvent['source']): ForecastEvent[] {
  if (!total || to <= from) return [];
  const dates: string[] = [];
  for (let d = addDays(from, Math.min(6, Math.max(1, diffDays(to, from)))); d <= to; d = addDays(d, 7)) dates.push(d);
  if (!dates.length) dates.push(to);
  const each = Math.round(total / dates.length);
  return dates.map((d) => ({ date: d, amount: each, label, source, confidence: 0.5 }));
}
