/** Findings & review queue persistence (plan §13). Dedupe keys make every check idempotent. */
import type { Finding } from '@fintrack/core';
import type { Q } from './context.ts';

export async function upsertFinding(q: Q, userId: string, f: Finding, source: 'check' | 'ai', bodyEnc?: string | null): Promise<boolean> {
  const r = await q.query<{ id: string }>(
    `INSERT INTO findings(user_id, check_key, dedupe_key, severity, title, body_enc, txn_ids, data, suggestion, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7::uuid[],$8,$9,$10)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [userId, f.checkKey, f.dedupeKey, f.severity, f.title, bodyEnc ?? null, f.txnIds, JSON.stringify({ ...f.data, body: bodyEnc ? undefined : f.body }), f.suggestion ? JSON.stringify(f.suggestion) : null, source]);
  return !!r.rows[0];
}

export type ReviewKind = 'uncategorized' | 'low_confidence' | 'income_unclassified' | 'link_choice' | 'pending_match' | 'pending_old' | 'duplicate' | 'balance_limit';

export async function openReview(q: Q, userId: string, kind: ReviewKind, txnId: string | null, data: Record<string, unknown>, key?: string): Promise<void> {
  await q.query(
    `INSERT INTO review_items(user_id, kind, dedupe_key, txn_id, data) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (dedupe_key) DO UPDATE SET data = EXCLUDED.data, kind = EXCLUDED.kind WHERE review_items.status = 'open'`,
    [userId, kind, key ?? `classify:${txnId}`, txnId, JSON.stringify(data)]);
}

export async function resolveReview(q: Q, key: string): Promise<void> {
  await q.query(`UPDATE review_items SET status='resolved', resolved_at=now() WHERE dedupe_key=$1 AND status='open'`, [key]);
}
