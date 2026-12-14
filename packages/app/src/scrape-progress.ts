/**
 * What a scrape is doing right now, step by step, saved as it happens so the accounts screen can follow it.
 * Details are counts and fixed sentences only – never names, amounts, credentials or page text.
 */
import type { AppContext } from './context.ts';
import { closeOpenHandoffs } from './handoff.ts';

export type ScrapeStepKey = 'credentials' | 'browser' | 'login_page' | 'login' | 'fetch' | 'save' | 'classify' | 'ai' | 'ledger' | 'planning' | 'checks' | 'notify';
export interface ScrapeStep { key: ScrapeStepKey; status: 'running' | 'done' | 'failed' | 'skipped'; at: string; ms?: number; detail?: string }

export interface StepReporter {
  /** Begins a step; the one that was running is done. */
  start(key: ScrapeStepKey): void;
  done(key: ScrapeStepKey, detail?: string): void;
  skip(key: ScrapeStepKey, detail: string): void;
}

export class RunProgress implements StepReporter {
  private readonly steps: ScrapeStep[] = [];
  private saving: Promise<unknown> = Promise.resolve();
  private readonly ctx: AppContext;
  private readonly runId: number;
  constructor(ctx: AppContext, runId: number) { this.ctx = ctx; this.runId = runId; }

  private end(step: ScrapeStep, status: ScrapeStep['status'], detail?: string): void {
    step.status = status;
    step.ms = Math.max(0, Date.now() - Date.parse(step.at));
    if (detail) step.detail = detail;
  }
  private running(): ScrapeStep | undefined { return this.steps.find((s) => s.status === 'running'); }
  private save(): void {
    const snapshot = JSON.stringify(this.steps);
    // In order, and never able to break the scrape itself.
    this.saving = this.saving.then(() => this.ctx.db.query('UPDATE scrape_runs SET steps=$2::jsonb WHERE id=$1', [this.runId, snapshot]))
      .catch((e: Error) => this.ctx.log.warn({ err: e.message }, 'scrape progress not saved'));
  }

  start(key: ScrapeStepKey): void {
    const now = this.running();
    if (this.steps.some((s) => s.key === key)) return; // the library announces some stages twice
    if (now) this.end(now, 'done');
    this.steps.push({ key, status: 'running', at: new Date().toISOString() });
    this.save();
  }
  done(key: ScrapeStepKey, detail?: string): void {
    const s = this.steps.find((x) => x.key === key);
    if (!s) return;
    if (s.status === 'running') this.end(s, 'done', detail);
    else if (detail) s.detail = detail;
    this.save();
  }
  skip(key: ScrapeStepKey, detail: string): void {
    const s = this.steps.find((x) => x.key === key);
    if (s) this.end(s, 'skipped', detail);
    else this.steps.push({ key, status: 'skipped', at: new Date().toISOString(), detail });
    this.save();
  }
  /** The step in progress now. */
  current(): ScrapeStepKey | null { return this.running()?.key ?? null; }
  /** The step that was running is where it stopped. */
  fail(detail: string): void {
    const s = this.running();
    if (s) this.end(s, 'failed', detail);
    this.save();
  }
  flush(): Promise<unknown> { return this.saving; }
}

/** A restart kills a running scrape. Say so; otherwise it shows "scanning now" forever and blocks "scan now". */
export async function markInterruptedRuns(ctx: AppContext): Promise<number> {
  await closeOpenHandoffs(ctx);
  const open = (await ctx.db.query<{ id: number; steps: ScrapeStep[] }>('SELECT id, steps FROM scrape_runs WHERE finished_at IS NULL')).rows;
  for (const r of open) {
    const steps = (r.steps ?? []).map((s) => (s.status === 'running' ? { ...s, status: 'failed', detail: 'נקטע: השרת הופעל מחדש' } : s));
    await ctx.db.query(`UPDATE scrape_runs SET finished_at=now(), result='error', steps=$2::jsonb, error_enc=$3 WHERE id=$1`,
      [r.id, JSON.stringify(steps), ctx.cipher.encrypt('הסריקה נקטעה כי השרת הופעל מחדש')]);
  }
  return open.length;
}
