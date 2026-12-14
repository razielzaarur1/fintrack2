/**
 * Worker: the only process that can open bank credentials (RSA private key). Runs scraping and
 * offline scheduled jobs. It has no browser and no way out: the scrape itself runs in the scraper sandbox
 * (sandbox-main.ts), which gets one login's details at a time and reaches only the banks.
 */
import { readKey, openCredentials } from '@fintrack/crypto';
import {
  autoVoidStalePending, computeForecast, createRuntime, detectAndStoreRecurring,
  dueLogins, loadSettings, markInterruptedRuns, monitorAndAlert, rebuildLedger, runChecks, runDueJobs, scrapeLogin, scrapeRequested, type Job,
} from '@fintrack/app';
import { createRemoteDriver } from './remote-driver.ts';

const { ctx } = await createRuntime('worker');
const privatePem = readKey('creds_private.pem', { required: true })!;
const driver = createRemoteDriver({ host: process.env.SCRAPER_HOST ?? 'scraper', port: Number(process.env.SCRAPER_PORT ?? 4500) });
// The profiles live in the sandbox; it names each one by the login id.
const profileRoot = '/data/profiles';

const jobs: Job[] = [
  { name: 'checks.daily', schedule: 'daily:07:30', run: (c) => runChecks(c) },
  {
    name: 'planning.daily', schedule: 'daily:08:30',
    run: async (c) => ({ alerts: await monitorAndAlert(c), recurring: await detectAndStoreRecurring(c), forecast: (await computeForecast(c, { alert: true })).length }),
  },
  { name: 'pending.autovoid', schedule: 'daily:05:00', run: (c) => autoVoidStalePending(c) },
  { name: 'ledger.nightly', schedule: 'daily:04:00', run: (c) => rebuildLedger(c) },
];

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

await markInterruptedRuns(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'could not close interrupted runs'));
ctx.log.info({}, 'worker started');
while (!stopping) {
  try {
    await runDueJobs(ctx, jobs);
    for (const login of await dueLogins(ctx)) {
      if (stopping) break;
      ctx.log.info({ login: login.id }, 'scrape started');
      const out = await scrapeLogin(ctx, login, driver, (sealed) => openCredentials(privatePem, sealed), profileRoot);
      // On failure log a short reason (long digit runs masked – no account/card numbers in logs).
      const reason = out.result === 'ok' ? undefined : String(out.message ?? '').replace(/\d{4,}/g, '****').split('\n')[0]!.slice(0, 200);
      ctx.log.info({ login: login.id, result: out.result, new: out.newCount, updated: out.updatedCount, reason }, 'scrape finished');
    }
  } catch (e) {
    ctx.log.error({ err: (e as Error).message }, 'worker tick failed');
  }
  // A full round once a minute; "scan now" starts within seconds.
  for (let i = 0; i < 30 && !stopping; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    if (await scrapeRequested(ctx).catch(() => false)) break;
  }
}
await ctx.db.close();
