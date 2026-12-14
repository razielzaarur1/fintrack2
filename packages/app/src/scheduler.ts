/**
 * One in-process scheduler (replaces Ofelia + the old in-app scheduler). Each job records its
 * runs in job_runs; "daily at HH:MM" jobs run once per local day after that time.
 */
import { financialMonthKey, todayIn } from '@fintrack/core';
import type { AppContext } from './context.ts';
import { loadSettings } from './settings.ts';

export interface Job {
  name: string;
  /** 'every:<minutes>' | 'daily:HH:MM' | 'everyDays:<n>@HH:MM' | 'monthly:<offsetDays>@HH:MM' (offset from financial month start) */
  schedule: string | ((ctx: AppContext) => Promise<string>);
  run: (ctx: AppContext) => Promise<unknown>;
  /** A failure counts as a run: the next try is at the next scheduled time, not at the next tick. */
  failureCounts?: boolean;
}

async function lastRun(ctx: AppContext, job: Job): Promise<Date | null> {
  const statuses = job.failureCounts ? ['ok', 'error'] : ['ok'];
  const r = (await ctx.db.query<{ started_at: string }>(`SELECT started_at FROM job_runs WHERE job=$1 AND status = ANY($2::text[]) ORDER BY started_at DESC LIMIT 1`, [job.name, statuses])).rows[0];
  return r ? new Date(r.started_at) : null;
}

function localParts(tz: string, d: Date): { date: string; hm: string } {
  return { date: todayIn(tz, d), hm: new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(d) };
}

export async function isDue(ctx: AppContext, schedule: string, last: Date | null): Promise<boolean> {
  const s = await loadSettings(ctx.db, ctx.userId);
  const tz = s.general.timezone;
  const now = ctx.now();
  const [kind, rest] = schedule.split(/:(.*)/s) as [string, string];
  if (kind === 'every') return !last || now.getTime() - last.getTime() >= Number(rest) * 60_000;
  const [spec, at] = rest.includes('@') ? rest.split('@') as [string, string] : ['', rest];
  const nowL = localParts(tz, now);
  if (nowL.hm < at) return false;
  const lastL = last ? localParts(tz, last) : null;
  if (kind === 'daily') return !lastL || lastL.date < nowL.date;
  if (kind === 'everyDays') return !last || now.getTime() - last.getTime() >= Number(spec) * 86400_000 - 3600_000;
  if (kind === 'monthly') {
    const startDay = s.general.monthStartDay;
    const curMonth = financialMonthKey(nowL.date, startDay);
    const target = Number(nowL.date.slice(8, 10)) >= Math.min(28, startDay + Number(spec));
    const lastMonth = lastL ? financialMonthKey(lastL.date, startDay) : null;
    return target && lastMonth !== curMonth;
  }
  return false;
}

export async function runDueJobs(ctx: AppContext, jobs: Job[]): Promise<string[]> {
  const ran: string[] = [];
  for (const j of jobs) {
    const schedule = typeof j.schedule === 'function' ? await j.schedule(ctx) : j.schedule;
    if (!(await isDue(ctx, schedule, await lastRun(ctx, j)))) continue;
    const id = (await ctx.db.query<{ id: number }>('INSERT INTO job_runs(job) VALUES ($1) RETURNING id', [j.name])).rows[0]!.id;
    try {
      const details = await j.run(ctx);
      await ctx.db.query(`UPDATE job_runs SET finished_at=now(), status='ok', details=$2 WHERE id=$1`, [id, JSON.stringify(details ?? null)]);
      ran.push(j.name);
    } catch (e) {
      await ctx.db.query(`UPDATE job_runs SET finished_at=now(), status='error', details=$2 WHERE id=$1`, [id, JSON.stringify({ error: (e as Error).message })]);
      ctx.log.error({ job: j.name, err: (e as Error).message }, 'job failed');
    }
  }
  return ran;
}

/** Auto-void pending rows that never posted (undoable through the audit log). */
export async function autoVoidStalePending(ctx: AppContext): Promise<number> {
  const s = await loadSettings(ctx.db, ctx.userId);
  if (!s.ingest.pendingAutoVoidDays) return 0;
  const rows = (await ctx.db.query<{ id: string }>(
    `SELECT t.id FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.user_id=$1 AND t.status='pending' AND COALESCE(t.pending_since, t.created_at) < now() - ($2 || ' days')::interval`,
    [ctx.userId, String(s.ingest.pendingAutoVoidDays)])).rows;
  for (const r of rows) {
    await ctx.db.query(`UPDATE transactions SET status='voided', voided_at=now(), void_reason='pending_never_posted' WHERE id=$1`, [r.id]);
    await ctx.db.query(`INSERT INTO audit_log(user_id, actor, action, entity, entity_id, before, after) VALUES ($1,'worker','auto_void','transaction',$2,$3,$4)`,
      [ctx.userId, r.id, JSON.stringify({ status: 'pending', voided_at: null, void_reason: null }), JSON.stringify({ status: 'voided' })]);
  }
  return rows.length;
}
