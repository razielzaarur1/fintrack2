/**
 * Passing a screen by hand (a CAPTCHA, a popup before the login). The worker owns the browser and has no way to the
 * owner's phone, so the database is the relay: the worker writes covered pictures, the API serves them to the owner
 * and queues the owner's clicks, the worker plays the clicks. Only while the row is 'waiting'; the picture is
 * deleted when the view ends.
 */
import { audit } from './audit.ts';
import type { AppContext } from './context.ts';
import { UserError } from './ops.ts';
import { enqueue } from './notify.ts';
import { loadSettings } from './settings.ts';

export type HandoffKind = 'captcha' | 'screen';
export type HandoffOutcome = 'moved' | 'done' | 'cancelled' | 'expired' | 'unsafe';

export interface HandoffView {
  size: { width: number; height: number };
  /** A covered picture, or null when the page may no longer be shown (the view then ends). */
  snapshot(): Promise<Buffer | null>;
  /** x and y are fractions of the picture (0–1). */
  click(x: number, y: number): Promise<void>;
  /** The page moved on: the check passed, or the owner clicked something that leaves the page. */
  moved(): boolean;
}

export const HANDOFF_MINUTES = 10;
const FRAME_FRESH_SECONDS = 10;

export async function runHandoff(ctx: AppContext, o: { loginId: string; kind: HandoffKind; view: HandoffView; /** The owner can see the screen now. */ onShown?: () => void; sleep?: (ms: number) => Promise<void> }): Promise<HandoffOutcome> {
  const s = await loadSettings(ctx.db, ctx.userId);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const id = (await ctx.db.query<{ id: string; expires_at: string | Date }>(
    `INSERT INTO scrape_handoffs(user_id, login_id, kind, width, height, expires_at) VALUES ($1,$2,$3,$4,$5, now() + make_interval(mins => $6)) RETURNING id, expires_at`,
    [ctx.userId, o.loginId, o.kind, o.view.size.width, o.view.size.height, HANDOFF_MINUTES])).rows[0]!;
  let outcome: HandoffOutcome = 'expired';
  try {
    // The first picture is ready before the message goes out.
    const first = await o.view.snapshot();
    if (!first) return (outcome = o.view.moved() ? 'moved' : 'unsafe');
    await ctx.db.query(`UPDATE scrape_handoffs SET frame_enc=$2, frame_at=now() WHERE id=$1`, [id.id, ctx.cipher.encrypt(first.toString('base64'))]);
    await enqueue(ctx.db, ctx.userId, s, {
      type: 'scrape_handoff', dedupeKey: `handoff:${id.id}`, title: 'נדרש אישור ידני בסריקה', body: '', critical: true,
      ref: { loginId: o.loginId, handoffId: id.id }, facts: { kind: o.kind, until: new Date(id.expires_at).toISOString() },
    }, ctx.now());
    o.onShown?.();
    const end = new Date(id.expires_at).getTime();
    while (Date.now() < end) {
      if (o.view.moved()) return (outcome = 'moved');
      const row = await ctx.db.tx(async (q) => {
        const r = (await q.query<{ status: string; clicks: { x: number; y: number }[] }>('SELECT status, clicks FROM scrape_handoffs WHERE id=$1 FOR UPDATE', [id.id])).rows[0]!;
        if (r.clicks.length) await q.query(`UPDATE scrape_handoffs SET clicks='[]' WHERE id=$1`, [id.id]);
        return r;
      });
      if (row.status === 'done' || row.status === 'cancelled') return (outcome = row.status);
      for (const c of row.clicks.slice(0, 5)) {
        await o.view.click(Number(c.x), Number(c.y));
        if (o.view.moved()) return (outcome = 'moved');
      }
      if (row.clicks.length) await sleep(400); // let the page react before the next picture
      const shot = await o.view.snapshot();
      if (!shot) return (outcome = o.view.moved() ? 'moved' : 'unsafe');
      await ctx.db.query(`UPDATE scrape_handoffs SET frame_enc=$2, frame_at=now() WHERE id=$1 AND status='waiting'`, [id.id, ctx.cipher.encrypt(shot.toString('base64'))]);
      await sleep(700);
    }
    return outcome;
  } finally {
    await ctx.db.query(`UPDATE scrape_handoffs SET status = CASE WHEN status IN ('done','cancelled') THEN status ELSE $2 END, frame_enc=NULL, clicks='[]', finished_at=now() WHERE id=$1`, [id.id, outcome]);
    await audit(ctx.db, ctx.userId, { actor: 'worker', action: 'scrape_handoff', entity: 'login', entityId: o.loginId, after: { kind: o.kind, outcome } });
  }
}

/** A restart ends every live view (its browser is gone). */
export async function closeOpenHandoffs(ctx: AppContext): Promise<number> {
  return (await ctx.db.query(`UPDATE scrape_handoffs SET status='expired', frame_enc=NULL, clicks='[]', finished_at=now() WHERE status='waiting'`)).rowCount ?? 0;
}

// ── API side ────────────────────────────────────────────────────────────────

export interface HandoffState { id: string; kind: HandoffKind; status: string; login: string; expiresAt: string; width: number; height: number; frame: string | null }

export async function handoffState(ctx: AppContext, id: string): Promise<HandoffState> {
  const r = (await ctx.db.query<{ id: string; kind: HandoffKind; status: string; login: string; expires_at: string | Date; width: number; height: number; frame_enc: string | null; fresh: boolean }>(
    `SELECT h.id, h.kind, h.status, l.display_name AS login, h.expires_at, h.width, h.height, h.frame_enc, h.frame_at > now() - make_interval(secs => $3) AS fresh
     FROM scrape_handoffs h JOIN account_logins l ON l.id = h.login_id WHERE h.id=$1 AND h.user_id=$2`, [id, ctx.userId, FRAME_FRESH_SECONDS])).rows[0];
  if (!r) throw new UserError('not_found', 'האימות לא נמצא');
  const live = r.status === 'waiting' && new Date(r.expires_at).getTime() > Date.now();
  return { id: r.id, kind: r.kind, status: live ? 'waiting' : r.status === 'waiting' ? 'expired' : r.status, login: r.login, expiresAt: new Date(r.expires_at).toISOString(),
    width: r.width, height: r.height, frame: live && r.fresh && r.frame_enc ? ctx.cipher.decrypt(r.frame_enc) : null };
}

export async function waitingHandoffs(ctx: AppContext): Promise<{ id: string; kind: HandoffKind; login: string }[]> {
  return (await ctx.db.query<{ id: string; kind: HandoffKind; login: string }>(
    `SELECT h.id, h.kind, l.display_name AS login FROM scrape_handoffs h JOIN account_logins l ON l.id = h.login_id
     WHERE h.user_id=$1 AND h.status='waiting' AND h.expires_at > now() ORDER BY h.created_at DESC`, [ctx.userId])).rows;
}

export async function handoffClick(ctx: AppContext, id: string, x: number, y: number): Promise<void> {
  if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) throw new UserError('validation', 'נקודה מחוץ לתמונה');
  const r = await ctx.db.query(`UPDATE scrape_handoffs SET clicks = clicks || $3::jsonb WHERE id=$1 AND user_id=$2 AND status='waiting' AND expires_at > now() AND jsonb_array_length(clicks) < 10`,
    [id, ctx.userId, JSON.stringify([{ x, y }])]);
  if (!r.rowCount) throw new UserError('handoff_closed', 'החיבור כבר נסגר');
}

export async function handoffFinish(ctx: AppContext, id: string, action: 'done' | 'cancelled'): Promise<void> {
  await ctx.db.query(`UPDATE scrape_handoffs SET status=$3 WHERE id=$1 AND user_id=$2 AND status='waiting'`, [id, ctx.userId, action]);
  await audit(ctx.db, ctx.userId, { actor: 'web', action: `scrape_handoff_${action}`, entity: 'scrape_handoff', entityId: id });
}
