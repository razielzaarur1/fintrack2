/** Typed settings with PATCH-merge, validation and history (plan §18). */
import { defaultSettings, mergeSettings, Settings, SETTINGS_GROUPS, type SettingsPatch } from '@fintrack/contracts';
import type { Actor, AppContext, Q } from './context.ts';

export async function loadSettings(q: Q, userId: string): Promise<Settings> {
  const rows = (await q.query<{ grp: string; value: unknown }>('SELECT grp, value FROM settings WHERE user_id=$1', [userId])).rows;
  const raw: Record<string, unknown> = {};
  for (const r of rows) raw[r.grp] = r.value;
  const parsed = Settings.safeParse(raw);
  return parsed.success ? parsed.data : mergeSettings(defaultSettings(), raw as SettingsPatch);
}

export async function patchSettings(ctx: AppContext, patch: SettingsPatch, actor: Actor): Promise<Settings> {
  return ctx.db.tx(async (q) => {
    const before = await loadSettings(q, ctx.userId);
    const after = mergeSettings(before, patch); // throws on invalid values
    for (const g of SETTINGS_GROUPS) {
      const b = JSON.stringify(before[g]);
      const a = JSON.stringify(after[g]);
      if (a === b) continue;
      await q.query(
        `INSERT INTO settings(user_id, grp, value, updated_at) VALUES ($1,$2,$3, now())
         ON CONFLICT (user_id, grp) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [ctx.userId, g, a],
      );
      await q.query('INSERT INTO settings_history(user_id, grp, before, after, actor) VALUES ($1,$2,$3,$4,$5)', [ctx.userId, g, b, a, actor]);
    }
    return after;
  });
}

/** Restore one group to the value it had before a given history entry. */
export async function revertSettings(ctx: AppContext, historyId: number, actor: Actor): Promise<Settings> {
  const h = (await ctx.db.query<{ grp: string; before: unknown }>('SELECT grp, before FROM settings_history WHERE id=$1 AND user_id=$2', [historyId, ctx.userId])).rows[0];
  if (!h) throw new Error('history entry not found');
  return patchSettings(ctx, { [h.grp]: h.before ?? null } as SettingsPatch, actor);
}
