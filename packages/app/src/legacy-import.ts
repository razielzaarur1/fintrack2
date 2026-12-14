/**
 * Import from the old FinTrack (plan §20 "מעבר נתונים"). Read-only on the old DB. Keeps the old
 * account and transaction ids so later scrapes adopt the imported rows instead of duplicating.
 * Manual decisions stay manual; everything else is imported as `legacy` and may be re-classified
 * by the new engine (with preview + undo). Bank credentials are NOT imported – re-enter them.
 */
import { normalizeMerchant, toAgorot } from '@fintrack/core';
import type { Queryable } from '@fintrack/db';
import { audit } from './audit.ts';
import { loadCatalogs } from './catalog.ts';
import type { AppContext } from './context.ts';

export interface LegacyReport {
  accounts: number;
  transactions: number;
  skippedExisting: number;
  manualKept: number;
  unknownCategories: Record<string, number>;
  splits: number;
  notes: number;
  links: number;
  rules: number;
  budgets: number;
  goals: number;
  dryRun: boolean;
}

const KIND_BY_COMPANY: Record<string, string> = {
  max: 'credit_card', visaCal: 'credit_card', isracard: 'credit_card', amex: 'credit_card', cal: 'credit_card', leumiCard: 'credit_card', beyahadBishvilha: 'credit_card', behatsdaa: 'credit_card',
  wallet: 'wallet', manual: 'manual', csv: 'manual',
};

const LINK_MAP: Record<string, string | null> = { refund: 'refund_of', installment: 'installment_of', correction: 'correction', related: 'related', cc_billing_match: null };

export async function importLegacy(ctx: AppContext, old: Queryable, opts: { dryRun: boolean }): Promise<LegacyReport> {
  const rep: LegacyReport = { accounts: 0, transactions: 0, skippedExisting: 0, manualKept: 0, unknownCategories: {}, splits: 0, notes: 0, links: 0, rules: 0, budgets: 0, goals: 0, dryRun: opts.dryRun };
  const dec = (v: unknown) => (v === null || v === undefined ? null : ctx.cipher.decrypt(String(v)));
  const decJson = (v: unknown) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') { try { return ctx.cipher.decryptJson(v); } catch { return null; } }
    return v;
  };
  const cat = await loadCatalogs(ctx.db, ctx.userId);
  const byName = new Map([...cat.categories.values()].filter((c) => !c.archived).map((c) => [c.name, c.id]));
  const LEGACY_ALIASES: Record<string, string> = { 'חיוב אשראי': 'חיוב כרטיס אשראי', 'סופר ומכולת': 'סופר ומכולת', 'עושים קניות': 'קניות', 'ללא סיווג': 'ללא סיווג', 'העברה בין חשבונות': 'העברה בין חשבונות', 'ביטוחי בריאות': 'ביטוחי בריאות וחיים', 'טיפולי יופי': 'טיפולי יופי וקוסמטיקה', 'שירותים פיננסיים': 'פיננסי', 'תשלומי ריביות': 'ריביות' };
  const mapCat = (name: string | null): string => {
    if (!name) return cat.bySystemKey.get('uncategorized')!;
    const n = LEGACY_ALIASES[name] ?? name;
    const id = byName.get(n);
    if (id) return id;
    rep.unknownCategories[name] = (rep.unknownCategories[name] ?? 0) + 1;
    return cat.bySystemKey.get('uncategorized')!;
  };

  const accounts = (await old.query<Record<string, unknown>>('SELECT * FROM bank_accounts')).rows;
  const txns = (await old.query<Record<string, unknown>>('SELECT * FROM transactions')).rows;
  const has = async (t: string) => ((await old.query(`SELECT 1 FROM information_schema.tables WHERE table_name=$1`, [t])).rowCount ?? 0) > 0;
  const splits = (await has('transaction_splits')) ? (await old.query<Record<string, unknown>>('SELECT * FROM transaction_splits')).rows : [];
  const notes = (await has('transaction_notes')) ? (await old.query<Record<string, unknown>>('SELECT * FROM transaction_notes')).rows : [];
  const links = (await has('transaction_links')) ? (await old.query<Record<string, unknown>>('SELECT * FROM transaction_links')).rows : [];
  const rules = (await has('user_category_rules')) ? (await old.query<Record<string, unknown>>('SELECT * FROM user_category_rules')).rows : [];
  const budgets = (await has('budgets')) ? (await old.query<Record<string, unknown>>('SELECT * FROM budgets')).rows : [];
  const goals = (await has('goals')) ? (await old.query<Record<string, unknown>>('SELECT * FROM goals')).rows : [];

  const run = async (q: Queryable) => {
    for (const a of accounts) {
      const company = String(a.bank_company ?? 'manual');
      const kind = KIND_BY_COMPANY[company] ?? 'checking';
      const inst = (await q.query('SELECT 1 FROM institutions WHERE code=$1', [company])).rowCount ? company : null;
      const num = String(dec(a.account_number) ?? '');
      const r = await q.query(
        `INSERT INTO accounts(id, user_id, kind, institution_code, display_name, last4, currency, billing_day, include_in_stats, show_balance, is_active, opening_balance)
         VALUES ($1,$2,$3,$4,$5,$6,'ILS',$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
        [a.id, ctx.userId, kind, inst, String(dec(a.display_name) ?? company), num.replace(/\D/g, '').slice(-4) || null, a.billing_day ?? null,
          a.include_in_expenses ?? true, a.show_balance ?? true, a.is_active ?? true, Number(a.initial_balance ?? 0)]);
      if (r.rowCount) rep.accounts++;
      if (a.balance !== null && a.balance !== undefined && r.rowCount) {
        await q.query('INSERT INTO balances(account_id, as_of, balance_raw, balance_actual, source) VALUES ($1, COALESCE($2::timestamptz, now()), $3, $3, $4)', [a.id, a.last_scraped_at ?? null, Number(a.balance), 'import']);
      }
    }
    const lex = (await loadCatalogs(q, ctx.userId)).lexicon;
    for (const t of txns) {
      const merchant = dec(t.merchant_name);
      const description = dec(t.description);
      const norm = normalizeMerchant({ merchant, description }, lex);
      const manual = !!t.is_manual_category;
      const raw = decJson(t.raw_data);
      const r = await q.query(
        `INSERT INTO transactions(id, account_id, external_id, legacy_external_id, txn_date, posted_date, effective_date, amount, currency, original_currency, status, tx_kind,
           description_enc, merchant_enc, user_description_enc, merchant_signature, brand_signature, signature_enc, category_id, category_source, is_reviewed, is_flagged,
           is_excluded, excluded_reason, raw_enc, source, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'purchase',$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,'import',COALESCE($25::timestamptz, now()))
         ON CONFLICT (id) DO NOTHING`,
        [t.id, t.account_id, `legacy:${t.external_id}`, t.external_id, t.date, t.processed_date ?? null, t.effective_date ?? null, Number(t.amount),
          String(t.currency ?? 'ILS').slice(0, 3), t.original_currency ?? null, t.status === 'pending' ? 'pending' : 'posted',
          ctx.cipher.encrypt(description), ctx.cipher.encrypt(merchant), ctx.cipher.encrypt(dec(t.user_description)),
          ctx.cipher.blindIndex(norm.signature), ctx.cipher.blindIndex(norm.brand), norm.signature ? ctx.cipher.encrypt(norm.signature) : null,
          mapCat(t.category as string | null), manual ? 'manual' : 'legacy', !!t.is_reviewed, !!t.is_flagged, !!t.is_ignored, t.is_ignored ? 'יובא מהמערכת הישנה (התעלם)' : null,
          raw ? ctx.cipher.encryptJson(raw) : null, t.created_at ?? null]);
      if (r.rowCount) { rep.transactions++; if (manual) rep.manualKept++; } else rep.skippedExisting++;
      const months = Number(t.amortization_months ?? 1);
      if (months > 1 && r.rowCount) {
        const total = toAgorot(t.amount as string);
        const base = Math.trunc(total / months);
        let rem = total - base * months;
        const [y, m] = String(t.effective_date ?? t.date).slice(0, 7).split('-').map(Number) as [number, number];
        const entries = Array.from({ length: months }, (_, i) => {
          const idx = y * 12 + (m - 1) + i;
          const step = rem === 0 ? 0 : Math.sign(rem);
          rem -= step;
          return { month: `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`, amount: (base + step) / 100 };
        });
        await q.query('INSERT INTO amortization_schedules(txn_id, entries) VALUES ($1,$2) ON CONFLICT DO NOTHING', [t.id, JSON.stringify(entries)]);
      }
    }
    for (const s of splits) {
      const r = await q.query('INSERT INTO transaction_splits(id, txn_id, amount, category_id, note_enc) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING', [s.id, s.transaction_id, Number(s.amount), mapCat(s.category as string), ctx.cipher.encrypt(dec(s.description))]);
      rep.splits += r.rowCount;
    }
    for (const n of notes) {
      const r = await q.query('INSERT INTO notes(id, txn_id, body_enc, created_at) VALUES ($1,$2,$3,COALESCE($4::timestamptz, now())) ON CONFLICT (id) DO NOTHING', [n.id, n.transaction_id, ctx.cipher.encrypt(dec(n.note) ?? ''), n.created_at ?? null]);
      rep.notes += r.rowCount;
    }
    for (const l of links) {
      const type = LINK_MAP[String(l.link_type)] ?? 'related';
      if (!type) continue; // card-billing matches are recomputed by the new (structurally safe) engine
      const r = await q.query(`INSERT INTO transaction_links(id, type, a_id, b_id, source, confidence, status, reason, decided_at) VALUES ($1,$2,$3,$4,'manual',1,'confirmed',$5, now()) ON CONFLICT DO NOTHING`,
        [l.id, type, l.transaction_id_a, l.transaction_id_b, JSON.stringify({ explanation: 'יובא מהמערכת הישנה', note: dec(l.note) })]);
      rep.links += r.rowCount;
    }
    for (const r0 of rules) {
      if (r0.is_active === false) continue;
      const pattern = String(dec(r0.merchant_pattern) ?? '').trim();
      if (!pattern) continue;
      const r = await q.query(`INSERT INTO rules(user_id, name, conditions, category_id, source) VALUES ($1,$2,$3,$4,'manual')`,
        [ctx.userId, `יובא: ${pattern}`, JSON.stringify({ signature: { op: r0.match_type === 'contains' ? 'contains' : 'exact', value: normalizeMerchant({ merchant: pattern }, lex).text || pattern } }), mapCat(String(r0.sub_category ?? r0.category))]);
      rep.rules += r.rowCount;
    }
    for (const b of budgets) {
      const r = await q.query(`INSERT INTO budgets(user_id, name, category_ids, amount) VALUES ($1,$2,$3,$4)`, [ctx.userId, String(b.category), [mapCat(String(b.category))], Number(b.monthly_limit)]);
      rep.budgets += r.rowCount;
    }
    for (const g of goals) {
      const r = await q.query(`INSERT INTO goals(user_id, title, target_amount, target_date, manual_saved, icon) VALUES ($1,$2,$3,$4,$5,$6)`, [ctx.userId, String(dec(g.title) ?? 'יעד'), Number(g.target_amount), g.target_date ?? null, Number(g.current_amount ?? 0), g.icon ?? null]);
      rep.goals += r.rowCount;
    }
    await audit(q, ctx.userId, { actor: 'system', action: opts.dryRun ? 'legacy_import_dry_run' : 'legacy_import', entity: 'system', after: { ...rep } });
    if (opts.dryRun) throw new DryRunAbort(rep);
  };
  try {
    await ctx.db.tx(run);
  } catch (e) {
    if (e instanceof DryRunAbort) return e.report;
    throw e;
  }
  return rep;
}

class DryRunAbort extends Error {
  readonly report: LegacyReport;
  constructor(r: LegacyReport) { super('dry run'); this.report = r; }
}

/** Shadow-run comparison (plan §20): old system monthly totals vs the new ledger. */
export async function compareWithLegacy(ctx: AppContext, old: Queryable, months: string[]): Promise<{ month: string; oldIncome: number; newIncome: number; oldExpense: number; newExpense: number; diffPct: number }[]> {
  const out = [];
  for (const m of months) {
    const o = (await old.query<{ inc: string | null; exp: string | null }>(
      `SELECT sum(amount) FILTER (WHERE amount > 0)::text AS inc, (-sum(amount) FILTER (WHERE amount < 0))::text AS exp FROM transactions WHERE to_char(date,'YYYY-MM')=$1 AND NOT COALESCE(is_ignored,false) AND NOT COALESCE(is_cc_billing,false)`, [m])).rows[0]!;
    const n = (await ctx.db.query<{ inc: string | null; exp: string | null }>(
      `SELECT sum(amount_ils) FILTER (WHERE bucket='income')::text AS inc, (-sum(amount_ils) FILTER (WHERE bucket='expense'))::text AS exp FROM ledger_entries WHERE user_id=$1 AND to_char(entry_date,'YYYY-MM')=$2`, [ctx.userId, m])).rows[0]!;
    const oe = Number(o.exp ?? 0);
    const ne = Number(n.exp ?? 0);
    out.push({ month: m, oldIncome: Number(o.inc ?? 0), newIncome: Number(n.inc ?? 0), oldExpense: oe, newExpense: ne, diffPct: oe ? Math.round(((ne - oe) / oe) * 1000) / 10 : 0 });
  }
  return out;
}
