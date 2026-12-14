/** Loads everything the pure engines need from the DB (categories, lexicon, rules, history…). */
import { makeLexicon, type CategoryInfo, type ClassifyContext, type DirectoryEntry, type HistoryItem, type LedgerAccount, type LedgerCategory, type Lexicon, type Rule, type RuleConditions, type SectorEntry } from '@fintrack/core';
import type { Settings } from '@fintrack/contracts';
import type { AppContext, Q } from './context.ts';
import { todayIn } from '@fintrack/core';

export interface Catalogs {
  lexicon: Lexicon;
  categories: Map<string, LedgerCategory>;
  bySystemKey: Map<string, string>;
  rules: Rule[];
  directory: DirectoryEntry[];
  sectors: SectorEntry[];
  accounts: Map<string, AccountRow>;
}

export interface AccountRow {
  id: string;
  kind: LedgerAccount['kind'];
  institution: string | null;
  displayName: string;
  currency: string;
  includeInStats: boolean;
  closed: boolean;
  fundingAccountId: string | null;
  overdraftLimit: number;
  includesLimit: boolean | null;
  lowThreshold: number | null;
  prepaidCountMode: 'purchase' | 'load' | null;
  prepaidDiscountPct: number;
  prepaidLoadRule: unknown;
  loginId: string | null;
  billingDay: number | null;
}

const num = (v: unknown) => (v === null || v === undefined ? 0 : Math.round(Number(v) * 100));

export async function loadCatalogs(q: Q, userId: string): Promise<Catalogs> {
  const terms = (await q.query<{ list: string; term: string }>('SELECT list, term FROM term_lists WHERE is_active')).rows;
  const aliases = (await q.query<{ alias: string; canonical: string }>('SELECT alias, canonical FROM merchant_aliases')).rows;
  const cats = (await q.query<{ id: string; name: string; parent_id: string | null; stats_behavior: string; system_key: string | null; archived_at: string | null; default_fixed: boolean; is_savings: boolean; essentiality: string }>(
    'SELECT id, name, parent_id, stats_behavior, system_key, archived_at, default_fixed, is_savings, essentiality FROM categories WHERE user_id=$1', [userId])).rows;
  const categories = new Map<string, LedgerCategory>();
  const bySystemKey = new Map<string, string>();
  for (const c of cats) {
    categories.set(c.id, { id: c.id, name: c.name, parentId: c.parent_id, behavior: c.stats_behavior as CategoryInfo['behavior'], systemKey: c.system_key, archived: !!c.archived_at, defaultFixed: c.default_fixed, isSavings: c.is_savings, essentiality: c.essentiality });
    if (c.system_key) bySystemKey.set(c.system_key, c.id);
  }
  const rules = (await q.query<{ id: string; name: string | null; conditions: RuleConditions; category_id: string | null; priority: number; updated_at: string; is_active: boolean }>(
    'SELECT id, name, conditions, category_id, priority, updated_at::text, is_active FROM rules WHERE user_id=$1', [userId])).rows
    .map((r) => ({ id: r.id, name: r.name, conditions: r.conditions, categoryId: r.category_id, priority: r.priority, updatedAt: r.updated_at, isActive: r.is_active }));
  const directory = (await q.query<{ id: string; pattern: string; match_type: DirectoryEntry['matchType']; category_id: string; ambiguous: boolean }>(
    'SELECT id, pattern, match_type, category_id, ambiguous FROM merchant_directory WHERE is_active')).rows
    .map((d) => ({ id: d.id, pattern: d.pattern, matchType: d.match_type, categoryId: d.category_id, ambiguous: d.ambiguous }));
  const sectors = (await q.query<{ sector: string; direction: SectorEntry['direction']; category_id: string; also: string[] | null }>('SELECT sector, direction, category_id, also_category_ids::text[] AS also FROM card_sector_map WHERE is_active')).rows
    .map((s) => ({ sector: s.sector, direction: s.direction, categoryId: s.category_id, also: s.also ?? [] }));
  const accRows = (await q.query<Record<string, unknown>>(
    `SELECT id, kind, institution_code, display_name, currency, include_in_stats, closed_at, funding_account_id, overdraft_limit,
            scraped_balance_includes_limit, low_balance_threshold, prepaid_count_mode, prepaid_discount_pct, prepaid_load_rule, login_id, billing_day
     FROM accounts WHERE user_id=$1`, [userId])).rows;
  const accounts = new Map<string, AccountRow>();
  for (const a of accRows) {
    accounts.set(String(a.id), {
      id: String(a.id), kind: a.kind as AccountRow['kind'], institution: (a.institution_code as string) ?? null, displayName: String(a.display_name),
      currency: String(a.currency).trim(), includeInStats: !!a.include_in_stats, closed: !!a.closed_at, fundingAccountId: (a.funding_account_id as string) ?? null,
      overdraftLimit: num(a.overdraft_limit), includesLimit: (a.scraped_balance_includes_limit as boolean | null) ?? null,
      lowThreshold: a.low_balance_threshold === null ? null : num(a.low_balance_threshold),
      prepaidCountMode: (a.prepaid_count_mode as AccountRow['prepaidCountMode']) ?? null, prepaidDiscountPct: Number(a.prepaid_discount_pct ?? 0),
      prepaidLoadRule: a.prepaid_load_rule ?? null, loginId: (a.login_id as string) ?? null, billingDay: a.billing_day === null || a.billing_day === undefined ? null : Number(a.billing_day),
    });
  }
  return { lexicon: makeLexicon(terms, aliases), categories, bySystemKey, rules, directory, sectors, accounts };
}

/** History keyed by the PLAINTEXT signature (decrypted), for the classifier. */
export async function loadHistory(ctx: AppContext, q: Q, opts: { excludeTxnIds?: Set<string> } = {}): Promise<Map<string, HistoryItem[]>> {
  const rows = (await q.query<{ id: string; signature_enc: string; txn_date: string; amount: string; category_id: string | null; category_source: string; is_reviewed: boolean }>(
    `SELECT t.id, t.signature_enc, t.txn_date, t.amount, t.category_id, t.category_source, t.is_reviewed
     FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE a.user_id = $1 AND t.signature_enc IS NOT NULL AND t.status <> 'voided'`, [ctx.userId])).rows;
  const map = new Map<string, HistoryItem[]>();
  for (const r of rows) {
    if (opts.excludeTxnIds?.has(r.id)) continue;
    const sig = ctx.cipher.decrypt(r.signature_enc);
    if (!sig) continue;
    const list = map.get(sig) ?? [];
    list.push({ date: r.txn_date, amount: num(r.amount), categoryId: r.category_id, source: r.category_source as HistoryItem['source'], reviewed: r.is_reviewed });
    map.set(sig, list);
  }
  return map;
}

export function classifyContext(c: Catalogs, history: Map<string, HistoryItem[]>, settings: Settings, now: Date): ClassifyContext {
  return {
    categories: c.categories,
    bySystemKey: c.bySystemKey,
    rules: c.rules,
    directory: c.directory,
    sectors: c.sectors,
    history,
    settings: settings.classify,
    today: todayIn(settings.general.timezone, now),
  };
}
