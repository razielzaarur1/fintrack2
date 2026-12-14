/**
 * Persists the link engine's decisions (plan §8). Auto links only for a single clear candidate;
 * several plausible candidates create a "which one?" review item; rejected pairs are never
 * proposed again. Every link stores its full explanation in `reason`.
 */
import { buildStatements, checkStatement, cmpForm, containsPhrase, matchCardRow, matchFee, matchPrepaidLoad, matchRefund, matchSettlement, matchTransfer, toAgorot, addDays, type LinkPolicy, type LinkProposal, type LinkTxn, type PrepaidLoadRule } from '@fintrack/core';
import type { Settings, TxKind } from '@fintrack/contracts';
import { audit } from './audit.ts';
import type { Catalogs } from './catalog.ts';
import type { AppContext, Q } from './context.ts';
import { upsertFinding } from './findings.ts';

interface TxRow {
  id: string; account_id: string; txn_date: string; posted_date: string | null; amount: string; currency: string; original_currency: string | null;
  tx_kind: TxKind; tx_kind_source: string; status: 'pending' | 'posted' | 'voided'; signature_enc: string | null; brand_signature: string | null; merchant_enc: string | null; memo_enc: string | null;
  installment_total: number | null; category_id: string | null;
}

export async function loadLinkTxns(ctx: AppContext, q: Q, cat: Catalogs, from: string): Promise<LinkTxn[]> {
  const rows = (await q.query<TxRow>(
    `SELECT t.id, t.account_id, t.txn_date, t.posted_date, t.amount, t.currency, t.original_currency, t.tx_kind, t.tx_kind_source, t.status,
            t.signature_enc, t.brand_signature, t.merchant_enc, t.memo_enc, t.installment_total, t.category_id
     FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND t.status <> 'voided' AND (t.txn_date >= $2 OR t.posted_date >= $2)`,
    [ctx.userId, from])).rows;
  return rows.map((r) => {
    const acc = cat.accounts.get(r.account_id);
    return {
      id: r.id, accountId: r.account_id, accountKind: acc?.kind ?? 'checking', institution: acc?.institution ?? null,
      txnDate: r.txn_date, postedDate: r.posted_date, amount: toAgorot(r.amount), currency: r.currency.trim(), originalCurrency: r.original_currency,
      kind: r.tx_kind, status: r.status, signature: r.signature_enc ? ctx.cipher.decrypt(r.signature_enc) : null, brand: r.brand_signature,
      text: cmpForm([ctx.cipher.decrypt(r.merchant_enc), ctx.cipher.decrypt(r.memo_enc)].filter(Boolean).join(' ')),
      categoryId: r.category_id, installmentTotal: r.installment_total,
    };
  });
}

function policy(settings: Settings, type: keyof Settings['links']['auto']): LinkPolicy {
  return { minScore: settings.links.minScore, minRunnerUpGap: settings.links.minRunnerUpGap, mode: settings.links.auto[type] };
}

async function existingDecision(q: Q, type: string, aId: string): Promise<boolean> {
  return ((await q.query('SELECT 1 FROM transaction_links WHERE type=$1 AND a_id=$2 AND status IN (\'confirmed\',\'suggested\') LIMIT 1', [type, aId])).rowCount ?? 0) > 0;
}

async function rejectedPairs(q: Q, type: string, aId: string): Promise<Set<string>> {
  const r = await q.query<{ b_id: string | null; statement_id: string | null }>('SELECT b_id, statement_id FROM transaction_links WHERE type=$1 AND a_id=$2 AND status=\'rejected\'', [type, aId]);
  return new Set(r.rows.map((x) => x.b_id ?? x.statement_id ?? ''));
}

function reasonJson(p: LinkProposal) {
  return { explanation: p.explanation, checks: p.checks, chosen: p.chosen, alternatives: p.alternatives, decision: p.decision };
}

export async function persistProposal(ctx: AppContext, q: Q, p: LinkProposal, statementIds: Map<string, string> = new Map()): Promise<'linked' | 'suggested' | 'review' | 'none'> {
  if (p.decision === 'none') return 'none';
  if (p.decision === 'ambiguous') {
    await q.query(
      `INSERT INTO review_items(user_id, kind, dedupe_key, txn_id, data) VALUES ($1,'link_choice',$2,$3,$4)
       ON CONFLICT (dedupe_key) DO UPDATE SET data = EXCLUDED.data WHERE review_items.status = 'open'`,
      [ctx.userId, `link_choice:${p.type}:${p.aId}`, p.aId, JSON.stringify({ type: p.type, ...reasonJson(p) })]);
    return 'review';
  }
  const status = p.decision === 'auto' ? 'confirmed' : 'suggested';
  // An older suggestion that is now certain is confirmed instead of being proposed twice.
  if (status === 'confirmed' && p.chosen?.bId) {
    const up = await q.query<{ id: string }>(`UPDATE transaction_links SET status='confirmed', decided_at=now(), confidence=$4, reason=$5 WHERE type=$1 AND a_id=$2 AND b_id=$3 AND status='suggested' RETURNING id`,
      [p.type, p.aId, p.chosen.bId, p.chosen.score, JSON.stringify(reasonJson(p))]);
    if (up.rows[0]) {
      await audit(q, ctx.userId, { actor: 'worker', action: 'auto_link', entity: 'link', entityId: up.rows[0].id, before: { status: 'suggested' }, after: { type: p.type, a: p.aId, b: p.chosen.bId } });
      return 'linked';
    }
  }
  const targets = p.chosen!.statementKeys?.length ? p.chosen!.statementKeys.map((k) => ({ b: null as string | null, s: statementIds.get(k) ?? null })) : [{ b: p.chosen!.bId ?? null, s: null as string | null }];
  for (const t of targets) {
    if (!t.b && !t.s) continue;
    const r = await q.query<{ id: string }>(
      `INSERT INTO transaction_links(type, a_id, b_id, statement_id, source, confidence, status, reason, decided_at)
       VALUES ($1,$2,$3,$4,'auto',$5,$6,$7, CASE WHEN $6='confirmed' THEN now() END) ON CONFLICT DO NOTHING RETURNING id`,
      [p.type, p.aId, t.b, t.s, p.chosen!.score, status, JSON.stringify(reasonJson(p))]);
    if (r.rows[0]) await audit(q, ctx.userId, { actor: 'worker', action: status === 'confirmed' ? 'auto_link' : 'suggest_link', entity: 'link', entityId: r.rows[0].id, before: null, after: { type: p.type, a: p.aId, b: t.b, statement: t.s } });
  }
  return status === 'confirmed' ? 'linked' : 'suggested';
}

/** Rebuild card statements (grouped by ACTUAL charge date) for every card account. */
export async function rebuildStatements(ctx: AppContext, q: Q, cat: Catalogs, txns: LinkTxn[]): Promise<Map<string, string>> {
  const funding = new Map([...cat.accounts.values()].map((a) => [a.id, a.fundingAccountId]));
  const statements = buildStatements(txns.filter((t) => t.accountKind === 'credit_card'), funding);
  const ids = new Map<string, string>();
  for (const s of statements) {
    const r = await q.query<{ id: string }>(
      `INSERT INTO card_statements(card_account_id, charge_date, items_total, items_count) VALUES ($1,$2,$3,$4)
       ON CONFLICT (card_account_id, charge_date) DO UPDATE SET items_total=EXCLUDED.items_total, items_count=EXCLUDED.items_count, updated_at=now() RETURNING id`,
      [s.cardAccountId, s.chargeDate, s.itemsTotal / 100, s.txnIds.length]);
    ids.set(s.key, r.rows[0]!.id);
    await q.query('UPDATE transactions SET statement_id=$1 WHERE id = ANY($2::uuid[]) AND statement_id IS DISTINCT FROM $1', [r.rows[0]!.id, s.txnIds]);
  }
  return ids;
}

export interface LinkRunStats { linked: number; suggested: number; review: number; /** Transactions whose kind or links changed and need to be classified again. */ touched: string[] }

/** How far back card bank lines and refunds are paired (a history pull brings a year; other link types look 120 days back). */
const PAIR_DAYS = 800;

export async function runLinking(ctx: AppContext, q: Q, cat: Catalogs, settings: Settings, today: string): Promise<LinkRunStats> {
  const recent = addDays(today, -Math.max(settings.classify.refundLookbackDays, 120));
  const all = await loadLinkTxns(ctx, q, cat, addDays(today, -PAIR_DAYS));
  const txns = all.filter((t) => t.txnDate >= recent || (t.postedDate ?? '') >= recent);
  const stats: LinkRunStats = { linked: 0, suggested: 0, review: 0, touched: [] };
  const count = (r: string) => { if (r === 'linked') stats.linked++; else if (r === 'suggested') stats.suggested++; else if (r === 'review') stats.review++; };
  const statementIds = await rebuildStatements(ctx, q, cat, all);
  const funding = new Map([...cat.accounts.values()].map((a) => [a.id, a.fundingAccountId]));
  const statements = buildStatements(all.filter((t) => t.accountKind === 'credit_card'), funding);
  const institutionNames = new Map<string, string[]>();
  for (const i of (await q.query<{ code: string; name_he: string }>('SELECT code, name_he FROM institutions')).rows) {
    institutionNames.set(i.code, [cmpForm(i.name_he), cmpForm(i.code)]);
  }

  // ── bank lines of the card companies: a whole statement first, otherwise one card row ──
  // Card rows already paid or returned by a bank line (directly, or as part of a statement) are not offered again.
  const takenRows = new Set((await q.query<{ id: string }>(
    `SELECT l.b_id AS id FROM transaction_links l WHERE l.type='settles_statement' AND l.status IN ('confirmed','suggested') AND l.b_id IS NOT NULL
     UNION SELECT t.id FROM transactions t JOIN card_statements s ON s.id = t.statement_id
       JOIN transaction_links l ON l.statement_id = s.id AND l.type='settles_statement' AND l.status IN ('confirmed','suggested')`)).rows.map((r) => r.id));
  const takenStatements = new Set((await q.query<{ id: string }>(`SELECT statement_id AS id FROM transaction_links WHERE type='settles_statement' AND status IN ('confirmed','suggested') AND statement_id IS NOT NULL`)).rows.map((r) => r.id));
  const settleTerms = cat.lexicon.terms.card_settlement ?? [];
  const bankLines = all
    .filter((t) => t.accountKind === 'checking' && (t.kind === 'card_settlement' || (t.amount > 0 && (t.kind === 'income' || t.kind === 'refund') && settleTerms.some((w) => containsPhrase(t.text, w)))))
    .sort((a, b) => a.txnDate.localeCompare(b.txnDate));
  for (const t of bankLines) {
    if (await existingDecision(q, 'settles_statement', t.id)) continue;
    const rej = await rejectedPairs(q, 'settles_statement', t.id);
    const free = statements.filter((s) => { const id = statementIds.get(s.key) ?? ''; return !rej.has(id) && !takenStatements.has(id) && !s.txnIds.some((x) => takenRows.has(x)); });
    let p = matchSettlement(t, free, { policy: policy(settings, 'settles_statement'), businessDays: settings.links.settlementBusinessDays, institutionNames });
    if (p.decision === 'none') {
      p = matchCardRow(t, all.filter((x) => !takenRows.has(x.id) && !rej.has(x.id)), { policy: policy(settings, 'settles_statement'), businessDays: settings.links.settlementBusinessDays, institutionNames, funding });
    }
    // A credit is only taken out of the statistics on certain evidence, so an uncertain one is not even queued as card money.
    const r = await persistProposal(ctx, q, p, statementIds);
    count(r);
    if (r !== 'linked') continue;
    if (p.chosen!.bId) takenRows.add(p.chosen!.bId);
    for (const k of p.chosen!.statementKeys ?? []) {
      const st = statements.find((s) => s.key === k)!;
      takenStatements.add(statementIds.get(k)!);
      for (const x of st.txnIds) takenRows.add(x);
      const share = p.chosen!.statementKeys!.length === 1 ? t.amount : st.itemsTotal;
      await q.query('UPDATE card_statements SET bank_txn_id=$2, bank_amount=$3, difference=$4, status=$5 WHERE id=$1',
        [statementIds.get(k), t.id, share / 100, (Math.abs(share) - Math.abs(st.itemsTotal)) / 100, 'matched']);
      const f = checkStatement(st, { id: t.id, amount: share });
      if (f) await upsertFinding(q, ctx.userId, f, 'check');
    }
    // Money the card company moves is already counted on the card rows – in both directions.
    if (t.kind !== 'card_settlement') {
      const changed = await q.query(`UPDATE transactions SET tx_kind='card_settlement', updated_at=now() WHERE id=$1 AND tx_kind_source='auto'`, [t.id]);
      if (changed.rowCount) { t.kind = 'card_settlement'; stats.touched.push(t.id); }
    }
  }

  // ── refunds ──
  for (const t of all) {
    if (t.kind !== 'refund' || t.amount <= 0) continue;
    if ((await q.query(`SELECT 1 FROM transaction_links WHERE type='refund_of' AND a_id=$1 AND status='confirmed'`, [t.id])).rowCount) continue;
    const rej = await rejectedPairs(q, 'refund_of', t.id);
    // A purchase that another refund already returned in full is not returned twice.
    const returned = new Set((await q.query<{ b_id: string }>(
      `SELECT l.b_id FROM transaction_links l JOIN transactions r ON r.id=l.a_id JOIN transactions p ON p.id=l.b_id WHERE l.type='refund_of' AND l.status='confirmed' AND l.a_id <> $1 GROUP BY l.b_id, p.amount HAVING sum(r.amount) >= -p.amount`, [t.id])).rows.map((x) => x.b_id));
    const p = matchRefund(t, all.filter((x) => !rej.has(x.id) && !returned.has(x.id)), { policy: policy(settings, 'refund_of'), lookbackDays: settings.classify.refundLookbackDays });
    const suggested = (await q.query(`SELECT 1 FROM transaction_links WHERE type='refund_of' AND a_id=$1 AND status='suggested'`, [t.id])).rowCount;
    if (suggested && p.decision !== 'auto') continue;
    const r = await persistProposal(ctx, q, p);
    count(r);
    if (r === 'linked') {
      stats.touched.push(t.id);
      await q.query(`UPDATE review_items SET status='resolved', resolved_at=now() WHERE dedupe_key=$1 AND status='open'`, [`link_choice:refund_of:${t.id}`]);
    }
  }

  for (const t of txns) {
    if ((t.kind === 'income' || t.kind === 'purchase') && ['checking', 'savings', 'wallet'].includes(t.accountKind) && Math.abs(t.amount) >= 10000 && !(await existingDecision(q, 'transfer_pair', t.id)) && t.amount < 0) {
      const transferWords = cat.lexicon.terms.transfer_word ?? [];
      const p = matchTransfer(t, txns, { policy: policy(settings, 'transfer_pair'), days: settings.links.transferDays, transferWords: (x) => transferWords.some((w) => containsPhrase(x.text, w)) });
      const rej = await rejectedPairs(q, 'transfer_pair', t.id);
      if (p.chosen?.bId && rej.has(p.chosen.bId)) continue;
      const r = await persistProposal(ctx, q, p);
      count(r);
      if (r === 'linked') {
        await q.query(`UPDATE transactions SET tx_kind='own_transfer', updated_at=now() WHERE id = ANY($1::uuid[]) AND tx_kind_source='auto'`, [[t.id, p.chosen!.bId]]);
      }
    }
    if (t.kind === 'fee' && !(await existingDecision(q, 'fee_of', t.id))) {
      count(await persistProposal(ctx, q, matchFee(t, txns, { policy: policy(settings, 'fee_of') })));
    }
    if (t.kind === 'prepaid_load' && t.accountKind === 'prepaid' && !(await existingDecision(q, 'prepaid_load_pair', t.id))) {
      const acc = cat.accounts.get(t.accountId)!;
      count(await persistProposal(ctx, q, matchPrepaidLoad(t, txns, { policy: policy(settings, 'prepaid_load_pair'), rule: (acc.prepaidLoadRule as PrepaidLoadRule | null) ?? null, discountPct: acc.prepaidDiscountPct })));
    }
  }
  return stats;
}
