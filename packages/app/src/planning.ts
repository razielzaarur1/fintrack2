/**
 * Recurring items, expected income, cash-flow forecast and the alerts they produce
 * (plan §11). Runs daily and after every scrape.
 */
import { addDays, addMonths, dateInMonth, diffDays, formatIls, detectRecurring, incomeEvents, monitorRecurring, nextRegularBill, usualChargeDay, projectCardCycle, recurringEvents, remainingInstallments, simulate, spreadEvents, todayIn, toAgorot, weeklyEvents, ym, type CardProjection, type CycleTxn, type ForecastEvent, type ForecastResult, type RecTxn, type RecurringItem } from '@fintrack/core';
import type { AppContext, Q } from './context.ts';
import { loadCatalogs } from './catalog.ts';
import { enqueue } from './notify.ts';
import { loadSettings } from './settings.ts';

const ILS = formatIls;

async function recentTxns(ctx: AppContext, q: Q, from: string): Promise<(RecTxn & { merchant: string | null; sigIdx: string | null })[]> {
  const rows = (await q.query<{ id: string; account_id: string; txn_date: string; amount: string; signature_enc: string | null; merchant_signature: string | null; category_id: string | null; merchant_enc: string | null; tx_kind: string }>(
    `SELECT t.id, t.account_id, t.txn_date, t.amount, t.signature_enc, t.merchant_signature, t.category_id, t.merchant_enc, t.tx_kind
     FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND t.txn_date >= $2 AND t.status <> 'voided'`, [ctx.userId, from])).rows;
  return rows
    .filter((r) => !['card_settlement', 'own_transfer', 'prepaid_load', 'credit_line', 'adjustment'].includes(r.tx_kind))
    .map((r) => ({ id: r.id, accountId: r.account_id, txnDate: r.txn_date, amount: toAgorot(r.amount), signature: r.signature_enc ? ctx.cipher.decrypt(r.signature_enc) : null, categoryId: r.category_id, merchant: ctx.cipher.decrypt(r.merchant_enc), sigIdx: r.merchant_signature }));
}

export async function detectAndStoreRecurring(ctx: AppContext): Promise<{ created: number; updated: number }> {
  const s = await loadSettings(ctx.db, ctx.userId);
  const today = todayIn(s.general.timezone, ctx.now());
  return ctx.db.tx(async (q) => {
    const cat = await loadCatalogs(q, ctx.userId);
    const txns = await recentTxns(ctx, q, addDays(today, -31 * (s.recurring.windowMonths + 1)));
    const cands = detectRecurring(txns, today, s.recurring);
    let created = 0, updated = 0;
    for (const c of cands) {
      const sigIdx = ctx.cipher.blindIndex(c.signature);
      const acc = cat.accounts.get(c.accountId);
      const latest = txns.filter((t) => t.signature === c.signature && t.accountId === c.accountId).sort((a, b) => b.txnDate.localeCompare(a.txnDate))[0];
      if (c.direction === 'credit') {
        if (!s.recurring.detectIncome || acc?.kind !== 'checking') continue;
        const ex = (await q.query<{ id: string }>('SELECT id FROM expected_income WHERE account_id=$1 AND merchant_signature=$2', [c.accountId, sigIdx])).rows[0];
        if (ex) {
          await q.query('UPDATE expected_income SET day_from=$2, day_to=$3, amount_typical=$4, confidence=$5, last_seen_date=$6 WHERE id=$1', [ex.id, c.dayFrom, c.dayTo, c.amountTypical / 100, c.confidence, c.lastDate]);
          updated++;
        } else {
          await q.query(`INSERT INTO expected_income(user_id, account_id, merchant_signature, display_name_enc, day_from, day_to, amount_typical, confidence, status, last_seen_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [ctx.userId, c.accountId, sigIdx, ctx.cipher.encrypt(latest?.merchant ?? c.signature), c.dayFrom, c.dayTo, c.amountTypical / 100, c.confidence, s.recurring.requireApproval ? 'pending' : 'active', c.lastDate]);
          created++;
        }
        continue;
      }
      const ex = (await q.query<{ id: string; status: string }>('SELECT id, status FROM recurring_items WHERE account_id=$1 AND merchant_signature=$2 AND direction=$3', [c.accountId, sigIdx, c.direction])).rows[0];
      let id = ex?.id;
      if (ex) {
        // Run AFTER monitorAndAlert: last_seen moves forward only once the alerts compared against it.
        await q.query('UPDATE recurring_items SET day_of_month=$2, amount_typical=$3, amount_min=$4, amount_max=$5, frequency=$6, last_seen_date=$7, last_seen_amount=$8 WHERE id=$1', [ex.id, c.dayOfMonth, c.amountTypical / 100, c.amountMin / 100, c.amountMax / 100, c.frequency, c.lastDate, c.lastAmount / 100]);
        updated++;
      } else {
        id = (await q.query<{ id: string }>(
          `INSERT INTO recurring_items(user_id, account_id, merchant_signature, display_name_enc, kind, direction, frequency, day_of_month, amount_typical, amount_min, amount_max, source, status, via_card_account_id, last_seen_date, last_seen_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'detected',$12,$13,$14,$15) RETURNING id`,
          [ctx.userId, c.accountId, sigIdx, ctx.cipher.encrypt(latest?.merchant ?? c.signature), acc?.kind === 'credit_card' ? 'subscription' : 'standing_order', c.direction, c.frequency, c.dayOfMonth,
            c.amountTypical / 100, c.amountMin / 100, c.amountMax / 100, s.recurring.requireApproval ? 'pending' : 'active', acc?.kind === 'credit_card' ? c.accountId : null, c.lastDate, c.lastAmount / 100])).rows[0]!.id;
        created++;
        await enqueue(q, ctx.userId, s, { type: 'recurring_new', dedupeKey: `recurring_new:${id}`, title: 'זוהה חיוב קבוע חדש', body: `${ILS(c.amountTypical)} בסביבות ה-${c.dayOfMonth} לחודש. ${c.explanation}`, magnitude: c.amountTypical, ref: { recurringId: id }, facts: { amount: c.amountTypical, day: c.dayOfMonth, explanation: c.explanation }, buttons: [{ label: 'אשר', action: 'recurring_confirm', payload: { id } }, { label: 'זה לא קבוע', action: 'recurring_ignore', payload: { id } }] }, ctx.now());
      }
      await q.query(`UPDATE transactions SET recurring_id=$1 WHERE account_id=$2 AND merchant_signature=$3 AND recurring_id IS NULL AND (amount < 0) = $4`, [id, c.accountId, sigIdx, c.direction === 'debit']);
    }
    return { created, updated };
  });
}

async function loadItems(ctx: AppContext, q: Q): Promise<RecurringItem[]> {
  const rows = (await q.query<Record<string, unknown>>(
    `SELECT r.*, (SELECT x.signature_enc FROM transactions x WHERE x.recurring_id = r.id AND x.signature_enc IS NOT NULL LIMIT 1) AS sig_enc
     FROM recurring_items r WHERE r.user_id=$1`, [ctx.userId])).rows;
  return rows.map((r) => ({
    id: String(r.id), accountId: (r.account_id as string) ?? null, signature: r.sig_enc ? ctx.cipher.decrypt(r.sig_enc as string) : null,
    direction: r.direction as 'debit' | 'credit', frequency: r.frequency as RecurringItem['frequency'], dayOfMonth: (r.day_of_month as number) ?? null,
    amountTypical: toAgorot(r.amount_typical as string), amountMin: r.amount_min === null ? null : toAgorot(r.amount_min as string), amountMax: r.amount_max === null ? null : toAgorot(r.amount_max as string),
    status: r.status as RecurringItem['status'], lastSeenDate: (r.last_seen_date as string) ?? null, lastSeenAmount: r.last_seen_amount === null ? null : toAgorot(r.last_seen_amount as string),
    viaCardAccountId: (r.via_card_account_id as string) ?? null, endDate: (r.end_date as string) ?? null, kind: String(r.kind), name: ctx.cipher.decrypt(r.display_name_enc as string | null) ?? 'חיוב קבוע',
  }));
}

/** Price increases, missing charges, unusual amounts, maybe-ended, salary missing → outbox. */
export async function monitorAndAlert(ctx: AppContext): Promise<number> {
  const s = await loadSettings(ctx.db, ctx.userId);
  const today = todayIn(s.general.timezone, ctx.now());
  return ctx.db.tx(async (q) => {
    const items = await loadItems(ctx, q);
    const income = (await q.query<Record<string, unknown>>(`SELECT * FROM expected_income WHERE user_id=$1 AND status='active'`, [ctx.userId])).rows;
    for (const e of income) {
      items.push({
        id: String(e.id), accountId: String(e.account_id), signature: null, direction: 'credit', frequency: 'monthly', dayOfMonth: Number(e.day_to),
        amountTypical: toAgorot(e.amount_typical as string), amountMin: null, amountMax: null, status: 'active', lastSeenDate: (e.last_seen_date as string) ?? null,
        lastSeenAmount: null, viaCardAccountId: null, endDate: null, kind: 'salary', name: ctx.cipher.decrypt(e.display_name_enc as string | null) ?? 'הכנסה קבועה',
      });
    }
    // income items match by signature blind index → resolve plaintext from a matching txn
    for (const it of items) {
      if (it.signature || it.direction !== 'credit') continue;
      const sig = (await q.query<{ signature_enc: string }>(`SELECT t.signature_enc FROM transactions t JOIN expected_income e ON e.merchant_signature = t.merchant_signature WHERE e.id=$1 AND t.signature_enc IS NOT NULL LIMIT 1`, [it.id])).rows[0];
      it.signature = sig ? ctx.cipher.decrypt(sig.signature_enc) : null;
    }
    const txns = await recentTxns(ctx, q, addDays(today, -45));
    const alerts = monitorRecurring(items, txns, today, { dayTolerance: s.recurring.dayTolerance, amountTolerancePct: s.recurring.amountTolerancePct, maybeEndedMonths: s.recurring.maybeEndedMonths });
    // While an account's scrape is failing, "did not arrive" may only mean it was not read yet.
    const unread = new Set((await q.query<{ id: string }>(
      'SELECT a.id FROM accounts a JOIN account_logins l ON l.id = a.login_id WHERE a.user_id=$1 AND l.last_error_class IS NOT NULL', [ctx.userId])).rows.map((r) => r.id));
    let n = 0;
    for (const a of alerts) {
      if ((a.type === 'recurring_missing' || a.type === 'salary_missing') && unread.has(items.find((i) => i.id === a.itemId)?.accountId ?? '')) continue;
      const r = await enqueue(q, ctx.userId, s, { type: a.type, dedupeKey: a.dedupeKey, title: { recurring_price_up: 'עליית מחיר', recurring_missing: 'חיוב קבוע לא ירד', recurring_amount_off: 'סכום חריג בחיוב קבוע', recurring_maybe_ended: 'חיוב קבוע אולי הסתיים', salary_missing: 'המשכורת לא נכנסה', salary_amount_off: 'משכורת בסכום חריג' }[a.type], body: a.message, magnitude: a.magnitude, ref: { recurringId: a.itemId, txnIds: a.data.txnId ? [String(a.data.txnId)] : [] }, facts: a.data, critical: a.type === 'salary_missing' }, ctx.now());
      if (r === 'queued') n++;
    }
    return n;
  });
}

export async function computeForecast(ctx: AppContext, opts: { alert?: boolean; horizonDays?: number } = {}): Promise<ForecastResult[]> {
  const s = await loadSettings(ctx.db, ctx.userId);
  const horizon = opts.horizonDays ?? s.forecast.horizonDays;
  const today = todayIn(s.general.timezone, ctx.now());
  return ctx.db.tx(async (q) => {
    const cat = await loadCatalogs(q, ctx.userId);
    const checking = [...cat.accounts.values()].filter((a) => a.kind === 'checking' && !a.closed);
    const results: ForecastResult[] = [];
    const items = await loadItems(ctx, q);
    for (const acc of checking) {
      const bal = (await q.query<{ balance_actual: string; as_of: string }>('SELECT balance_actual, as_of::text FROM balances WHERE account_id=$1 ORDER BY as_of DESC LIMIT 1', [acc.id])).rows[0];
      if (!bal) continue;
      const cards = [...cat.accounts.values()].filter((c) => c.kind === 'credit_card' && !c.closed && (c.fundingAccountId === acc.id || (!c.fundingAccountId && checking.length === 1)));
      const events: ForecastEvent[] = [];
      const cardInfo: CardProjection[] = [];
      const end = addDays(today, horizon);
      for (const c of cards) {
        // Everything the card company already lists with a charge date from today on (exactly what it shows).
        const rows = (await q.query<{ posted_date: string; txn_date: string; amount: string; inst: boolean }>(
          `SELECT posted_date::text, txn_date::text, amount::text, COALESCE(installment_total, 0) > 1 AS inst FROM transactions
           WHERE account_id=$1 AND posted_date >= $2 AND status <> 'voided' AND tx_kind NOT IN ('card_settlement')`, [c.id, addDays(today, -400)])).rows;
        const byDate = new Map<string, CycleTxn[]>();
        for (const r of rows) byDate.set(r.posted_date, [...(byDate.get(r.posted_date) ?? []), { txnDate: r.txn_date, amount: -toAgorot(r.amount), installment: r.inst }]);
        const upcomingDates = [...byDate.keys()].filter((d) => d >= today).sort();
        for (const d of upcomingDates) events.push({ date: d, amount: -byDate.get(d)!.reduce((a, x) => a + x.amount, 0), label: c.displayName, source: 'card', confidence: 1, ref: c.id });
        // Past bills: the last 6 charge dates with a meaningful total (single stray postings are not bills).
        const pastDates = [...byDate.keys()].filter((d) => d < today && byDate.get(d)!.length >= 3).sort().slice(-6);
        const day = usualChargeDay(c.billingDay, pastDates);
        const { y, m } = ym(today);
        let next = nextRegularBill(upcomingDates.map((d) => ({ date: d, count: byDate.get(d)!.length })), day);
        if (!next && day) { const t = dateInMonth(y, m, day); next = t >= today ? t : (() => { const p2 = addMonths(y, m, 1); return dateInMonth(p2.y, p2.m, day); })(); }
        if (next) {
          const proj = projectCardCycle({ accountId: c.id, name: c.displayName, chargeDate: next, today, current: byDate.get(next) ?? [], past: pastDates.map((d) => ({ chargeDate: d, txns: byDate.get(d)! })) });
          cardInfo.push(proj);
          if (proj.remaining > 0 && next <= end) events.push({ date: next, amount: -proj.remaining, label: `${c.displayName} – צפי המשך לפי הקצב`, source: 'card_estimate', confidence: 0.6, ref: c.id });
          // Later bills inside the horizon: the purchases average (installments come separately below).
          if (day && proj.average > 0) {
            const ny = ym(next);
            for (let i = 1; i <= Math.ceil(horizon / 28) + 1; i++) {
              const p2 = addMonths(ny.y, ny.m, i);
              const d = dateInMonth(p2.y, p2.m, day);
              if (d > end) break;
              // A later bill may already list instalments. They are not the month's purchases, which are still to come:
              // add what is missing up to the average, beyond the purchases already listed around that date.
              const listed = [...byDate].filter(([k]) => Math.abs(diffDays(k, d)) <= 3).flatMap(([, v]) => v).filter((x) => !x.installment).reduce((a, x) => a + x.amount, 0);
              const missing = proj.average - Math.max(0, listed);
              if (missing > 0) events.push({ date: d, amount: -missing, label: `${c.displayName} – הערכה לפי ממוצע`, source: 'card_estimate', confidence: 0.5, ref: c.id });
            }
          }
        }
        // installments beyond what the card already shows
        const plans = (await q.query<{ id: string; installments_total: number; installment_amount: string; last_n: number; last_posted: string | null }>(
          `SELECT p.id, p.installments_total, p.installment_amount, max(t.installment_number) AS last_n, max(t.posted_date)::text AS last_posted
           FROM installment_plans p JOIN transactions t ON t.installment_plan_id = p.id WHERE p.account_id=$1 AND p.status='open' GROUP BY p.id`, [c.id])).rows;
        for (const p of plans) {
          if (!p.last_posted || !p.last_n) continue;
          for (const r of remainingInstallments({ postedDate: p.last_posted, number: p.last_n }, { total: p.installments_total, amount: -toAgorot(p.installment_amount) })) {
            events.push({ date: r.date, amount: r.amount, label: `${c.displayName} – תשלום ${r.number}/${p.installments_total}`, source: 'installment', confidence: 1, ref: p.id });
          }
        }
      }
      const activeRec = items.filter((i) => i.status === 'active' && i.direction === 'debit' && i.accountId === acc.id && !i.viaCardAccountId && i.dayOfMonth);
      events.push(...recurringEvents(activeRec.map((i) => ({ id: i.id, name: i.name, dayOfMonth: i.dayOfMonth!, amountTypical: i.amountTypical, amountMax: i.amountMax, lastSeenDate: i.lastSeenDate })), today, horizon));

      // Income + the account's own variable spending, from the last 3 full months (so mid-month the forecast does
      // not assume "no salary" or "no more spending").
      const hist = (await q.query<{ txn_date: string; amount: string; tx_kind: string; recurring_id: string | null }>(
        `SELECT txn_date::text, amount::text, tx_kind, recurring_id FROM transactions WHERE account_id=$1 AND txn_date >= $2 AND status <> 'voided'`, [acc.id, addDays(today, -125)])).rows;
      const monthKey = (d: string) => d.slice(0, 7);
      const curMonth = monthKey(today);
      const fullMonths = [1, 2, 3].map((i) => { const p2 = addMonths(ym(today).y, ym(today).m, -i); return `${p2.y}-${String(p2.m).padStart(2, '0')}`; });
      const incomeRows = hist.filter((r) => toAgorot(r.amount) > 0 && r.tx_kind === 'income');
      const salaryOf = (mk: string) => incomeRows.filter((r) => monthKey(r.txn_date) === mk).sort((a, b) => toAgorot(b.amount) - toAgorot(a.amount))[0];
      if (s.forecast.includeExpectedIncome) {
        const inc = (await q.query<Record<string, unknown>>(`SELECT * FROM expected_income WHERE account_id=$1 AND status IN ('active','pending')`, [acc.id])).rows;
        const mapped = inc.map((e) => ({ id: String(e.id), accountId: acc.id, name: (ctx.cipher.decrypt(e.display_name_enc as string | null) ?? 'הכנסה') + (e.status === 'pending' ? ' (מזוהה, לא אושרה)' : ''), dayFrom: Number(e.day_from), dayTo: Number(e.day_to), amountTypical: toAgorot(e.amount_typical as string), confidence: e.status === 'pending' ? Math.min(0.7, Number(e.confidence)) : Number(e.confidence), lastSeenDate: (e.last_seen_date as string) ?? null }));
        const ev = incomeEvents(mapped, today, horizon, 0.5);
        for (const e of ev) if (mapped.find((x) => x.id === e.ref)?.name.includes('לא אושרה')) e.source = 'income_estimate';
        events.push(...ev);
        if (!mapped.length) {
          // No detected salary yet: the biggest income of each of the last months, at its usual (latest) day.
          const sal = fullMonths.map(salaryOf).filter((x): x is NonNullable<typeof x> => !!x);
          if (sal.length >= 2) {
            const amounts = sal.map((x) => toAgorot(x.amount)).sort((a, b) => a - b);
            const amount = amounts[Math.floor(amounts.length / 2)]!;
            const dayTo = Math.max(...sal.map((x) => Number(x.txn_date.slice(8, 10))));
            for (let i = 0; i <= Math.ceil(horizon / 28); i++) {
              const p2 = addMonths(ym(today).y, ym(today).m, i);
              const mk = `${p2.y}-${String(p2.m).padStart(2, '0')}`;
              const got = salaryOf(mk);
              if (got && toAgorot(got.amount) >= amount * 0.7) continue;
              const d = dateInMonth(p2.y, p2.m, dayTo);
              if (d >= today && d <= end) events.push({ date: d, amount, label: 'הכנסה עיקרית (לפי החודשים האחרונים)', source: 'income_estimate', confidence: 0.6 });
            }
          }
        }
        // Other incomes (not the main one): their monthly average, as weekly estimates.
        const others = fullMonths.map((mk) => { const main = salaryOf(mk); return incomeRows.filter((r) => monthKey(r.txn_date) === mk && r !== main).reduce((a, r) => a + toAgorot(r.amount), 0); });
        const avgOther = Math.round(others.reduce((a, b) => a + b, 0) / 3);
        if (avgOther > 0) {
          const curMain = salaryOf(curMonth);
          const gotOther = incomeRows.filter((r) => monthKey(r.txn_date) === curMonth && r !== curMain).reduce((a, r) => a + toAgorot(r.amount), 0);
          const restThisMonth = Math.max(0, avgOther - gotOther);
          const monthEnd = dateInMonth(ym(today).y, ym(today).m, 31);
          events.push(...spreadEvents(restThisMonth, today, monthEnd, 'הכנסות נוספות (ממוצע)', 'avg_income'));
          events.push(...weeklyEvents(avgOther, monthEnd, end, 'הכנסות נוספות (ממוצע)', 'avg_income'));
        }
      }
      // Variable debits straight from the account (not card bills, transfers, recurring or savings): monthly average.
      const varKinds = ['purchase', 'cash_withdrawal', 'fee'];
      const varOf = (mk: string) => -hist.filter((r) => monthKey(r.txn_date) === mk && toAgorot(r.amount) < 0 && varKinds.includes(r.tx_kind) && !r.recurring_id).reduce((a, r) => a + toAgorot(r.amount), 0);
      const avgVar = Math.round(fullMonths.map(varOf).reduce((a, b) => a + b, 0) / 3);
      if (avgVar > 0) {
        const monthEnd = dateInMonth(ym(today).y, ym(today).m, 31);
        const rest = Math.max(0, avgVar - varOf(curMonth));
        events.push(...spreadEvents(-rest, today, monthEnd, 'הוצאות משתנות מהעו"ש (ממוצע)', 'avg_expense'));
        events.push(...weeklyEvents(avgVar, monthEnd, end, 'הוצאות משתנות מהעו"ש (ממוצע)', 'avg_expense').map((e) => ({ ...e, amount: -e.amount })));
      }
      const accIn = { id: acc.id, name: acc.displayName, realBalance: toAgorot(bal.balance_actual), balanceAsOf: bal.as_of.slice(0, 10), overdraftLimit: acc.overdraftLimit, lowThreshold: acc.lowThreshold };
      const f = simulate(accIn, events, today, horizon);
      f.cards = cardInfo;
      // Alerts never come from estimated spending: only known bills, instalments and recurring debits. All the income
      // the chart shows stays in, estimates too. Dropping an expected salary but keeping every debit invented huge
      // overdrafts. So a warning is never worse than the line on the chart.
      const ESTIMATED_SPENDING = new Set(['card_estimate', 'avg_expense']);
      const certain = simulate(accIn, events.filter((e) => !ESTIMATED_SPENDING.has(e.source)), today, horizon);
      f.alerts = certain.alerts;
      results.push(f);
      if (opts.alert) {
        for (const a of f.alerts) {
          if (a.type === 'card_over_balance' && a.daysUntil > s.forecast.alertDaysBeforeCharge) continue;
          const d = a.details as { cardId?: string | null; incomeAfterCharge?: { date: string; label: string }[]; causes?: { date: string; label: string }[]; threshold?: number };
          // The message says only how much is missing, never a balance. Names go in encrypted.
          const extra = {
            incomeAfter: (d.incomeAfterCharge ?? []).map((x) => ({ date: x.date, label: x.label })),
            causes: (d.causes ?? []).map((x) => ({ date: x.date, label: x.label })),
          };
          await enqueue(q, ctx.userId, s, {
            type: a.type, dedupeKey: a.dedupeKey, title: a.type === 'card_over_balance' ? 'חיוב אשראי גדול מהיתרה' : a.type === 'forecast_over_limit' ? 'צפי לחריגה ממסגרת' : 'צפי למינוס',
            body: a.message, magnitude: a.magnitude, critical: a.daysUntil <= 1, ref: { accountId: acc.id, ...(d.cardId ? { cardAccountId: d.cardId } : {}) },
            facts: { date: a.date, shortfall: a.magnitude, kind: a.type === 'forecast_over_limit' ? 'limit' : (d.threshold ?? 0) > 0 ? 'threshold' : 'zero', stale: f.stale, enc: ctx.cipher.encryptJson(extra) },
          }, ctx.now());
        }
      }
    }
    return results;
  });
}
