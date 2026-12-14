/**
 * Storage side of scraping (plan §7.1 steps 1–2). Pure upsert + pending lifecycle; analysis
 * (kind, links, classification, ledger) runs afterwards in process.ts on the changed ids.
 * Nothing here deletes rows, and manual edits survive pending → posted.
 */
import crypto from 'node:crypto';
import { cmpForm, matchPending, normalizeMerchant, parseInstallments, realBalance, todayIn, toAgorot, type Lexicon } from '@fintrack/core';
import type { AccountKind } from '@fintrack/contracts';
import { audit } from './audit.ts';
import type { AppContext, Q } from './context.ts';
import { loadSettings } from './settings.ts';
import { twinNotice, voidPendingTwin } from './twins.ts';

export interface ScrapedTxn {
  type?: string;
  identifier?: string | number | null;
  date: string;
  processedDate?: string | null;
  originalAmount?: number | null;
  originalCurrency?: string | null;
  chargedAmount?: number | null;
  chargedCurrency?: string | null;
  description?: string | null;
  memo?: string | null;
  status?: 'completed' | 'pending' | string;
  installments?: { number: number; total: number } | null;
  category?: string | null;
}

export interface ScrapedAccount {
  accountNumber: string;
  balance?: number | null;
  txns: ScrapedTxn[];
}

export interface IngestResult {
  newCount: number;
  updatedCount: number;
  changedTxnIds: string[];
  accountIds: string[];
  reviewItems: number;
}

/** Scraper dates are ISO instants for local midnight – convert in the user's time zone. */
export function localDate(iso: string | null | undefined, tz: string): string | null {
  if (!iso) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : todayIn(tz, d);
}

/** Some sites give a sign instead of a code (Cal: "₪", "$"). Everything after this works with codes. */
const SIGNS: Record<string, string> = { '₪': 'ILS', 'ש"ח': 'ILS', 'ש״ח': 'ILS', NIS: 'ILS', $: 'USD', '€': 'EUR', '£': 'GBP' };
export function currencyCode(c: string | null | undefined): string | null {
  const t = String(c ?? '').trim();
  if (!t) return null;
  return SIGNS[t] ?? SIGNS[t.toUpperCase()] ?? t.toUpperCase().slice(0, 3);
}

function pickAmount(t: ScrapedTxn): { amount: number; currency: string; original: number | null; originalCurrency: string | null } {
  const charged = Number(t.chargedAmount);
  const orig = Number(t.originalAmount);
  const useCharged = Number.isFinite(charged) && charged !== 0;
  const amount = useCharged ? charged : Number.isFinite(orig) ? orig : 0;
  const charged$ = currencyCode(t.chargedCurrency);
  const original$ = currencyCode(t.originalCurrency);
  const currency = (useCharged ? charged$ : original$ ?? charged$) ?? 'ILS';
  const hasOriginal = Number.isFinite(orig) && orig !== 0 && (original$ ?? 'ILS') !== currency;
  return { amount: toAgorot(amount), currency, original: hasOriginal ? toAgorot(orig) : null, originalCurrency: hasOriginal ? original$ : null };
}

/** Key prefix for rows that carry a bank reference. The reference is NOT unique, so it only narrows the search. */
export function referenceBase(t: ScrapedTxn, date: string): string | null {
  const id = t.identifier === null || t.identifier === undefined ? '' : String(t.identifier).trim();
  return id && !['0', 'undefined', 'null'].includes(id) ? `i:${id}:${date}` : null;
}

export function externalId(t: ScrapedTxn, date: string, amount: number, occ: number): string {
  const h = crypto.createHash('sha256').update([date, amount, cmpForm(t.description), cmpForm(t.memo), occ].join('|')).digest('hex').slice(0, 24);
  return `h:${date}:${h}`;
}

const KIND_BY_INSTITUTION: Record<string, AccountKind> = { bank: 'checking', credit_card: 'credit_card', other: 'manual' };

async function resolveAccount(ctx: AppContext, q: Q, loginId: string, institution: { code: string; name: string; kind: string }, accountNumber: string): Promise<{ id: string; kind: AccountKind; overdraft: number; includesLimit: boolean | null }> {
  const ref = ctx.cipher.blindIndex(`acct:${institution.code}:${accountNumber}`)!;
  const found = (await q.query<{ id: string; kind: AccountKind; overdraft_limit: string; scraped_balance_includes_limit: boolean | null }>(
    'SELECT id, kind, overdraft_limit, scraped_balance_includes_limit FROM accounts WHERE login_id=$1 AND external_ref=$2', [loginId, ref])).rows[0];
  if (found) return { id: found.id, kind: found.kind, overdraft: toAgorot(found.overdraft_limit), includesLimit: found.scraped_balance_includes_limit };
  const last4 = String(accountNumber).replace(/\D/g, '').slice(-4) || null;
  const kind = KIND_BY_INSTITUTION[institution.kind] ?? 'checking';
  // Adopt an account imported from the old FinTrack (same institution + last 4) instead of creating a twin.
  const imported = (await q.query<{ id: string; overdraft_limit: string; scraped_balance_includes_limit: boolean | null }>(
    `SELECT id, overdraft_limit, scraped_balance_includes_limit FROM accounts WHERE user_id=$1 AND login_id IS NULL AND institution_code=$2 AND kind=$3 AND last4 IS NOT DISTINCT FROM $4 LIMIT 2`,
    [ctx.userId, institution.code, kind, last4])).rows;
  if (imported.length === 1) {
    const acc = imported[0]!;
    await q.query('UPDATE accounts SET login_id=$2, external_ref=$3 WHERE id=$1', [acc.id, loginId, ref]);
    await audit(q, ctx.userId, { actor: 'worker', action: 'adopt_imported_account', entity: 'account', entityId: acc.id, after: { loginId } });
    return { id: acc.id, kind, overdraft: toAgorot(acc.overdraft_limit), includesLimit: acc.scraped_balance_includes_limit };
  }
  const id = (await q.query<{ id: string }>(
    `INSERT INTO accounts(user_id, login_id, external_ref, kind, institution_code, display_name, last4) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ctx.userId, loginId, ref, kind, institution.code, `${institution.name}${last4 ? ` ${last4}` : ''}`, last4])).rows[0]!.id;
  await audit(q, ctx.userId, { actor: 'worker', action: 'create', entity: 'account', entityId: id, after: { kind, institution: institution.code, last4 } });
  return { id, kind, overdraft: 0, includesLimit: null };
}

interface Stored { id: string; external_id: string; status: string; amount: string; posted_date: string | null; is_manual_amount: boolean; merchant_enc: string | null; void_reason: string | null }
interface Incoming { t: ScrapedTxn; date: string; amount: number }

/**
 * Pairs the scraped rows that share one bank reference and day with the rows already stored, one to one.
 * Several different transactions can share a reference, so the reference alone never identifies a row:
 *   1. same name and same amount – the same transaction
 *   2. same name, amount changed – the bank corrected it
 *   3. same amount, name changed – the bank renamed it
 * Whatever is left is a new transaction and gets a key of its own. Nothing is ever merged into another row.
 */
async function matchByReference(ctx: AppContext, q: Q, accountId: string, rows: (Incoming & { base: string | null })[]): Promise<Map<number, { existing: Stored | null; ext: string }>> {
  const out = new Map<number, { existing: Stored | null; ext: string }>();
  const groups = new Map<string, number[]>();
  rows.forEach((r, i) => { if (r.base) groups.set(r.base, [...(groups.get(r.base) ?? []), i]); });
  for (const [base, indexes] of groups) {
    const stored = (await q.query<Stored>(
      `SELECT id, external_id, status, amount, posted_date, is_manual_amount, merchant_enc, void_reason FROM transactions
       WHERE account_id=$1 AND (external_id=$2 OR starts_with(external_id, $3)) ORDER BY external_id`, [accountId, base, `${base}#`])).rows
      .map((row) => ({ row, name: cmpForm(ctx.cipher.decrypt(row.merchant_enc) ?? '') }));
    const free = new Set(stored);
    const pending = new Set(indexes);
    const pass = (same: (r: Incoming, s: (typeof stored)[number]) => boolean) => {
      for (const i of pending) {
        const hit = [...free].find((s) => same(rows[i]!, s));
        if (!hit) continue;
        free.delete(hit);
        pending.delete(i);
        out.set(i, { existing: hit.row, ext: hit.row.external_id });
      }
    };
    const sameName = (r: Incoming, s: (typeof stored)[number]) => cmpForm(r.t.description ?? '') === s.name;
    const sameAmount = (r: Incoming, s: (typeof stored)[number]) => toAgorot(s.row.amount) === r.amount;
    pass((r, s) => sameName(r, s) && sameAmount(r, s));
    pass(sameName);
    pass(sameAmount);
    const taken = new Set(stored.map((s) => s.row.external_id));
    let n = 0;
    for (const i of pending) {
      let ext = n ? `${base}#${n}` : base;
      while (taken.has(ext)) ext = `${base}#${++n}`;
      taken.add(ext);
      out.set(i, { existing: null, ext });
    }
  }
  return out;
}

export async function ingestLogin(ctx: AppContext, loginId: string, scraped: ScrapedAccount[], lex: Lexicon): Promise<IngestResult> {
  const settings = await loadSettings(ctx.db, ctx.userId);
  const tz = settings.general.timezone;
  const login = (await ctx.db.query<{ institution_code: string; name_he: string; kind: string }>(
    'SELECT l.institution_code, i.name_he, i.kind FROM account_logins l JOIN institutions i ON i.code = l.institution_code WHERE l.id=$1 AND l.user_id=$2', [loginId, ctx.userId])).rows[0];
  if (!login) throw new Error('login not found');
  const res: IngestResult = { newCount: 0, updatedCount: 0, changedTxnIds: [], accountIds: [], reviewItems: 0 };

  for (const acc of scraped) {
    await ctx.db.tx(async (q) => {
      const a = await resolveAccount(ctx, q, loginId, { code: login.institution_code, name: login.name_he, kind: login.kind }, acc.accountNumber);
      res.accountIds.push(a.id);
      if (acc.balance !== null && acc.balance !== undefined && Number.isFinite(Number(acc.balance))) {
        const raw = toAgorot(acc.balance);
        const rb = realBalance(raw, a.overdraft, a.includesLimit);
        await q.query('INSERT INTO balances(account_id, as_of, balance_raw, balance_actual, available_credit) VALUES ($1, $2, $3, $4, $5)',
          [a.id, ctx.now().toISOString(), raw / 100, rb.actual / 100, rb.availableCredit === null ? null : rb.availableCredit / 100]);
      }

      // Deterministic order → stable occurrence indexes for identical same-day rows.
      const prepared = acc.txns.map((t) => {
        const date = localDate(t.date, tz) ?? todayIn(tz, ctx.now());
        const amt = pickAmount(t);
        return { t, date, posted: localDate(t.processedDate, tz), ...amt };
      }).sort((x, y) => x.date.localeCompare(y.date) || x.amount - y.amount || cmpForm(x.t.description).localeCompare(cmpForm(y.t.description)));
      const occ = new Map<string, number>();
      const listed = new Map<string, (typeof prepared)[number]>(); // stored rows the bank still lists
      const returned: string[] = []; // hidden as a second copy under another name, now listed as a final charge

      const openPending = (await q.query<{ id: string; txn_date: string; amount: string; signature_enc: string | null; merchant_enc: string | null; original_currency: string | null; currency: string }>(
        `SELECT id, txn_date, amount, signature_enc, merchant_enc, original_currency, currency FROM transactions WHERE account_id=$1 AND status='pending'`, [a.id])).rows
        .map((p) => ({ id: p.id, accountId: a.id, txnDate: p.txn_date, amount: toAgorot(p.amount), signature: p.signature_enc ? ctx.cipher.decrypt(p.signature_enc) : null, text: cmpForm(ctx.cipher.decrypt(p.merchant_enc) ?? ''), originalCurrency: p.original_currency, currency: p.currency.trim() }));

      const byReference = await matchByReference(ctx, q, a.id, prepared.map((p) => ({ ...p, base: referenceBase(p.t, p.date) })));
      // A pending row that is still listed as it was must not also be taken over by a different posted row.
      for (const m of byReference.values()) {
        const still = m.existing ? openPending.findIndex((x) => x.id === m.existing!.id) : -1;
        if (still >= 0) openPending.splice(still, 1);
      }

      for (const [index, p] of prepared.entries()) {
        let match = byReference.get(index);
        if (!match) {
          const okey = `${p.date}|${p.amount}|${cmpForm(p.t.description)}|${cmpForm(p.t.memo)}`;
          const n = occ.get(okey) ?? 0;
          occ.set(okey, n + 1);
          const hashed = externalId(p.t, p.date, p.amount, n);
          const found = (await q.query<Stored>(
            'SELECT id, external_id, status, amount, posted_date, is_manual_amount, merchant_enc, void_reason FROM transactions WHERE account_id=$1 AND external_id=$2', [a.id, hashed])).rows[0];
          match = { existing: found ?? null, ext: hashed };
        }
        const { ext, existing } = match;
        const status = p.t.status === 'pending' ? 'pending' : 'posted';
        const norm = normalizeMerchant({ merchant: p.t.description, description: p.t.memo && p.t.memo !== p.t.description ? p.t.memo : p.t.description, memo: p.t.memo }, lex);
        const inst = parseInstallments(p.t.installments);
        const enc = {
          description: ctx.cipher.encrypt(p.t.memo && p.t.memo !== p.t.description ? p.t.memo : p.t.description ?? null),
          merchant: ctx.cipher.encrypt(p.t.description ?? null),
          memo: ctx.cipher.encrypt(p.t.memo ?? null),
          sector: ctx.cipher.encrypt(p.t.category ?? null),
          raw: ctx.cipher.encryptJson(p.t),
          sigEnc: norm.signature ? ctx.cipher.encrypt(norm.signature) : null,
          sigIdx: ctx.cipher.blindIndex(norm.signature),
          brandIdx: ctx.cipher.blindIndex(norm.brand),
          sectorIdx: ctx.cipher.blindIndex(p.t.category ? cmpForm(p.t.category) : null),
        };

        if (existing) {
          listed.set(existing.id, p);
          const changes: Record<string, unknown> = {};
          if (existing.status !== status && existing.status !== 'voided') changes.status = status;
          // The bank's final word: a row hidden as a second copy that it now lists as charged counts again.
          if (existing.status === 'voided' && existing.void_reason === 'renamed_duplicate' && status === 'posted') {
            Object.assign(changes, { status, void_reason: null, voided_at: null });
            returned.push(existing.id);
          }
          if (toAgorot(existing.amount) !== p.amount && !existing.is_manual_amount && settings.ingest.updateChangedAmounts) {
            changes.amount = p.amount / 100;
            changes.currency = p.currency;
          }
          if ((existing.posted_date ?? null) !== (p.posted ?? null)) changes.posted_date = p.posted;
          if (Object.keys(changes).length) {
            const cols = Object.keys(changes);
            await q.query(`UPDATE transactions SET ${cols.map((c, i) => `${c}=$${i + 2}`).join(', ')}, posted_at = CASE WHEN $${cols.length + 2} = 'posted' AND posted_at IS NULL THEN now() ELSE posted_at END, raw_enc=$${cols.length + 3}, updated_at=now() WHERE id=$1`,
              [existing.id, ...cols.map((c) => changes[c]), changes.status ?? existing.status, enc.raw]);
            await audit(q, ctx.userId, { actor: 'worker', action: 'scrape_update', entity: 'transaction', entityId: existing.id, before: { status: existing.status, amount: existing.amount, posted_date: existing.posted_date }, after: changes });
            res.updatedCount++;
            res.changedTxnIds.push(existing.id);
          }
          continue;
        }

        // pending → posted: same row, new external id, edits preserved
        if (status === 'posted' && openPending.length) {
          const m = matchPending({ accountId: a.id, txnDate: p.date, amount: p.amount, signature: norm.signature, text: norm.text, originalCurrency: p.originalCurrency, currency: p.currency, originalAmount: p.original }, openPending, { days: settings.ingest.pendingMatchDays, amountPct: settings.ingest.pendingMatchAmountPct });
          if (m.decision === 'same') {
            const before = openPending.find((x) => x.id === m.pendingId)!;
            await q.query(
              `UPDATE transactions SET external_id=$2, status='posted', posted_at=now(), amount=CASE WHEN is_manual_amount THEN amount ELSE $3 END, posted_date=$4, raw_enc=$5,
                 currency=CASE WHEN is_manual_amount THEN currency ELSE $6 END, original_amount=$7, original_currency=$8, fx_rate_applied=$9,
                 merchant_enc=$10, description_enc=$11, merchant_signature=$12, brand_signature=$13, signature_enc=$14, updated_at=now() WHERE id=$1`,
              [m.pendingId, ext, p.amount / 100, p.posted, enc.raw, p.currency, p.original === null ? null : p.original / 100, p.originalCurrency,
                p.original ? Number((Math.abs(p.amount) / Math.abs(p.original)).toFixed(6)) : null, enc.merchant, enc.description, enc.sigIdx, enc.brandIdx, enc.sigEnc]);
            await audit(q, ctx.userId, { actor: 'worker', action: 'pending_posted', entity: 'transaction', entityId: m.pendingId, before: { status: 'pending', amount: before.amount / 100 }, after: { status: 'posted', amount: p.amount / 100, match: m.candidates[0] } });
            openPending.splice(openPending.indexOf(before), 1);
            res.updatedCount++;
            res.changedTxnIds.push(m.pendingId!);
            continue;
          }
          if (m.decision === 'ambiguous') {
            await q.query(
              `INSERT INTO review_items(user_id, kind, dedupe_key, data) VALUES ($1,'pending_match',$2,$3) ON CONFLICT (dedupe_key) DO NOTHING`,
              [ctx.userId, `pending_match:${a.id}:${ext}`, JSON.stringify({ externalId: ext, candidates: m.candidates })]);
            res.reviewItems++;
          }
        }

        // Adopt a row imported from the old FinTrack (same account, date, amount, merchant).
        if (enc.sigIdx) {
          const legacy = (await q.query<{ id: string }>(
            `SELECT id FROM transactions WHERE account_id=$1 AND source='import' AND txn_date=$2 AND amount=$3 AND merchant_signature=$4 AND external_id LIKE 'legacy:%' LIMIT 1`,
            [a.id, p.date, p.amount / 100, enc.sigIdx])).rows[0];
          if (legacy) {
            await q.query(`UPDATE transactions SET external_id=$2, status=$3, posted_date=$4, raw_enc=$5, updated_at=now() WHERE id=$1`, [legacy.id, ext, status, p.posted, enc.raw]);
            await audit(q, ctx.userId, { actor: 'worker', action: 'adopt_import', entity: 'transaction', entityId: legacy.id, after: { externalId: ext } });
            res.updatedCount++;
            res.changedTxnIds.push(legacy.id);
            continue;
          }
        }

        const ins = await q.query<{ id: string }>(
          `INSERT INTO transactions(account_id, external_id, txn_date, posted_date, amount, currency, original_amount, original_currency, fx_rate_applied,
             status, pending_since, posted_at, description_enc, merchant_enc, memo_enc, sector_enc, merchant_signature, brand_signature, sector_signature,
             signature_enc, installment_number, installment_total, raw_enc, source)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $10='pending' THEN now() END, CASE WHEN $10='posted' THEN now() END,
             $11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,'scrape')
           ON CONFLICT (account_id, external_id) DO NOTHING RETURNING id`,
          [a.id, ext, p.date, p.posted, p.amount / 100, p.currency, p.original === null ? null : p.original / 100, p.originalCurrency,
            p.original ? Number((Math.abs(p.amount) / Math.abs(p.original)).toFixed(6)) : null,
            status, enc.description, enc.merchant, enc.memo, enc.sector, enc.sigIdx, enc.brandIdx, enc.sectorIdx, enc.sigEnc,
            inst?.number ?? null, inst?.total ?? null, enc.raw]);
        if (ins.rows[0]) {
          res.newCount++;
          res.changedTxnIds.push(ins.rows[0].id);
        }
      }

      // Left over: a pending row the bank no longer lists, while its posted charge is already stored separately.
      // Only a posted row that never was pending itself, and arrived after the pending one, can be that charge.
      let left = openPending.filter((x) => !listed.has(x.id));
      if (left.length && listed.size) {
        const posted = (await q.query<{ id: string; older: string[] }>(
          `SELECT t.id, array_agg(p.id::text) AS older FROM transactions t JOIN transactions p ON p.id = ANY($2::uuid[]) AND p.status='pending' AND p.created_at < t.created_at
           WHERE t.id = ANY($1::uuid[]) AND t.status='posted' AND t.pending_since IS NULL
             AND NOT EXISTS (SELECT 1 FROM audit_log l WHERE l.action='auto_void' AND l.after->>'postedAs' = t.id::text)
           GROUP BY t.id ORDER BY t.id`, [[...listed.keys()], left.map((x) => x.id)])).rows;
        for (const t of posted) {
          const p = listed.get(t.id)!;
          const norm = normalizeMerchant({ merchant: p.t.description, description: p.t.memo && p.t.memo !== p.t.description ? p.t.memo : p.t.description, memo: p.t.memo }, lex);
          const m = matchPending({ accountId: a.id, txnDate: p.date, amount: p.amount, signature: norm.signature, text: norm.text, originalCurrency: p.originalCurrency, currency: p.currency, originalAmount: p.original },
            left.filter((x) => t.older.includes(x.id)), { days: settings.ingest.pendingMatchDays, amountPct: settings.ingest.pendingMatchAmountPct });
          if (m.decision !== 'same') continue;
          await voidPendingTwin(ctx, q, m.pendingId!, t.id, { reason: 'posted_as_other_row', actor: 'worker', keptPosted: true, match: m.candidates[0] });
          left = left.filter((x) => x.id !== m.pendingId);
          res.updatedCount++;
          res.changedTxnIds.push(t.id);
        }
      }

      // The row that had replaced a returned one, while it is still pending, is now the second copy.
      for (const id of returned) {
        const kept = (await q.query<{ id: string }>(
          `SELECT t.id FROM audit_log l JOIN transactions t ON t.id::text = l.after->>'sameAs'
           WHERE l.user_id=$1 AND l.action='auto_void' AND l.entity_id=$2 AND t.status='pending' ORDER BY l.id DESC LIMIT 1`, [ctx.userId, id])).rows[0];
        if (kept) await voidPendingTwin(ctx, q, kept.id, id, { reason: 'renamed_duplicate', actor: 'worker', keptPosted: true });
        await twinNotice(ctx, q, settings, 'returned', id, kept?.id ?? null);
      }
    });
  }
  return res;
}
