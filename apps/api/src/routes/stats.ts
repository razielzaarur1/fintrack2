/**
 * Statistics: month overview (from the ledger), FinQL run/verify/explain, AI authoring, and
 * the dashboard widget definitions. Every number can be traced to ledger rows.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { aiWriteFinql, audit, averageOf, ensureSystemWidgets, finqlCatalog, finqlLabels, historyMonths, loadSettings, paceOf, runFinql, UserError, yearStats } from '@fintrack/app';
import { financialMonthKey, financialMonthRange, shiftMonthKey, todayIn, diffDays, toAgorot } from '@fintrack/core';
import { breakdown, checkMetric, compileRowsQuery, evalCond, parse as parseFinql, FinqlError } from '@fintrack/finql';
import type { ApiDeps } from '../deps.ts';
import { h, parse } from '../http.ts';

export async function statsRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  const overview = async (query: unknown) => {
    const s = await loadSettings(ctx.db, ctx.userId);
    const today = todayIn(s.general.timezone, ctx.now());
    const cur = financialMonthKey(today, s.general.monthStartDay);
    const { month } = parse(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).default(cur) }), query);
    const months = Array.from({ length: s.stats.averageMonths + 1 }, (_, i) => shiftMonthKey(month, -i));
    const rows = (await ctx.db.query<{ month_key: string; bucket: string; is_fixed: boolean; is_savings: boolean; is_pending: boolean; essentiality: string | null; s: string }>(
      `SELECT month_key, bucket, is_fixed, is_savings, is_pending, essentiality, sum(amount_ils)::text AS s FROM ledger_entries WHERE user_id=$1 AND month_key = ANY($2::text[]) GROUP BY 1,2,3,4,5,6`,
      [ctx.userId, months])).rows;
    const agg = (m: string) => {
      const r = rows.filter((x) => x.month_key === m);
      const sum = (f: (x: typeof r[number]) => boolean) => r.filter(f).reduce((a, x) => a + toAgorot(x.s), 0);
      const income = sum((x) => x.bucket === 'income');
      const expense = -sum((x) => x.bucket === 'expense');
      const savings = -sum((x) => x.bucket === 'expense' && x.is_savings);
      return {
        income: income / 100, expense: expense / 100, net: (income - expense) / 100, savings: savings / 100,
        savingsRate: income ? Math.round(((income - expense + savings) / income) * 1000) / 10 : null,
        fixed: -sum((x) => x.bucket === 'expense' && x.is_fixed) / 100, variable: -sum((x) => x.bucket === 'expense' && !x.is_fixed) / 100,
        pending: -sum((x) => x.bucket === 'expense' && x.is_pending) / 100,
        byEssentiality: { essential: -sum((x) => x.bucket === 'expense' && x.essentiality === 'essential') / 100, important: -sum((x) => x.bucket === 'expense' && x.essentiality === 'important') / 100, flexible: -sum((x) => x.bucket === 'expense' && x.essentiality === 'flexible') / 100 },
      };
    };
    const now = agg(month);
    const prev = agg(shiftMonthKey(month, -1));
    const histMonths = await historyMonths(ctx, s, month);
    const hist = histMonths.map(agg);
    const average = (values: number[]) => averageOf(s, values);
    const avg = (k: 'income' | 'expense') => average(hist.map((x) => x[k]));
    const range = financialMonthRange(month, s.general.monthStartDay);
    const total = diffDays(range.end, range.start) + 1;
    const elapsed = month === cur ? Math.max(1, diffDays(today, range.start) + 1) : total;
    // Income still expected this month (the salary usually lands at the end): shown apart from what actually came in.
    const expected: { label: string; amount: number; date: string | null; basis: string }[] = [];
    if (month === cur) {
      const inc = (await ctx.db.query<{ display_name_enc: string | null; day_to: number; amount_typical: string; last_seen_date: string | null; status: string }>(
        `SELECT e.display_name_enc, e.day_to, e.amount_typical::text, e.last_seen_date::text, e.status FROM expected_income e JOIN accounts a ON a.id=e.account_id WHERE a.user_id=$1 AND e.status IN ('active','pending') AND e.confidence >= 0.5`, [ctx.userId])).rows;
      for (const e of inc) {
        if (e.last_seen_date && e.last_seen_date >= range.start) continue; // already arrived this month
        const day = Math.min(e.day_to, Number(range.end.slice(8, 10)));
        const d = `${range.end.slice(0, 8)}${String(day).padStart(2, '0')}`;
        expected.push({ label: ctx.cipher.decrypt(e.display_name_enc) ?? 'הכנסה צפויה', amount: Number(e.amount_typical), date: d >= today ? d : null, basis: e.status === 'active' ? 'הכנסה קבועה מאושרת' : 'זוהתה מהחודשים הקודמים' });
      }
      const avgInc = avg('income');
      const gap = avgInc - now.income - expected.reduce((a2, x) => a2 + x.amount, 0);
      if (gap > Math.max(50, avgInc * 0.05)) expected.push({ label: expected.length ? 'השלמה לפי החודשים הקודמים' : 'הכנסה צפויה (לפי ממוצע החודשים הקודמים)', amount: Math.round(gap * 100) / 100, date: null, basis: `משלים לסך הרגיל בחודש, ${Math.round(avgInc).toLocaleString('en-US')} ₪ (לפי ${histMonths.length} חודשים)` });
    }
    const projectedIncome = Math.round((now.income + expected.reduce((a2, x) => a2 + x.amount, 0)) * 100) / 100;
    const pace = await paceOf(ctx, s, month);
    // Without earlier months to learn from, only the daily pace is left.
    const projectedExpense = month !== cur ? now.expense : pace.end !== null ? pace.end / 100 : Math.round((now.fixed + (now.variable / elapsed) * total) * 100) / 100;
    const body = {
      incomeProjection: { actual: now.income, expected, projected: projectedIncome, projectedSavingsRate: projectedIncome ? Math.round(((projectedIncome - projectedExpense + now.savings) / projectedIncome) * 1000) / 10 : null },
      month, range, current: now, previous: prev, average: { income: avg('income'), expense: avg('expense'), type: s.stats.averageType, months: histMonths.length },
      burn: { daysElapsed: elapsed, daysTotal: total, perDay: Math.round((now.variable / elapsed) * 100) / 100, projectedExpense, spentByNow: pace.spent / 100, usualByNow: pace.usualByNow === null ? null : pace.usualByNow / 100, paceMonths: pace.months },
      howCalculated: 'מתוך ספר החשבונות: כל השפעה כלכלית פעם אחת – חיובי כרטיס בבנק, העברות בין חשבונות וטעינות נטען לא נספרים; זיכויים מקטינים את הקטגוריה; חיסכון/פנסיה נספרים כהוצאה קבועה.',
    };
    return { body, cur, histMonths, average };
  };

  app.get('/api/stats/overview', h(async (req) => (await overview(req.query)).body));

  /** One month in full: the overview's totals, every ledger row behind them, and what each main category usually comes to. */
  app.get('/api/stats/month', h(async (req) => {
    const { body, cur, histMonths, average } = await overview(req.query);
    const prevMonth = shiftMonthKey(body.month, -1);
    const rows = (await ctx.db.query<{ txn_id: string; entry_date: string; amount: string; bucket: 'income' | 'expense'; category_id: string | null; is_fixed: boolean; is_pending: boolean; merchant_signature: string | null; merchant_enc: string | null; description_enc: string | null; user_description_enc: string | null; installment_number: number | null; installment_total: number | null; account_name: string }>(
      `SELECT l.txn_id, l.entry_date::text, l.amount_ils::text AS amount, l.bucket, l.category_id, l.is_fixed, l.is_pending, l.merchant_signature,
              t.merchant_enc, t.description_enc, t.user_description_enc, t.installment_number, t.installment_total, a.display_name AS account_name
       FROM ledger_entries l JOIN transactions t ON t.id=l.txn_id JOIN accounts a ON a.id=t.account_id
       WHERE l.user_id=$1 AND l.month_key=$2 AND l.bucket IN ('income','expense') ORDER BY l.entry_date DESC, l.txn_id`, [ctx.userId, body.month])).rows;
    const past = (await ctx.db.query<{ month_key: string; bucket: 'income' | 'expense'; root: string | null; s: string }>(
      `SELECT l.month_key, l.bucket, COALESCE(c.parent_id, c.id) AS root, sum(l.amount_ils)::text AS s FROM ledger_entries l LEFT JOIN categories c ON c.id=l.category_id
       WHERE l.user_id=$1 AND l.month_key = ANY($2::text[]) AND l.bucket IN ('income','expense') GROUP BY 1,2,3`, [ctx.userId, [...new Set([...histMonths, prevMonth])]])).rows;
    const groups = new Map<string, { bucket: 'income' | 'expense'; categoryId: string | null; byMonth: Map<string, number> }>();
    for (const r of past) {
      const k = `${r.bucket}|${r.root ?? ''}`;
      const g = groups.get(k) ?? { bucket: r.bucket, categoryId: r.root, byMonth: new Map<string, number>() };
      g.byMonth.set(r.month_key, (toAgorot(r.s) * (r.bucket === 'expense' ? -1 : 1)) / 100);
      groups.set(k, g);
    }
    return {
      ...body, currentMonth: cur,
      // Amounts are positive in their own direction: spending for expenses, money in for income; a refund is negative.
      entries: rows.map((r) => ({
        txnId: r.txn_id, date: r.entry_date, bucket: r.bucket, amount: (toAgorot(r.amount) * (r.bucket === 'expense' ? -1 : 1)) / 100, categoryId: r.category_id, isFixed: r.is_fixed, isPending: r.is_pending,
        merchantKey: r.merchant_signature, title: ctx.cipher.decrypt(r.user_description_enc) ?? ctx.cipher.decrypt(r.merchant_enc) ?? ctx.cipher.decrypt(r.description_enc) ?? 'תנועה',
        installment: r.installment_total && r.installment_total > 1 ? { number: r.installment_number ?? 1, total: r.installment_total } : null, accountName: r.account_name,
      })),
      usual: [...groups.values()].map((g) => ({ bucket: g.bucket, categoryId: g.categoryId, previous: g.byMonth.get(prevMonth) ?? 0, average: Math.round(average(histMonths.map((m) => g.byMonth.get(m) ?? 0)) * 100) / 100 })),
    };
  }));

  const MonthQuery = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() });

  /** Day by day: what was spent so far, what is usual, and where the month is heading. */
  app.get('/api/stats/pace', h(async (req) => {
    const { month } = parse(MonthQuery, req.query);
    const s = await loadSettings(ctx.db, ctx.userId);
    const p = await paceOf(ctx, s, month ?? financialMonthKey(todayIn(s.general.timezone, ctx.now()), s.general.monthStartDay));
    const shekels = (v: number | null) => (v === null ? null : v / 100);
    return { ...p, actual: p.actual.map(shekels), usual: p.usual.map(shekels), projected: p.projected.map(shekels), usualByNow: shekels(p.usualByNow), end: shekels(p.end), spent: p.spent / 100 };
  }));

  app.get('/api/stats/year', h(async (req) => yearStats(ctx, parse(MonthQuery, req.query).month ?? null)));

  app.get('/api/stats/top-expenses', h(async (req) => {
    const s = await loadSettings(ctx.db, ctx.userId);
    const { month, limit } = parse(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).default(financialMonthKey(todayIn(s.general.timezone, ctx.now()), s.general.monthStartDay)), limit: z.coerce.number().int().min(1).max(100).default(15) }), req.query);
    const rows = (await ctx.db.query<{ txn_id: string; amount: string; category_id: string | null; entry_date: string; merchant_enc: string | null }>(
      `SELECT l.txn_id, sum(l.amount_ils)::text AS amount, max(l.category_id::text)::uuid AS category_id, min(l.entry_date)::text AS entry_date, max(t.merchant_enc) AS merchant_enc
       FROM ledger_entries l JOIN transactions t ON t.id=l.txn_id WHERE l.user_id=$1 AND l.month_key=$2 AND l.bucket='expense' GROUP BY l.txn_id ORDER BY sum(l.amount_ils) ASC LIMIT $3`,
      [ctx.userId, month, limit])).rows;
    return rows.map((r) => ({ txnId: r.txn_id, amount: -Number(r.amount), categoryId: r.category_id, date: r.entry_date, merchant: ctx.cipher.decrypt(r.merchant_enc) }));
  }));

  app.post('/api/finql/run', h(async (req) => {
    const b = parse(z.object({ source: z.string().min(1).max(20000), verify: z.boolean().default(false), asOf: z.string().regex(/^\d{4}-\d{2}$/).nullable().optional() }), req.body);
    return runFinql(ctx, deps.readonly, b.source, { verify: b.verify, asOfMonth: b.asOf ?? null });
  }));

  /** "איך חושב": the ledger rows behind one value (optionally one group key / month). */
  app.post('/api/finql/explain', h(async (req) => {
    const b = parse(z.object({ source: z.string().min(1).max(20000), metricIndex: z.number().int().min(0).default(0), key: z.string().nullable().optional(), keys: z.array(z.string().nullable()).max(2000).optional(), month: z.string().nullable().optional(), asOf: z.string().regex(/^\d{4}-\d{2}$/).nullable().optional() }), req.body);
    let program;
    try { program = parseFinql(b.source); } catch (e) { if (e instanceof FinqlError) throw new UserError('finql_parse', e.message); throw e; }
    const m = program.metrics[b.metricIndex];
    if (!m) throw new UserError('bad_metric', 'מטריקה לא קיימת');
    const catalog = { ...(await finqlCatalog(ctx)), asOfMonth: b.asOf ?? null };
    const c = checkMetric(m, catalog);
    if (!c.ok) return { ok: false, issues: c.issues };
    const rq = compileRowsQuery(c.checked, { userId: ctx.userId });
    let rows = (await deps.readonly.query<Record<string, unknown>>(rq.sql, rq.params)).rows;
    const rowsInPeriod = rows.length;
    if (c.checked.where) rows = rows.filter((r) => evalCond(c.checked.where!, r));
    if (b.key !== undefined && b.key !== null && c.checked.groupCol) rows = rows.filter((r) => String(r[c.checked.groupCol!]) === b.key);
    // `keys` lists the groups exactly (a folded "other" slice has several, "no category" is null).
    if (b.keys && c.checked.groupCol) {
      const wanted = new Set(b.keys);
      rows = rows.filter((r) => wanted.has(r[c.checked.groupCol!] === null || r[c.checked.groupCol!] === undefined ? null : String(r[c.checked.groupCol!])));
    }
    const monthOf = (r: Record<string, unknown>) => (c.checked.monthCol ? (r[c.checked.monthCol] as string | null) : c.checked.dateCol && r[c.checked.dateCol] ? financialMonthKey(String(r[c.checked.dateCol]).slice(0, 10), catalog.monthStartDay) : null);
    if (b.month && c.checked.byMonth) rows = rows.filter((r) => monthOf(r) === b.month);
    rows.sort((x, y) => String(y.entry_date ?? y.txn_date ?? y.as_of_date ?? '').localeCompare(String(x.entry_date ?? x.txn_date ?? x.as_of_date ?? '')));
    // Totals over everything that matched – the returned list is capped.
    const money = (f: (r: Record<string, unknown>) => unknown) => Math.round(rows.reduce((a, r) => a + Number(f(r) ?? 0), 0) * 100) / 100;
    const totals = { count: rows.length, transactions: new Set(rows.map((r) => String(r.txn_id ?? r.id))).size, spend: money((r) => r.spend), earn: money((r) => r.earn), amount: money((r) => r.amount ?? r.balance_actual ?? r.remaining) };
    // Only the ledger and the transaction list have transactions behind them; balances, budgets etc. have none.
    const txnOf = (r: Record<string, unknown>): string | null => ((c.checked.view === 'fq_ledger' ? r.txn_id : c.checked.view === 'fq_transactions' ? r.id : null) as string | null) ?? null;
    const ids = [...new Set(rows.slice(0, 500).map(txnOf).filter((x): x is string => !!x))];
    const merch = new Map((await ctx.db.query<{ id: string; merchant_enc: string | null }>('SELECT id, merchant_enc FROM transactions WHERE id = ANY($1::uuid[])', [ids])).rows.map((x) => [x.id, ctx.cipher.decrypt(x.merchant_enc)]));
    // The calculation itself, over exactly the rows that are listed (a clicked group or month narrows both).
    const picked = !!b.keys || !!b.month || (b.key !== undefined && b.key !== null);
    const raw = breakdown(m, c.checked, rowsInPeriod, rows, monthOf, !picked);
    const name = finqlLabels(catalog);
    const calc = {
      ...raw,
      selected: picked,
      months: c.checked.period.months ?? null, from: c.checked.period.from ?? null, to: c.checked.period.to ?? null,
      steps: raw.steps.map((st) => ({ ...st, parts: st.parts.slice(0, 12).map((p) => ({ ...p, label: name(p.key, raw.partsBy) })), otherParts: st.parts.length > 12 ? { count: st.parts.length - 12, value: Math.round(st.parts.slice(12).reduce((a, p) => a + p.value, 0) * 100) / 100 } : null })),
      groups: raw.groups.slice(0, 200).map((g) => ({ label: name(g.g, c.checked.source.by), month: g.m ?? null, values: g.values, result: g.result })),
      groupBy: c.checked.source.by ?? null,
    };
    return {
      ok: true, calc, formula: m, view: c.checked.view, period: c.checked.period, count: rows.length, totals,
      rows: rows.slice(0, 500).map((r) => ({ txnId: txnOf(r), date: r.entry_date ?? r.txn_date ?? r.as_of_date, amount: Number(r.amount ?? r.balance_actual ?? r.remaining ?? 0), spend: r.spend === undefined ? undefined : Number(r.spend), earn: r.earn === undefined ? undefined : Number(r.earn), category: r.category_id, merchant: merch.get(txnOf(r) ?? '') ?? null, reason: r.reason })),
    };
  }));

  app.post('/api/finql/ai', { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, h(async (req) => {
    const { request } = parse(z.object({ request: z.string().min(3).max(1000) }), req.body);
    const r = await aiWriteFinql(ctx, request);
    if (!r.ok) return r;
    return { ...r, result: await runFinql(ctx, deps.readonly, r.program!, { verify: true }) };
  }));

  app.get('/api/finql/definitions', h(async () => {
    await ensureSystemWidgets(ctx);
    return (await ctx.db.query('SELECT id, name, source_text, version, author, placement, created_at FROM finql_definitions WHERE user_id=$1 AND archived_at IS NULL ORDER BY (placement->>\'order\')::int NULLS LAST, created_at', [ctx.userId])).rows;
  }));

  app.post('/api/finql/definitions', h(async (req) => {
    const b = parse(z.object({ name: z.string().min(1).max(80), source: z.string().min(1).max(20000), author: z.enum(['user', 'ai']).default('user'), placement: z.record(z.string(), z.unknown()).optional() }), req.body);
    const check = await runFinql(ctx, deps.readonly, b.source);
    if (!check.ok) throw new UserError('finql_invalid', 'ההגדרה לא עוברת בדיקה – תקן לפני שמירה');
    const id = (await ctx.db.query<{ id: string }>('INSERT INTO finql_definitions(user_id, name, source_text, author, placement) VALUES ($1,$2,$3,$4,$5) RETURNING id', [ctx.userId, b.name, b.source, b.author, JSON.stringify(b.placement ?? { visible: true, size: 'm' })])).rows[0]!.id;
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'create', entity: 'finql', entityId: id, after: { name: b.name } });
    return { id };
  }));

  app.put('/api/finql/definitions/:id', h(async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const b = parse(z.object({ name: z.string().min(1).max(80).optional(), source: z.string().min(1).max(20000).optional(), placement: z.record(z.string(), z.unknown()).optional() }), req.body);
    if (b.source) { const c = await runFinql(ctx, deps.readonly, b.source); if (!c.ok) throw new UserError('finql_invalid', 'ההגדרה לא עוברת בדיקה'); }
    await ctx.db.query(`UPDATE finql_definitions SET name=COALESCE($2,name), source_text=COALESCE($3,source_text), version = version + CASE WHEN $3 IS NULL THEN 0 ELSE 1 END, placement=COALESCE($4,placement) WHERE id=$1 AND user_id=$5`,
      [id, b.name ?? null, b.source ?? null, b.placement ? JSON.stringify(b.placement) : null, ctx.userId]);
    return { ok: true };
  }));

  app.delete('/api/finql/definitions/:id', h(async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    await ctx.db.query('UPDATE finql_definitions SET archived_at=now() WHERE id=$1 AND user_id=$2', [id, ctx.userId]);
    return { ok: true };
  }));

  app.get('/api/finql/catalog', h(async () => {
    const c = await finqlCatalog(ctx);
    const { SOURCES } = await import('@fintrack/finql');
    return {
      sources: Object.fromEntries(Object.entries(SOURCES).map(([k, v]) => [k, { he: v.he, fields: Object.fromEntries(Object.entries(v.fields).map(([f, d]) => [f, { type: d.type.t, he: d.he, values: 'values' in d.type ? d.type.values : undefined }])) }])),
      categories: c.categories.map((x) => x.name), accounts: c.accounts.map((x) => x.name), trips: c.trips.map((x) => x.name),
      functions: ['sum', 'avg', 'median', 'count', 'min', 'max', 'last'],
      groups: ['category', 'parent_category', 'merchant', 'account', 'month', 'weekday', 'date', 'trip', 'essentiality', 'bucket', 'is_fixed', 'is_savings'],
      shows: ['number', 'bar', 'line', 'pie', 'table', 'heatmap'],
    };
  }));
}
