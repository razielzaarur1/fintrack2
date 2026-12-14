/** Forecast, recurring items, expected income, installments, budgets (+ suggestions/plan check/coach), goals, trips. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { aiCoach, aiSuggestEssentiality, audit, COACH_CACHE, computeForecast, loadSettings, monthlyTotals, rebuildLedger, setTripTransactions, tripCandidates, UserError } from '@fintrack/app';
import { buildBudgetPlan, checkBudgetPlan, financialMonthKey, median, shiftMonthKey, todayIn, toAgorot } from '@fintrack/core';
import type { ApiDeps } from '../deps.ts';
import { h, parse } from '../http.ts';

const Id = z.object({ id: z.string().uuid() });
const Date_ = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export async function planningRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  app.get('/api/forecast', h(async (req) => {
    const { days } = parse(z.object({ days: z.coerce.number().int().min(7).max(180).optional() }), req.query);
    return computeForecast(ctx, { alert: false, horizonDays: days });
  }));

  // ── recurring ───────────────────────────────────────────────────────────
  app.get('/api/recurring', h(async () => {
    const rows = (await ctx.db.query<Record<string, unknown>>(
      `SELECT r.*, a.display_name AS account_name,
              (SELECT json_agg(json_build_object('date', t.txn_date, 'amount', t.amount) ORDER BY t.txn_date) FROM (SELECT txn_date, amount FROM transactions WHERE recurring_id = r.id ORDER BY txn_date DESC LIMIT 6) t) AS history
       FROM recurring_items r LEFT JOIN accounts a ON a.id = r.account_id WHERE r.user_id=$1 ORDER BY r.status, r.amount_typical DESC`, [ctx.userId])).rows;
    const s = await loadSettings(ctx.db, ctx.userId);
    const month = todayIn(s.general.timezone, ctx.now()).slice(0, 7);
    return rows.map((r) => ({
      ...r, display_name_enc: undefined, name: ctx.cipher.decrypt(r.display_name_enc as string | null),
      paidThisMonth: ((r.history as { date: string; amount: string }[] | null) ?? []).find((h) => h.date.slice(0, 7) === month) ?? null,
      includedInCard: !!r.via_card_account_id,
    }));
  }));

  /** Every alert ever raised for one recurring item (price up, missing, unusual amount, maybe ended). */
  app.get('/api/recurring/:id/alerts', h(async (req) => {
    const { id } = parse(Id, req.params);
    const own = (await ctx.db.query('SELECT 1 FROM recurring_items WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rowCount;
    if (!own) throw new UserError('not_found', 'לא נמצא');
    return (await ctx.db.query<{ type: string; title: string; body: string; created_at: string; sent_at: string | null }>(
      `SELECT DISTINCT ON (payload->>'dedupeKey') type, payload->>'title' AS title, payload->>'body' AS body, created_at, sent_at
       FROM notifications_outbox WHERE user_id=$1 AND payload->>'dedupeKey' LIKE $2 ORDER BY payload->>'dedupeKey', created_at DESC`,
      [ctx.userId, `%:${id}%`])).rows.sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)));
  }));

  app.patch('/api/recurring/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ status: z.enum(['active', 'ignored', 'muted', 'ended']).optional(), name: z.string().max(80).optional(), alertDaysBefore: z.number().int().min(0).max(30).nullable().optional(), dayOfMonth: z.number().int().min(1).max(31).optional(), amountTypical: z.number().positive().optional(), endDate: Date_.nullable().optional(), kind: z.string().max(30).optional() }), req.body);
    const before = (await ctx.db.query('SELECT * FROM recurring_items WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
    if (!before) throw new UserError('not_found', 'לא נמצא');
    await ctx.db.query(`UPDATE recurring_items SET status=COALESCE($2,status), display_name_enc=COALESCE($3,display_name_enc), alert_days_before=CASE WHEN $4::boolean THEN $5 ELSE alert_days_before END,
       day_of_month=COALESCE($6,day_of_month), amount_typical=COALESCE($7,amount_typical), end_date=CASE WHEN $8::boolean THEN $9::date ELSE end_date END, kind=COALESCE($10,kind) WHERE id=$1`,
      [id, b.status ?? null, b.name ? ctx.cipher.encrypt(b.name) : null, b.alertDaysBefore !== undefined, b.alertDaysBefore ?? null, b.dayOfMonth ?? null, b.amountTypical ?? null, b.endDate !== undefined, b.endDate ?? null, b.kind ?? null]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'update', entity: 'recurring', entityId: id, before, after: b });
    if (b.status) await rebuildLedger(ctx);
    return { ok: true };
  }));

  /** Manual recurring items: post-dated checks, standing orders, loans (with end date / count). */
  app.post('/api/recurring', h(async (req) => {
    const b = parse(z.object({ accountId: z.string().uuid(), name: z.string().min(1).max(80), kind: z.enum(['standing_order', 'check', 'loan', 'subscription', 'insurance', 'other']), direction: z.enum(['debit', 'credit']).default('debit'), dayOfMonth: z.number().int().min(1).max(31), amount: z.number().positive(), endDate: Date_.nullable().optional(), remainingCount: z.number().int().min(1).nullable().optional() }), req.body);
    const id = (await ctx.db.query<{ id: string }>(`INSERT INTO recurring_items(user_id, account_id, display_name_enc, kind, direction, day_of_month, amount_typical, amount_min, amount_max, end_date, remaining_count, source, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$7,$8,$9,'manual','active') RETURNING id`,
      [ctx.userId, b.accountId, ctx.cipher.encrypt(b.name), b.kind, b.direction, b.dayOfMonth, b.amount, b.endDate ?? null, b.remainingCount ?? null])).rows[0]!.id;
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'create', entity: 'recurring', entityId: id, after: b });
    return { id };
  }));

  app.get('/api/expected-income', h(async () => (await ctx.db.query<Record<string, unknown>>('SELECT * FROM expected_income WHERE user_id=$1 ORDER BY amount_typical DESC', [ctx.userId])).rows
    .map((r) => ({ ...r, display_name_enc: undefined, name: ctx.cipher.decrypt(r.display_name_enc as string | null) }))));

  app.patch('/api/expected-income/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ status: z.enum(['active', 'ignored', 'pending']).optional(), dayFrom: z.number().int().min(1).max(31).optional(), dayTo: z.number().int().min(1).max(31).optional(), amountTypical: z.number().positive().optional() }), req.body);
    await ctx.db.query('UPDATE expected_income SET status=COALESCE($2,status), day_from=COALESCE($3,day_from), day_to=COALESCE($4,day_to), amount_typical=COALESCE($5,amount_typical) WHERE id=$1 AND user_id=$6',
      [id, b.status ?? null, b.dayFrom ?? null, b.dayTo ?? null, b.amountTypical ?? null, ctx.userId]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'update', entity: 'expected_income', entityId: id, after: b });
    return { ok: true };
  }));

  // ── installments / liabilities ──────────────────────────────────────────
  app.get('/api/installments', h(async () => {
    const rows = (await ctx.db.query<Record<string, unknown>>(
      `SELECT p.*, a.display_name AS account_name, i.remaining,
              (SELECT max(installment_number) FROM transactions t WHERE t.installment_plan_id=p.id) AS paid_count,
              (SELECT t.merchant_enc FROM transactions t WHERE t.installment_plan_id=p.id LIMIT 1) AS merchant_enc
       FROM installment_plans p JOIN accounts a ON a.id=p.account_id JOIN fq_installments i ON i.id=p.id WHERE a.user_id=$1 ORDER BY p.status, p.deal_date DESC`, [ctx.userId])).rows;
    return rows.map((r) => ({ ...r, merchant_enc: undefined, merchant: ctx.cipher.decrypt(r.merchant_enc as string | null), remaining: Number(r.remaining) }));
  }));

  // ── budgets ─────────────────────────────────────────────────────────────
  const monthsBack = async () => {
    const s = await loadSettings(ctx.db, ctx.userId);
    const cur = financialMonthKey(todayIn(s.general.timezone, ctx.now()), s.general.monthStartDay);
    return { cur, months: Array.from({ length: 6 }, (_, i) => shiftMonthKey(cur, i - 6)) };
  };

  app.get('/api/budgets', h(async () => {
    const { cur } = await monthsBack();
    const budgets = (await ctx.db.query<Record<string, unknown>>('SELECT * FROM budgets WHERE user_id=$1 ORDER BY name', [ctx.userId])).rows;
    const out = [];
    for (const b of budgets) {
      const spent = (await ctx.db.query<{ s: string | null }>(`SELECT (-sum(amount_ils))::text AS s FROM ledger_entries WHERE user_id=$1 AND bucket='expense' AND month_key=$2 AND category_id = ANY($3::uuid[])`, [ctx.userId, cur, b.category_ids])).rows[0]!.s;
      out.push({ ...b, spent: Number(spent ?? 0), pct: Number(b.amount) ? Math.round((Number(spent ?? 0) / Number(b.amount)) * 100) : null });
    }
    return out;
  }));

  const BudgetBody = z.object({ name: z.string().min(1).max(80), categoryIds: z.array(z.string().uuid()).min(1), period: z.enum(['month', 'year', 'trip']).default('month'), amount: z.number().positive(), rollover: z.boolean().default(false), tripId: z.string().uuid().nullable().optional() });
  app.post('/api/budgets', h(async (req) => {
    const b = parse(BudgetBody, req.body);
    const id = (await ctx.db.query<{ id: string }>('INSERT INTO budgets(user_id, name, category_ids, period, amount, rollover, trip_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [ctx.userId, b.name, b.categoryIds, b.period, b.amount, b.rollover, b.tripId ?? null])).rows[0]!.id;
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'create', entity: 'budget', entityId: id, after: b });
    return { id };
  }));
  app.put('/api/budgets/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(BudgetBody, req.body);
    await ctx.db.query('UPDATE budgets SET name=$2, category_ids=$3, period=$4, amount=$5, rollover=$6, trip_id=$7 WHERE id=$1 AND user_id=$8', [id, b.name, b.categoryIds, b.period, b.amount, b.rollover, b.tripId ?? null, ctx.userId]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'update', entity: 'budget', entityId: id, after: b });
    return { ok: true };
  }));
  app.delete('/api/budgets/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    await ctx.db.query('DELETE FROM budgets WHERE id=$1 AND user_id=$2', [id, ctx.userId]);
    return { ok: true };
  }));

  /** The last six complete months that have data, their spending per category, and a normal month's income. */
  const history = async () => {
    const { months: lastSix } = await monthsBack();
    const { rows, income } = await monthlyTotals(ctx, lastSix);
    const months = lastSix.filter((m) => income[m] || rows.some((r) => r.months[m]));
    const stored = (await ctx.db.query<{ category_id: string; amount: string; name: string; essentiality: 'essential' | 'important' | 'flexible' | null; default_fixed: boolean; is_savings: boolean }>(
      `SELECT p.category_id, p.amount::text, c.name, c.essentiality, c.default_fixed, c.is_savings FROM budget_pins p JOIN categories c ON c.id=p.category_id
       WHERE p.user_id=$1 AND c.archived_at IS NULL`, [ctx.userId])).rows;
    // A pinned category without any spending yet (something new) still gets its line in the plan.
    for (const p of stored) {
      if (!rows.some((r) => r.categoryId === p.category_id)) rows.push({ categoryId: p.category_id, name: p.name, essentiality: p.essentiality ?? 'flexible', isFixed: p.default_fixed, isSavings: p.is_savings, months: {} });
    }
    const pins = Object.fromEntries(stored.map((p) => [p.category_id, toAgorot(p.amount)]));
    return { months, rows, pins, income: median(months.map((m) => income[m] ?? 0).filter((v) => v > 0)) };
  };

  app.get('/api/budgets/suggestions', h(async (req) => {
    const q = parse(z.object({ savings: z.coerce.number().min(0).max(80).default(10), income: z.coerce.number().min(0).max(10_000_000).optional() }), req.query);
    const past = await history();
    const plan = buildBudgetPlan(past.rows, past.months, q.income === undefined ? past.income : toAgorot(q.income), q.savings, past.pins);
    const sh = (v: number) => v / 100;
    return {
      ...plan, income: sh(plan.income), detectedIncome: sh(past.income), typicalTotal: sh(plan.typicalTotal), total: sh(plan.total), left: sh(plan.left),
      items: plan.items.map((x) => ({
        ...x, suggested: sh(x.suggested), typical: sh(x.typical), median: sh(x.median), min: sh(x.min), max: sh(x.max),
        monthly: past.months.map((m) => ({ month: m, amount: sh(past.rows.find((r) => r.categoryId === x.categoryId)?.months[m] ?? 0) })),
      })),
    };
  }));

  /** Plan checker: warns when a budget is unrealistic, far above a normal month, or when the total exceeds the income. */
  app.post('/api/budgets/check', h(async (req) => {
    const b = parse(z.object({ plan: z.array(z.object({ categoryId: z.string().uuid(), amount: z.number().min(0) })), income: z.number().min(0).optional() }), req.body);
    const past = await history();
    return checkBudgetPlan(b.plan.map((p) => ({ categoryId: p.categoryId, amount: toAgorot(p.amount) })), past.rows, past.months, b.income === undefined ? past.income : toAgorot(b.income), new Set(Object.keys(past.pins)));
  }));

  const PinId = z.object({ categoryId: z.string().uuid() });
  app.put('/api/budgets/pins/:categoryId', h(async (req) => {
    const { categoryId } = parse(PinId, req.params);
    const { amount } = parse(z.object({ amount: z.number().min(0).max(10_000_000) }), req.body);
    const c = (await ctx.db.query<{ stats_behavior: string }>('SELECT stats_behavior FROM categories WHERE id=$1 AND user_id=$2 AND archived_at IS NULL', [categoryId, ctx.userId])).rows[0];
    if (!c) throw new UserError('bad_category', 'קטגוריה לא קיימת');
    if (c.stats_behavior !== 'expense') throw new UserError('not_expense', 'אפשר לקבע רק קטגוריית הוצאה');
    await ctx.db.query(`INSERT INTO budget_pins(category_id, user_id, amount) VALUES ($1,$2,$3) ON CONFLICT (category_id) DO UPDATE SET amount=EXCLUDED.amount, updated_at=now()`, [categoryId, ctx.userId, amount]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'budget_pin', entity: 'category', entityId: categoryId, after: { amount } });
    return { ok: true };
  }));
  app.delete('/api/budgets/pins/:categoryId', h(async (req) => {
    const { categoryId } = parse(PinId, req.params);
    await ctx.db.query('DELETE FROM budget_pins WHERE category_id=$1 AND user_id=$2', [categoryId, ctx.userId]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'budget_unpin', entity: 'category', entityId: categoryId });
    return { ok: true };
  }));

  app.get('/api/coach', h(async () => {
    const { cur } = await monthsBack();
    const r = (await ctx.db.query<{ value: unknown; created_at: string }>(`SELECT value, created_at FROM ai_cache WHERE key=$1`, [`${COACH_CACHE}${cur}`])).rows[0];
    return r ?? null;
  }));
  app.post('/api/coach/run', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, h(async () => aiCoach(ctx)));
  app.post('/api/essentiality/suggest', h(async () => aiSuggestEssentiality(ctx)));

  // ── goals ───────────────────────────────────────────────────────────────
  app.get('/api/goals', h(async () => {
    const goals = (await ctx.db.query<Record<string, unknown>>('SELECT * FROM goals WHERE user_id=$1 ORDER BY created_at', [ctx.userId])).rows;
    const out = [];
    for (const g of goals) {
      let saved = Number(g.manual_saved);
      if (g.linked_account_id) {
        const bal = (await ctx.db.query<{ balance_actual: string }>('SELECT balance_actual FROM balances WHERE account_id=$1 ORDER BY as_of DESC LIMIT 1', [g.linked_account_id])).rows[0];
        if (bal) saved = Number(bal.balance_actual);
      }
      out.push({ ...g, saved, pct: Number(g.target_amount) ? Math.round((saved / Number(g.target_amount)) * 100) : 0 });
    }
    return out;
  }));
  const GoalBody = z.object({ title: z.string().min(1).max(80), targetAmount: z.number().positive(), targetDate: Date_.nullable().optional(), linkedAccountId: z.string().uuid().nullable().optional(), manualSaved: z.number().min(0).default(0), icon: z.string().max(40).optional() });
  app.post('/api/goals', h(async (req) => {
    const b = parse(GoalBody, req.body);
    const id = (await ctx.db.query<{ id: string }>('INSERT INTO goals(user_id, title, target_amount, target_date, linked_account_id, manual_saved, icon) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [ctx.userId, b.title, b.targetAmount, b.targetDate ?? null, b.linkedAccountId ?? null, b.manualSaved, b.icon ?? null])).rows[0]!.id;
    return { id };
  }));
  app.put('/api/goals/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(GoalBody, req.body);
    await ctx.db.query('UPDATE goals SET title=$2, target_amount=$3, target_date=$4, linked_account_id=$5, manual_saved=$6, icon=$7 WHERE id=$1 AND user_id=$8', [id, b.title, b.targetAmount, b.targetDate ?? null, b.linkedAccountId ?? null, b.manualSaved, b.icon ?? null, ctx.userId]);
    return { ok: true };
  }));
  app.delete('/api/goals/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    await ctx.db.query('DELETE FROM goals WHERE id=$1 AND user_id=$2', [id, ctx.userId]);
    return { ok: true };
  }));

  // ── trips ───────────────────────────────────────────────────────────────
  app.get('/api/trips', h(async () => (await ctx.db.query(
    `SELECT tr.id, tr.name, tr.destination, tr.start_date::text, tr.end_date::text, tr.auto_tag_foreign,
            (SELECT count(*) FROM transactions t WHERE t.trip_id=tr.id AND t.status <> 'voided')::int AS count, (SELECT -sum(amount_ils) FROM ledger_entries l WHERE l.trip_id=tr.id AND l.bucket='expense')::float8 AS spent,
            (SELECT sum(fx_cost) FROM fq_transactions f WHERE f.trip_id=tr.id AND f.status <> 'voided')::float8 AS fx_cost,
            (SELECT count(*) FROM transactions t WHERE t.trip_id=tr.id AND t.status <> 'voided' AND t.original_currency IS NOT NULL AND t.original_currency <> 'ILS')::int AS fx_foreign,
            (SELECT count(*) FROM fq_transactions f WHERE f.trip_id=tr.id AND f.status <> 'voided' AND f.fx_cost IS NOT NULL)::int AS fx_rated,
            (SELECT array_agg(DISTINCT trim(t.original_currency)) FROM transactions t WHERE t.trip_id=tr.id AND t.status <> 'voided' AND t.original_currency <> 'ILS' AND t.fx_reference_rate IS NULL) AS fx_missing
     FROM trips tr WHERE tr.user_id=$1 ORDER BY tr.start_date DESC`, [ctx.userId])).rows));
  const TripBody = z.object({ name: z.string().min(1).max(80), destination: z.string().max(80).nullable().optional(), startDate: Date_, endDate: Date_, autoTagForeign: z.boolean().default(true) });
  app.post('/api/trips', h(async (req) => {
    const b = parse(TripBody, req.body);
    if (b.endDate < b.startDate) throw new UserError('bad_dates', 'תאריך סיום לפני התחלה');
    const id = (await ctx.db.query<{ id: string }>('INSERT INTO trips(user_id, name, destination, start_date, end_date, auto_tag_foreign) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [ctx.userId, b.name, b.destination ?? null, b.startDate, b.endDate, b.autoTagForeign])).rows[0]!.id;
    if (b.autoTagForeign) {
      await ctx.db.query(`UPDATE transactions t SET trip_id=$1 FROM accounts a WHERE a.id=t.account_id AND a.user_id=$2 AND t.trip_id IS NULL AND t.original_currency IS NOT NULL AND t.original_currency <> 'ILS' AND t.txn_date BETWEEN $3 AND $4`, [id, ctx.userId, b.startDate, b.endDate]);
      await rebuildLedger(ctx);
    }
    return { id };
  }));
  app.put('/api/trips/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(TripBody, req.body);
    if (b.endDate < b.startDate) throw new UserError('bad_dates', 'תאריך סיום לפני התחלה');
    const done = await ctx.db.query('UPDATE trips SET name=$2, destination=$3, start_date=$4, end_date=$5, auto_tag_foreign=$6 WHERE id=$1 AND user_id=$7', [id, b.name, b.destination ?? null, b.startDate, b.endDate, b.autoTagForeign, ctx.userId]);
    if (!done.rowCount) throw new UserError('not_found', 'הטיול לא נמצא');
    await rebuildLedger(ctx);
    return { ok: true };
  }));
  app.get('/api/trips/:id/transactions', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { lookback } = parse(z.object({ lookback: z.coerce.number().int().min(0).max(730).default(90) }), req.query);
    return tripCandidates(ctx, id, lookback);
  }));
  app.put('/api/trips/:id/transactions', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ add: z.array(z.string().uuid()).max(2000).default([]), remove: z.array(z.string().uuid()).max(2000).default([]) }), req.body);
    const done = await setTripTransactions(ctx, id, b.add, b.remove, 'web');
    await rebuildLedger(ctx);
    return done;
  }));
  app.delete('/api/trips/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    await ctx.db.query('DELETE FROM trips WHERE id=$1 AND user_id=$2', [id, ctx.userId]);
    await rebuildLedger(ctx);
    return { ok: true };
  }));
}
