/**
 * Import from the old FinTrack DB (read-only on the old side).
 *   LEGACY_DB_URL=postgres://... node scripts/import-legacy.ts [--dry-run] [--compare]
 * Prints counts only – never transaction text.
 */
import { createPgDb } from '@fintrack/db';
import { compareWithLegacy, createRuntime, importLegacy, processTransactions, rebuildLedger } from '@fintrack/app';

const url = process.env.LEGACY_DB_URL;
if (!url) { process.stderr.write('LEGACY_DB_URL is required\n'); process.exit(1); }
const dryRun = process.argv.includes('--dry-run');
const { ctx } = await createRuntime('api');
const old = createPgDb({ connectionString: url, max: 2, options: '-c default_transaction_read_only=on' });

if (process.argv.includes('--compare')) {
  const months = (await old.query<{ m: string }>(`SELECT DISTINCT to_char(date,'YYYY-MM') AS m FROM transactions ORDER BY 1 DESC LIMIT 12`)).rows.map((r) => r.m).reverse();
  console.table(await compareWithLegacy(ctx, old, months));
} else {
  const rep = await importLegacy(ctx, old, { dryRun });
  console.log(JSON.stringify(rep, null, 2));
  if (!dryRun) {
    await processTransactions(ctx, 'all');
    const l = await rebuildLedger(ctx);
    console.log(`ledger: ${l.entries} rows, problems: ${l.problems.length}`);
  }
}
await old.close();
await ctx.db.close();
