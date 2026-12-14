/**
 * Bank logins (credentials sealed with the public key – the API can never read them back),
 * scraping health, OTP submission, and per-account settings (overdraft, funding, prepaid…).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { sealCredentials } from '@fintrack/crypto';
import { afterDataChange, audit, handoffClick, handoffFinish, handoffState, realBalanceForAccount, submitOtp, UserError, waitingHandoffs } from '@fintrack/app';
import { nextRegularBill, usualChargeDay } from '@fintrack/core';
import { ACCOUNT_KINDS } from '@fintrack/contracts';
import type { ApiDeps } from '../deps.ts';
import { ConfirmBody, h, parse, requireConfirm } from '../http.ts';

const Id = z.object({ id: z.string().uuid() });

/**
 * What a phone adds by itself and nobody sees: direction marks from copied text, and a space after a user name.
 * Spaces in a password are left alone, they may be part of it.
 */
export const cleanCredentials = (c: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(c).map(([k, v]) => {
  const plain = v.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
  return [k, k === 'password' ? plain : plain.trim()];
}));

export async function accountRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  app.get('/api/institutions', h(async () => (await ctx.db.query('SELECT code, name_he, kind, login_fields, notes_he FROM institutions ORDER BY kind, name_he')).rows));

  app.get('/api/logins', h(async () => {
    const rows = (await ctx.db.query<Record<string, unknown>>(
      `SELECT l.id, l.institution_code, l.display_name, l.is_active, l.interval_hours, l.otp_status, l.otp_requests, l.otp_pending_since, l.consecutive_failures,
              l.stopped_reason, l.last_attempt_at, l.last_success_at, l.last_error_class, l.next_run_at, l.created_at, i.name_he, i.kind AS institution_kind,
              (SELECT json_agg(json_build_object('started', r.started_at, 'finished', r.finished_at, 'result', r.result, 'new', r.new_count, 'updated', r.updated_count, 'error_enc', r.error_enc, 'steps', r.steps) ORDER BY r.started_at DESC)
                 FROM (SELECT * FROM scrape_runs WHERE login_id = l.id ORDER BY started_at DESC LIMIT 30) r) AS runs
       FROM account_logins l JOIN institutions i ON i.code = l.institution_code WHERE l.user_id=$1 AND l.credentials_enc <> 'removed' ORDER BY l.created_at`, [ctx.userId])).rows;
    // The failure reason is shown to the user (short, long digit runs masked – never account/card numbers).
    const reason = (enc: unknown) => {
      if (typeof enc !== 'string' || !enc) return null;
      try { return (ctx.cipher.decrypt(enc) ?? '').replace(/\d{4,}/g, '****').split('\n')[0]!.slice(0, 200) || null; } catch { return null; }
    };
    /** What the bank's page showed when it failed (already masked by the scraper; masked again here). */
    const screen = (enc: unknown) => {
      if (typeof enc !== 'string' || !enc) return null;
      try { return (ctx.cipher.decrypt(enc) ?? '').split('\n').slice(1).join('\n').replace(/\d{4,}/g, '****').slice(0, 3800) || null; } catch { return null; }
    };
    return rows.map((r) => ({ ...r, runs: (r.runs as Record<string, unknown>[] | null)?.map(({ error_enc, ...x }) => ({ ...x, error: reason(error_enc), screen: screen(error_enc) })) ?? null }));
  }));

  app.post('/api/logins', h(async (req) => {
    const b = parse(ConfirmBody.extend({ institution: z.string(), displayName: z.string().min(1).max(80), credentials: z.record(z.string(), z.string().min(1)) }), req.body);
    const inst = (await ctx.db.query<{ login_fields: string[] }>('SELECT login_fields FROM institutions WHERE code=$1', [b.institution])).rows[0];
    if (!inst) throw new UserError('bad_institution', 'מוסד לא מוכר');
    const credentials = cleanCredentials(b.credentials);
    const missing = inst.login_fields.filter((f) => !credentials[f]);
    if (missing.length) throw new UserError('missing_fields', `חסרים שדות: ${missing.join(', ')}`);
    await requireConfirm(ctx, 'bank_credentials', { institution: b.institution, displayName: b.displayName }, b);
    const sealed = sealCredentials(deps.credsPublicPem, credentials);
    const id = (await ctx.db.query<{ id: string }>(`INSERT INTO account_logins(user_id, institution_code, display_name, credentials_enc, next_run_at) VALUES ($1,$2,$3,$4, now()) RETURNING id`,
      [ctx.userId, b.institution, b.displayName, sealed])).rows[0]!.id;
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'create', entity: 'login', entityId: id, after: { institution: b.institution } });
    return { id, message: 'נשמר. סריקת בדיקה תתחיל תוך דקה.' };
  }));

  app.put('/api/logins/:id/credentials', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(ConfirmBody.extend({ credentials: z.record(z.string(), z.string().min(1)) }), req.body);
    const inst = (await ctx.db.query<{ login_fields: string[] }>('SELECT i.login_fields FROM account_logins l JOIN institutions i ON i.code = l.institution_code WHERE l.id=$1 AND l.user_id=$2', [id, ctx.userId])).rows[0];
    if (!inst) throw new UserError('not_found', 'לא נמצא');
    const credentials = cleanCredentials(b.credentials);
    const missing = inst.login_fields.filter((f) => !credentials[f]);
    if (missing.length) throw new UserError('missing_fields', `חסרים שדות: ${missing.join(', ')}`);
    await requireConfirm(ctx, 'bank_credentials', { loginId: id }, b);
    const r = await ctx.db.query(`UPDATE account_logins SET credentials_enc=$2, stopped_reason=NULL, consecutive_failures=0, next_run_at=now() WHERE id=$1 AND user_id=$3`, [id, sealCredentials(deps.credsPublicPem, credentials), ctx.userId]);
    if (!r.rowCount) throw new UserError('not_found', 'לא נמצא');
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'update_credentials', entity: 'login', entityId: id });
    return { ok: true };
  }));

  app.patch('/api/logins/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ displayName: z.string().min(1).max(80).optional(), isActive: z.boolean().optional(), intervalHours: z.number().min(1).max(168).nullable().optional(), resume: z.boolean().optional() }), req.body);
    await ctx.db.query(
      `UPDATE account_logins SET display_name=COALESCE($2, display_name), is_active=COALESCE($3, is_active), interval_hours=CASE WHEN $4::boolean THEN $5 ELSE interval_hours END,
         stopped_reason=CASE WHEN $6::boolean THEN NULL ELSE stopped_reason END, consecutive_failures=CASE WHEN $6::boolean THEN 0 ELSE consecutive_failures END
       WHERE id=$1 AND user_id=$7`,
      [id, b.displayName ?? null, b.isActive ?? null, b.intervalHours !== undefined, b.intervalHours ?? null, !!b.resume, ctx.userId]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'update', entity: 'login', entityId: id, after: b });
    return { ok: true };
  }));

  app.post('/api/logins/:id/scrape-now', h(async (req) => {
    const { id } = parse(Id, req.params);
    await ctx.db.query('UPDATE account_logins SET next_run_at=now() WHERE id=$1 AND user_id=$2', [id, ctx.userId]);
    return { ok: true, message: 'הסריקה תתחיל בעוד כמה שניות' };
  }));

  /** Pull history again from N months back on the next run (one-off). Existing transactions are matched, not duplicated. */
  app.post('/api/logins/:id/backfill', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { months } = parse(z.object({ months: z.number().int().min(1).max(120) }), req.body);
    await ctx.db.query('UPDATE account_logins SET backfill_months=$3, next_run_at=now() WHERE id=$1 AND user_id=$2', [id, ctx.userId, months]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'backfill', entity: 'login', entityId: id, after: { months } });
    return { ok: true, message: `הסריקה הבאה תמשוך ${months} חודשים אחורה (מתחילה בדקה הקרובה)` };
  }));

  // Passing a screen by hand: covered pictures out, clicks in (see handoff.ts).
  app.get('/api/handoffs', h(async () => waitingHandoffs(ctx)));
  app.get('/api/handoffs/:id', h(async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return handoffState(ctx, parse(Id, req.params).id);
  }));
  app.post('/api/handoffs/:id/click', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, h(async (req) => {
    const { x, y } = parse(z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }), req.body);
    await handoffClick(ctx, parse(Id, req.params).id, x, y);
  }));
  app.post('/api/handoffs/:id/finish', h(async (req) => {
    const { action } = parse(z.object({ action: z.enum(['done', 'cancelled']) }), req.body);
    await handoffFinish(ctx, parse(Id, req.params).id, action);
  }));

  app.post('/api/logins/:id/otp', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, h(async (req) => {
    const { id } = parse(Id, req.params);
    const { code } = parse(z.object({ code: z.string().regex(/^[0-9A-Za-z]{4,10}$/) }), req.body);
    await submitOtp(ctx, id, code);
    return { ok: true, message: 'הקוד נשמר לסריקה הבאה (תקף 10 דקות)' };
  }));

  app.delete('/api/logins/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(ConfirmBody, req.body ?? {});
    await requireConfirm(ctx, 'bank_credentials', { deleteLogin: id }, b);
    await ctx.db.query(`UPDATE account_logins SET is_active=false, credentials_enc='removed' WHERE id=$1 AND user_id=$2`, [id, ctx.userId]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'remove_credentials', entity: 'login', entityId: id });
    return { ok: true, message: 'פרטי ההתחברות נמחקו. התנועות נשמרו.' };
  }));

  // ── accounts ──────────────────────────────────────────────────────────────
  app.get('/api/accounts', h(async () => {
    const rows = (await ctx.db.query<Record<string, unknown>>(
      `SELECT a.*, a.opening_balance_date::text AS opening_date, (SELECT row_to_json(b) FROM (SELECT as_of, balance_raw, balance_actual, available_credit FROM balances WHERE account_id=a.id ORDER BY as_of DESC LIMIT 1) b) AS balance,
              -- A voucher card whose balance is worked out here: the amount on it, plus every movement since that date.
              -- A card company's site gives the next bill as "balance", which is not what is left on the card.
              CASE WHEN a.kind = 'prepaid' AND COALESCE(a.prepaid_balance_source, 'computed') = 'computed' THEN a.opening_balance + COALESCE((
                SELECT sum(t.amount) FROM transactions t WHERE t.account_id = a.id AND t.status <> 'voided' AND (a.opening_balance_date IS NULL OR t.txn_date >= a.opening_balance_date)), 0) END AS computed,
              -- Card bills exactly as the card company lists them: every non-voided transaction by its charge date (today on).
              CASE WHEN a.kind = 'credit_card' THEN (SELECT json_agg(u ORDER BY u.date) FROM (
                SELECT t.posted_date::text AS date, -sum(t.amount) AS amount, count(*) AS count,
                       -sum(t.amount) FILTER (WHERE COALESCE(t.installment_total, 0) > 1) AS installments,
                       -sum(t.amount) FILTER (WHERE t.status = 'pending') AS pending
                FROM transactions t WHERE t.account_id = a.id AND t.status <> 'voided' AND t.posted_date >= CURRENT_DATE AND t.tx_kind <> 'card_settlement'
                GROUP BY t.posted_date) u) END AS upcoming,
              CASE WHEN a.kind = 'credit_card' THEN (SELECT json_agg(b.d) FROM (
                SELECT t.posted_date::text AS d FROM transactions t WHERE t.account_id = a.id AND t.status <> 'voided' AND t.posted_date < CURRENT_DATE AND t.tx_kind <> 'card_settlement'
                GROUP BY t.posted_date HAVING count(*) >= 3 ORDER BY t.posted_date DESC LIMIT 6) b) END AS past_bills
       FROM accounts a WHERE a.user_id=$1 ORDER BY a.kind, a.display_name`, [ctx.userId])).rows;
    return rows.map((r) => ({
      id: r.id, kind: r.kind, institution: r.institution_code, displayName: r.display_name, last4: r.last4, currency: String(r.currency).trim(), loginId: r.login_id,
      billingDay: r.billing_day, fundingAccountId: r.funding_account_id, overdraftLimit: Number(r.overdraft_limit), scrapedBalanceIncludesLimit: r.scraped_balance_includes_limit,
      lowBalanceThreshold: r.low_balance_threshold === null ? null : Number(r.low_balance_threshold), includeInStats: r.include_in_stats, showBalance: r.show_balance,
      isActive: r.is_active, closedAt: r.closed_at, openingBalance: Number(r.opening_balance), openingBalanceDate: r.opening_date, prepaid: r.kind === 'prepaid' ? { countMode: r.prepaid_count_mode ?? 'purchase', discountPct: Number(r.prepaid_discount_pct), balanceSource: r.prepaid_balance_source ?? 'computed', loadRule: r.prepaid_load_rule } : null,
      // No amount was given and nothing was loaded: there is nothing to show, not a negative balance.
      balance: r.computed === null ? r.balance : Number(r.opening_balance) === 0 && Number(r.computed) <= 0 ? null
        : { as_of: new Date().toISOString(), balance_raw: String(r.computed), balance_actual: String(r.computed), available_credit: null },
      nextBill: nextRegularBill(((r.upcoming as { date: string; count: string }[] | null) ?? []).map((u) => ({ date: u.date, count: Number(u.count) })), usualChargeDay(r.billing_day === null ? null : Number(r.billing_day), (r.past_bills as string[] | null) ?? [])),
      upcoming: ((r.upcoming as { date: string; amount: string; count: string; installments: string | null; pending: string | null }[] | null) ?? []).map((u) => ({ date: u.date, amount: Number(u.amount), count: Number(u.count), installments: Number(u.installments ?? 0), pending: Number(u.pending ?? 0) })),
    }));
  }));

  const AccountPatch = z.object({
    displayName: z.string().min(1).max(80), kind: z.enum(ACCOUNT_KINDS), billingDay: z.number().int().min(1).max(31).nullable(), fundingAccountId: z.string().uuid().nullable(),
    overdraftLimit: z.number().min(0), scrapedBalanceIncludesLimit: z.boolean().nullable(), lowBalanceThreshold: z.number().nullable(), includeInStats: z.boolean(),
    showBalance: z.boolean(), isActive: z.boolean(), closedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), openingBalance: z.number(), openingBalanceDate: z.string().nullable(),
    prepaidCountMode: z.enum(['purchase', 'load']).nullable(), prepaidDiscountPct: z.number().min(0).max(90), prepaidBalanceSource: z.enum(['scraped', 'computed']).nullable(),
    prepaidLoadRule: z.object({ textContains: z.array(z.string()).optional(), fundingAccountIds: z.array(z.string().uuid()).optional(), days: z.number().int().min(0).max(14).optional() }).nullable(),
  }).partial();
  const COL: Record<string, string> = {
    displayName: 'display_name', kind: 'kind', billingDay: 'billing_day', fundingAccountId: 'funding_account_id', overdraftLimit: 'overdraft_limit',
    scrapedBalanceIncludesLimit: 'scraped_balance_includes_limit', lowBalanceThreshold: 'low_balance_threshold', includeInStats: 'include_in_stats', showBalance: 'show_balance',
    isActive: 'is_active', closedAt: 'closed_at', openingBalance: 'opening_balance', openingBalanceDate: 'opening_balance_date', prepaidCountMode: 'prepaid_count_mode',
    prepaidDiscountPct: 'prepaid_discount_pct', prepaidBalanceSource: 'prepaid_balance_source', prepaidLoadRule: 'prepaid_load_rule',
  };

  app.patch('/api/accounts/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(AccountPatch, req.body);
    const before = (await ctx.db.query('SELECT * FROM accounts WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
    if (!before) throw new UserError('not_found', 'לא נמצא');
    const keys = Object.keys(b);
    if (!keys.length) return { ok: true };
    const vals = keys.map((k) => (k === 'prepaidLoadRule' && b.prepaidLoadRule ? JSON.stringify(b.prepaidLoadRule) : (b as Record<string, unknown>)[k]));
    await ctx.db.query(`UPDATE accounts SET ${keys.map((k, i) => `${COL[k]}=$${i + 2}`).join(', ')} WHERE id=$1`, [id, ...vals]);
    // Real balance depends on the overdraft settings – recompute the latest snapshot.
    if ('overdraftLimit' in b || 'scrapedBalanceIncludesLimit' in b) await realBalanceForAccount(ctx, id);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'update', entity: 'account', entityId: id, before, after: b });
    await afterDataChange(ctx, []);
    return { ok: true };
  }));

  app.post('/api/accounts', h(async (req) => {
    const b = parse(z.object({ kind: z.enum(['wallet', 'manual', 'prepaid', 'savings']), displayName: z.string().min(1).max(80), currency: z.string().length(3).default('ILS'), openingBalance: z.number().default(0) }), req.body);
    const id = (await ctx.db.query<{ id: string }>('INSERT INTO accounts(user_id, kind, display_name, currency, opening_balance, opening_balance_date) VALUES ($1,$2,$3,$4,$5, CURRENT_DATE) RETURNING id',
      [ctx.userId, b.kind, b.displayName, b.currency.toUpperCase(), b.openingBalance])).rows[0]!.id;
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'create', entity: 'account', entityId: id, after: b });
    return { id };
  }));

  app.get('/api/accounts/:id/balances', h(async (req) => {
    const { id } = parse(Id, req.params);
    return (await ctx.db.query(`SELECT as_of_date, balance_actual FROM fq_balances WHERE account_id=$1 AND user_id=$2 ORDER BY as_of_date`, [id, ctx.userId])).rows;
  }));
}
