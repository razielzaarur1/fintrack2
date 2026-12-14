/**
 * Manual sources: wallet/cash entries and CSV import into manual accounts. Same external-id
 * scheme as scraping, so importing the same CSV twice adds nothing.
 */
import crypto from 'node:crypto';
import { cmpForm, normalizeMerchant, toAgorot } from '@fintrack/core';
import { audit } from './audit.ts';
import { loadCatalogs } from './catalog.ts';
import type { Actor, AppContext } from './context.ts';
import { UserError } from './ops.ts';

export interface ManualRow {
  date: string;
  amount: number;          // shekels, signed
  description: string;
  memo?: string | null;
  categoryId?: string | null;
  currency?: string;
}

export async function addManualRows(ctx: AppContext, accountId: string, rows: ManualRow[], actor: Actor, source: 'manual' | 'csv'): Promise<{ inserted: string[]; duplicates: number }> {
  const acc = (await ctx.db.query<{ kind: string; currency: string }>('SELECT kind, currency FROM accounts WHERE id=$1 AND user_id=$2', [accountId, ctx.userId])).rows[0];
  if (!acc) throw new UserError('not_found', 'חשבון לא נמצא');
  if (!['wallet', 'manual', 'prepaid', 'savings'].includes(acc.kind)) throw new UserError('not_manual', 'אפשר להוסיף ידנית רק לארנק / חשבון ידני / נטען');
  const lex = (await loadCatalogs(ctx.db, ctx.userId)).lexicon;
  const inserted: string[] = [];
  let duplicates = 0;
  await ctx.db.tx(async (q) => {
    const occ = new Map<string, number>();
    for (const r of rows) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date) || !Number.isFinite(r.amount) || r.amount === 0) throw new UserError('bad_row', `שורה לא תקינה: ${r.date} ${r.amount}`);
      const amount = toAgorot(r.amount);
      const base = `${r.date}|${amount}|${cmpForm(r.description)}|${cmpForm(r.memo)}`;
      const n = occ.get(base) ?? 0;
      occ.set(base, n + 1);
      const ext = `${source}:${crypto.createHash('sha256').update(`${base}|${n}`).digest('hex').slice(0, 24)}`;
      const norm = normalizeMerchant({ merchant: r.description, memo: r.memo }, lex);
      const res = await q.query<{ id: string }>(
        `INSERT INTO transactions(account_id, external_id, txn_date, posted_date, amount, currency, status, posted_at, description_enc, merchant_enc, memo_enc, merchant_signature, brand_signature, signature_enc, category_id, category_source, source)
         VALUES ($1,$2,$3,$3,$4,$5,'posted',now(),$6,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (account_id, external_id) DO NOTHING RETURNING id`,
        [accountId, ext, r.date, amount / 100, (r.currency ?? acc.currency).trim().toUpperCase(), ctx.cipher.encrypt(r.description), ctx.cipher.encrypt(r.memo ?? null),
          ctx.cipher.blindIndex(norm.signature), ctx.cipher.blindIndex(norm.brand), norm.signature ? ctx.cipher.encrypt(norm.signature) : null,
          r.categoryId ?? null, r.categoryId ? 'manual' : 'default', source]);
      if (res.rows[0]) inserted.push(res.rows[0].id);
      else duplicates++;
    }
    await audit(q, ctx.userId, { actor, action: source === 'csv' ? 'csv_import' : 'manual_add', entity: 'account', entityId: accountId, after: { inserted: inserted.length, duplicates } });
  });
  return { inserted, duplicates };
}
