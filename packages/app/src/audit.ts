/** Audit log + change batches (undo). Every write in the system goes through here. */
import type { Actor, AppContext, Q } from './context.ts';

export interface AuditEntry {
  actor: Actor;
  actorRef?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  batchId?: string | null;
}

export async function audit(q: Q, userId: string, e: AuditEntry): Promise<void> {
  const [actor, member] = e.actor.split(':');
  await q.query(
    `INSERT INTO audit_log(user_id, actor, actor_ref, action, entity, entity_id, before, after, batch_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [userId, actor, e.actorRef ?? member ?? null, e.action, e.entity, e.entityId ?? null, e.before === undefined ? null : JSON.stringify(e.before), e.after === undefined ? null : JSON.stringify(e.after), e.batchId ?? null],
  );
}

export async function startBatch(q: Q, userId: string, kind: string, description: string): Promise<string> {
  return (await q.query<{ id: string }>('INSERT INTO change_batches(user_id, kind, description) VALUES ($1,$2,$3) RETURNING id', [userId, kind, description])).rows[0]!.id;
}

/** Columns of `transactions` that undo is allowed to restore. */
const UNDOABLE_TX_COLUMNS = new Set([
  'category_id', 'category_source', 'category_confidence', 'classification_trace_id', 'is_reviewed', 'is_flagged',
  'is_excluded', 'excluded_reason', 'tx_kind', 'tx_kind_source', 'trip_id', 'effective_date', 'status', 'voided_at',
  'void_reason', 'amount', 'is_manual_amount', 'user_description_enc',
]);

/**
 * Undo a whole batch (e.g. a reclassification run) or one audit entry. Restores the `before`
 * snapshot of the touched rows and refuses rows that were changed again afterwards.
 */
export async function undoAudit(ctx: AppContext, filter: { batchId?: string; auditId?: number }, actor: Actor): Promise<{ restored: number; skipped: string[] }> {
  return ctx.db.tx(async (q) => {
    const rows = (await q.query<{ id: number; entity: string; entity_id: string; before: Record<string, unknown> | null }>(
      filter.batchId
        ? 'SELECT id, entity, entity_id, before FROM audit_log WHERE batch_id=$1 AND user_id=$2 AND undone_at IS NULL ORDER BY id DESC'
        : 'SELECT id, entity, entity_id, before FROM audit_log WHERE id=$1 AND user_id=$2 AND undone_at IS NULL',
      [filter.batchId ?? filter.auditId, ctx.userId],
    )).rows;
    let restored = 0;
    const skipped: string[] = [];
    for (const r of rows) {
      if (r.entity === 'transaction' && r.before) {
        const later = await q.query(
          'SELECT 1 FROM audit_log WHERE entity=$1 AND entity_id=$2 AND id > $3 AND undone_at IS NULL AND ($4::uuid IS NULL OR batch_id IS DISTINCT FROM $4::uuid) LIMIT 1',
          ['transaction', r.entity_id, r.id, filter.batchId ?? null],
        );
        if (later.rowCount) { skipped.push(`${r.entity_id}: שונתה שוב אחרי הפעולה`); continue; }
        const cols = Object.keys(r.before).filter((c) => UNDOABLE_TX_COLUMNS.has(c));
        if (!cols.length) continue;
        await q.query(
          `UPDATE transactions SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
          [r.entity_id, ...cols.map((c) => r.before![c])],
        );
        restored++;
      } else if (r.entity === 'link') {
        // A link created by the action is marked rejected (kept for history); an updated link gets its old status back.
        const status = r.before && typeof r.before.status === 'string' ? r.before.status : 'rejected';
        await q.query('UPDATE transaction_links SET status=$2, decided_at=now() WHERE id=$1', [r.entity_id, status]);
        restored++;
      }
      await q.query('UPDATE audit_log SET undone_at = now() WHERE id=$1', [r.id]);
    }
    if (filter.batchId) await q.query('UPDATE change_batches SET undone_at = now() WHERE id=$1', [filter.batchId]);
    await audit(q, ctx.userId, { actor, action: 'undo', entity: filter.batchId ? 'batch' : 'audit', entityId: String(filter.batchId ?? filter.auditId), after: { restored, skipped } });
    return { restored, skipped };
  });
}
