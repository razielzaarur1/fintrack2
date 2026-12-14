/**
 * The way back when the owner lost the Telegram account or bot that confirmation codes go to.
 * Changing the bot or the owner from the site needs a code from the bot in use, so this runs on the server itself
 * (whoever runs it already controls the server). It only unbinds the owner's Telegram account: the bot token stays,
 * and Settings → Telegram can then bind an account ("identify me") or set a new bot without a code.
 *
 *   docker compose -p ft2 exec api /nodejs/bin/node scripts/reset-telegram.ts
 */
import { audit, createRuntime } from '@fintrack/app';

const { ctx, db, readonlyDb } = await createRuntime('api');
const r = await ctx.db.query('DELETE FROM telegram_identity WHERE user_id=$1', [ctx.userId]);
await audit(ctx.db, ctx.userId, { actor: 'system', action: 'telegram_reset', entity: 'telegram', after: { removed: r.rowCount ?? 0 } });
process.stdout.write(r.rowCount ? 'Telegram owner unbound. Bind it again in Settings → Telegram.\n' : 'No Telegram owner was bound.\n');
await readonlyDb?.close();
await db.close();
