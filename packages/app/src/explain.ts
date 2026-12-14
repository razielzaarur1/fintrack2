/**
 * All money values in this API object are in shekels (not agorot).
 * Transaction detail + full explanations: why this category (trace), why each link (reason),
 * how it is counted in the statistics (ledger rows), and its change history (audit).
 */
import { ENGINE_VERSION, toAgorot } from '@fintrack/core';
import type { AppContext } from './context.ts';
import { scoreNow } from './process.ts';

/** The other side of a link, as much as is needed to recognise it and open it. */
export interface LinkedTxn { id: string; date: string; amount: number; merchant: string | null; accountName: string; categoryId: string | null }
export interface LinkedStatement { chargeDate: string; accountName: string; itemsTotal: number; itemsCount: number; difference: number | null; bankTxn: LinkedTxn | null; items: LinkedTxn[] }

/** Every transaction connected to this one by confirmed links (directly or through another), and whether it is counted. */
export interface LinkGroupRow extends LinkedTxn { counted: boolean }

export interface TxnDetail {
  id: string;
  accountId: string;
  accountName: string;
  txnDate: string;
  postedDate: string | null;
  effectiveDate: string | null;
  amount: number;
  currency: string;
  originalAmount: number | null;
  originalCurrency: string | null;
  fx: { applied: number | null; reference: number | null; spreadPct: number | null; costIls: number | null } | null;
  status: string;
  kind: string;
  kindSource: string;
  merchant: string | null;
  description: string | null;
  memo: string | null;
  sector: string | null;
  userDescription: string | null;
  categoryId: string | null;
  categorySource: string;
  confidence: number | null;
  isReviewed: boolean;
  isFlagged: boolean;
  isExcluded: boolean;
  excludedReason: string | null;
  installment: { number: number; total: number; planId: string | null } | null;
  tripId: string | null;
  recurringId: string | null;
  classification: unknown;
  /** Gemini's own answer about this transaction, whatever the final category is. */
  aiOpinion: { candidates: { categoryId: string; p: number }[]; reason: string | null; model: string | null; at: string } | null;
  /** Scoring computed now (nothing is changed) – present when the stored explanation does not tell the whole story. */
  today: unknown;
  links: { id: string; type: string; direction: 'out' | 'in'; otherTxnId: string | null; other: LinkedTxn | null; statementId: string | null; statement: LinkedStatement | null; status: string; source: string; confidence: number | null; reason: unknown }[];
  /** For a card transaction: the card bill it was charged in (and the bank line that paid it). */
  chargedIn: LinkedStatement | null;
  linkGroup: LinkGroupRow[];
  ledger: { entryDate: string; monthKey: string; amount: number; bucket: string; categoryId: string | null; isFixed: boolean; isSavings: boolean; reason: string }[];
  splits: { id: string; amount: number; categoryId: string | null; note: string | null }[];
  amortization: { month: string; amount: number }[] | null;
  notes: { id: string; body: string | null; createdAt: string }[];
  receipts: { id: string; fileName: string; mime: string; status: string; isLink: boolean; createdAt: string }[];
  history: { ts: string; actor: string; actorName: string | null; action: string; before: unknown; after: unknown }[];
  raw: unknown;
}

async function linkedTxns(ctx: AppContext, where: string, value: unknown): Promise<LinkedTxn[]> {
  const rows = (await ctx.db.query<Record<string, unknown>>(
    `SELECT t.id, t.txn_date::text AS date, t.amount, t.merchant_enc, t.user_description_enc, t.category_id, a.display_name AS account_name
     FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND t.status <> 'voided' AND ${where} ORDER BY t.txn_date DESC, t.amount LIMIT 500`, [ctx.userId, value])).rows;
  return rows.map((r) => ({ id: String(r.id), date: String(r.date), amount: Number(r.amount), accountName: String(r.account_name), categoryId: (r.category_id as string) ?? null,
    merchant: ctx.cipher.decrypt((r.user_description_enc as string) ?? null) ?? ctx.cipher.decrypt((r.merchant_enc as string) ?? null) }));
}

async function linkedStatement(ctx: AppContext, statementId: string): Promise<LinkedStatement | null> {
  const s = (await ctx.db.query<Record<string, unknown>>(
    `SELECT s.charge_date::text AS charge_date, s.items_total, s.items_count, s.difference, s.bank_txn_id, a.display_name AS account_name
     FROM card_statements s JOIN accounts a ON a.id=s.card_account_id WHERE s.id=$1 AND a.user_id=$2`, [statementId, ctx.userId])).rows[0];
  if (!s) return null;
  return {
    chargeDate: String(s.charge_date), accountName: String(s.account_name), itemsTotal: Number(s.items_total), itemsCount: Number(s.items_count), difference: s.difference === null ? null : Number(s.difference),
    bankTxn: s.bank_txn_id ? (await linkedTxns(ctx, 't.id = $2', s.bank_txn_id))[0] ?? null : null,
    items: await linkedTxns(ctx, 't.statement_id = $2', statementId),
  };
}

export async function getTxnDetail(ctx: AppContext, id: string, opts: { includeRaw?: boolean } = {}): Promise<TxnDetail | null> {
  const r = (await ctx.db.query<Record<string, unknown>>(
    `SELECT t.*, a.display_name AS account_name FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE t.id=$1 AND a.user_id=$2`, [id, ctx.userId])).rows[0];
  if (!r) return null;
  const dec = (v: unknown) => ctx.cipher.decrypt((v as string) ?? null);
  const trace = r.classification_trace_id
    ? (await ctx.db.query<{ trace_enc: string; created_at: string }>('SELECT trace_enc, created_at::text FROM classification_traces WHERE id=$1', [r.classification_trace_id])).rows[0]
    : undefined;
  const links = (await ctx.db.query<Record<string, unknown>>(
    `SELECT id, type, a_id, b_id, statement_id, status, source, confidence, reason FROM transaction_links WHERE (a_id=$1 OR b_id=$1) AND status <> 'rejected'`, [id])).rows;
  const ledger = (await ctx.db.query<Record<string, unknown>>('SELECT entry_date, month_key, amount_ils, bucket, category_id, is_fixed, is_savings, reason FROM ledger_entries WHERE txn_id=$1', [id])).rows;
  const splits = (await ctx.db.query<Record<string, unknown>>('SELECT id, amount, category_id, note_enc FROM transaction_splits WHERE txn_id=$1 ORDER BY sort', [id])).rows;
  const amort = (await ctx.db.query<{ entries: { month: string; amount: number }[] }>('SELECT entries FROM amortization_schedules WHERE txn_id=$1', [id])).rows[0];
  const notes = (await ctx.db.query<Record<string, unknown>>('SELECT id, body_enc, created_at::text FROM notes WHERE txn_id=$1 ORDER BY created_at', [id])).rows;
  const receipts = (await ctx.db.query<Record<string, unknown>>('SELECT id, file_name, mime, status, url_enc IS NOT NULL AS is_link, created_at::text FROM receipts WHERE txn_id=$1 ORDER BY receipts.created_at', [id])).rows;
  const history = (await ctx.db.query<Record<string, unknown>>(`SELECT l.ts::text, l.actor, m.name AS actor_name, l.action, l.before, l.after FROM audit_log l LEFT JOIN members m ON l.actor='member' AND m.id::text = l.actor_ref
     WHERE l.entity='transaction' AND l.entity_id=$1 ORDER BY l.id DESC LIMIT 50`, [id])).rows;
  const op = (await ctx.db.query<{ candidates: { categoryId: string; p: number }[]; reason: string | null; model: string | null; created_at: string }>(
    'SELECT candidates, reason, model, created_at::text FROM ai_opinions WHERE txn_id=$1', [id])).rows[0];
  const stored = trace ? ctx.cipher.decryptJson<{ engine?: string }>(trace.trace_enc) : null;
  const outOfDate = r.category_source === 'manual' || !stored || stored.engine !== ENGINE_VERSION || (!!op && !!trace && Date.parse(op.created_at) > Date.parse(trace.created_at));
  const now = outOfDate && r.status !== 'voided' ? await scoreNow(ctx, id) : null;
  const others = new Map((await linkedTxns(ctx, 't.id = ANY($2::uuid[])', links.map((l) => (l.a_id === id ? l.b_id : l.a_id)).filter(Boolean))).map((t) => [t.id, t]));
  const statements = new Map<string, LinkedStatement | null>();
  for (const sid of new Set(links.map((l) => l.statement_id as string | null).filter((x): x is string => !!x))) statements.set(sid, await linkedStatement(ctx, sid));
  const chargedIn = r.statement_id ? await linkedStatement(ctx, String(r.statement_id)) : null;
  const group = new Set([id]);
  for (let hop = 0; hop < 4 && group.size < 40; hop++) {
    const next = (await ctx.db.query<{ a_id: string; b_id: string }>(
      `SELECT a_id, b_id FROM transaction_links WHERE status='confirmed' AND b_id IS NOT NULL AND (a_id = ANY($1::uuid[]) OR b_id = ANY($1::uuid[]))`, [[...group]])).rows;
    const before = group.size;
    for (const x of next) { group.add(x.a_id); group.add(x.b_id); }
    if (group.size === before) break;
  }
  let linkGroup: LinkGroupRow[] = [];
  if (group.size > 1) {
    const counted = new Set((await ctx.db.query<{ txn_id: string }>('SELECT DISTINCT txn_id FROM ledger_entries WHERE txn_id = ANY($1::uuid[])', [[...group]])).rows.map((x) => x.txn_id));
    linkGroup = (await linkedTxns(ctx, 't.id = ANY($2::uuid[])', [...group])).map((t) => ({ ...t, counted: counted.has(t.id) }));
  }
  const amount = toAgorot(r.amount as string);
  const orig = r.original_amount === null ? null : toAgorot(r.original_amount as string);
  const ref = r.fx_reference_rate === null ? null : Number(r.fx_reference_rate);
  return {
    id, accountId: String(r.account_id), accountName: String(r.account_name), txnDate: String(r.txn_date), postedDate: (r.posted_date as string) ?? null,
    effectiveDate: (r.effective_date as string) ?? null, amount: amount / 100, currency: String(r.currency).trim(), originalAmount: orig === null ? null : orig / 100, originalCurrency: (r.original_currency as string) ?? null,
    fx: orig !== null ? { applied: r.fx_rate_applied === null ? null : Number(r.fx_rate_applied), reference: ref, spreadPct: r.fx_spread_pct === null ? null : Number(r.fx_spread_pct), costIls: ref ? ((Math.abs(amount) - Math.round(Math.abs(orig) * ref)) * (amount > 0 ? -1 : 1)) / 100 : null } : null,
    status: String(r.status), kind: String(r.tx_kind), kindSource: String(r.tx_kind_source),
    merchant: dec(r.merchant_enc), description: dec(r.description_enc), memo: dec(r.memo_enc), sector: dec(r.sector_enc), userDescription: dec(r.user_description_enc),
    categoryId: (r.category_id as string) ?? null, categorySource: String(r.category_source), confidence: r.category_confidence === null ? null : Number(r.category_confidence),
    isReviewed: !!r.is_reviewed, isFlagged: !!r.is_flagged, isExcluded: !!r.is_excluded, excludedReason: (r.excluded_reason as string) ?? null,
    installment: r.installment_total ? { number: Number(r.installment_number), total: Number(r.installment_total), planId: (r.installment_plan_id as string) ?? null } : null,
    tripId: (r.trip_id as string) ?? null, recurringId: (r.recurring_id as string) ?? null,
    classification: trace ? { ...(stored as Record<string, unknown> ?? {}), at: trace.created_at } : null,
    aiOpinion: op ? { candidates: op.candidates, reason: op.reason, model: op.model, at: op.created_at } : null,
    today: now ? { ...now.trace, categoryId: now.categoryId, at: new Date().toISOString() } : null,
    chargedIn,
    linkGroup,
    links: links.map((l) => ({
      other: others.get(String(l.a_id === id ? l.b_id : l.a_id)) ?? null, statement: l.statement_id ? statements.get(String(l.statement_id)) ?? null : null,
      id: String(l.id), type: String(l.type), direction: l.a_id === id ? 'out' : 'in', otherTxnId: (l.a_id === id ? l.b_id : l.a_id) as string | null,
      statementId: (l.statement_id as string) ?? null, status: String(l.status), source: String(l.source), confidence: l.confidence === null ? null : Number(l.confidence), reason: l.reason,
    })),
    ledger: ledger.map((e) => ({ entryDate: String(e.entry_date), monthKey: String(e.month_key), amount: Number(e.amount_ils), bucket: String(e.bucket), categoryId: (e.category_id as string) ?? null, isFixed: !!e.is_fixed, isSavings: !!e.is_savings, reason: String(e.reason) })),
    splits: splits.map((s) => ({ id: String(s.id), amount: Number(s.amount), categoryId: (s.category_id as string) ?? null, note: dec(s.note_enc) })),
    amortization: amort ? amort.entries : null,
    notes: notes.map((n) => ({ id: String(n.id), body: dec(n.body_enc), createdAt: String(n.created_at) })),
    receipts: receipts.map((x) => ({ id: String(x.id), fileName: String(x.file_name), mime: String(x.mime), status: String(x.status), isLink: !!x.is_link, createdAt: String(x.created_at) })),
    history: history.map((h) => ({ ts: String(h.ts), actor: String(h.actor), actorName: (h.actor_name as string | null) ?? null, action: String(h.action), before: h.before, after: h.after })),
    raw: opts.includeRaw ? ctx.cipher.decryptJson(r.raw_enc as string | null) : undefined,
  };
}
