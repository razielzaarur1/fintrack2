/**
 * API entry: runs migrations, then two listeners:
 *   - API on API_PORT (reached only through nginx bound to the Tailscale interface)
 *   - TMA on TMA_PORT (the only externally published service, Telegram-authenticated)
 */
import { readKey, setupToken } from '@fintrack/crypto';
import { aiJobs, createRuntime, dispatchNotifications, refreshExchangeRates, matchAndAskReceipts, newestWaiting, queueMemberAlerts, queueMissedTransactionNotices, runAiReview, reviewDuplicates, runDueJobs, sendMemberTransactions, telegramCall, telegramTarget, type Job } from '@fintrack/app';
import { buildServer, setupRequired } from './server.ts';
import { httpLinkReader } from './link-reader.ts';
import { buildTmaServer } from './tma.ts';
import { pushSender } from './push.ts';
import type { ApiDeps } from './deps.ts';

const { ctx, readonlyDb } = await createRuntime('api', { runMigrations: true });

// Idempotent data repair: one installment plan per purchase (older ingests opened one per monthly payment).
try {
  const { regroupInstallmentPlans, rebuildLedger } = await import('@fintrack/app');
  const r = await regroupInstallmentPlans(ctx);
  if (r.merged) { ctx.log.info({ merged: r.merged }, 'installment plans regrouped'); await rebuildLedger(ctx); }
} catch (e) { ctx.log.warn({ err: (e as Error).message }, 'installment regroup failed'); }

// Idempotent: pair what is already stored (card bank lines and full refunds). Every link can be disconnected.
try {
  const { processTransactions, rebuildLedger } = await import('@fintrack/app');
  const r = await processTransactions(ctx, [], 'system');
  if (r.links.linked) { ctx.log.info({ linked: r.links.linked, reclassified: r.changed }, 'stored transactions linked'); await rebuildLedger(ctx); }
} catch (e) { ctx.log.warn({ err: (e as Error).message }, 'linking stored transactions failed'); }

await (await import('@fintrack/app')).markInterruptedScan(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'scan status repair failed'));

// Built-in charts whose formula was corrected; the additional users' site only reads them.
await (await import('@fintrack/app')).ensureSystemWidgets(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'updating the built-in charts failed'));

const push = await pushSender(ctx);
const deps: ApiDeps = {
  ctx,
  push,
  readonly: readonlyDb ?? ctx.db,
  credsPublicPem: readKey('creds_public.pem', { required: true })!,
  // Own secrets for the bot and the watchdog. A key tree sealed before they existed has only the shared one.
  serviceToken: readKey('bot_service_token', { required: false }) ?? readKey('service_token', { required: true }),
  watchdogToken: readKey('watchdog_service_token', { required: false }) ?? readKey('service_token', { required: true }),
  setupToken: setupToken(readKey('data_key', { required: true })!),
  uploadsDir: process.env.UPLOADS_DIR ?? '/data/uploads',
  readLink: process.env.LINK_READER_URL ? httpLinkReader(process.env.LINK_READER_URL) : undefined,
  linksSubnet: process.env.LINKS_SUBNET ?? null,
  secureCookies: process.env.INSECURE_COOKIES !== '1',
  sendTelegram: async (text) => {
    const t = await telegramTarget(ctx);
    if (!t) return false;
    await telegramCall(t.token, 'sendMessage', { chat_id: t.chatId, text, parse_mode: 'HTML' });
    return true;
  },
};
if (!readonlyDb) ctx.log.warn({}, 'no read-only DB role configured – FinQL uses the app connection');

const api = await buildServer(deps);
await api.listen({ host: '0.0.0.0', port: Number(process.env.API_PORT ?? 4000) });
// Until the first-run wizard is done it opens only from this link, so nobody else on the network can take the new install.
// Printed only to this service's log (on the server) and only while the wizard is open.
if (await setupRequired(deps).catch(() => false)) {
  const base = process.env.PUBLIC_WEB_URL ?? 'https://<this server>';
  process.stdout.write(`\n=== FinTrack first-run setup: open ${base}/#setup=${deps.setupToken} ===\n\n`);
}
const tma = await buildTmaServer(deps, process.env.TMA_STATIC_DIR ?? null);
await tma.listen({ host: '0.0.0.0', port: Number(process.env.TMA_PORT ?? 4100) });
ctx.log.info({}, 'api + tma listening');

// The API has internet access, so it sends the messages, fetches exchange rates and asks Gemini. The worker reaches banks only.
const outboundJobs: Job[] = [
  // Every few hours, so that newly scraped or imported foreign transactions do not wait a day for their rate.
  { name: 'fx.fetch', schedule: 'every:360', run: () => refreshExchangeRates(ctx) },
  ...aiJobs,
];
void refreshExchangeRates(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'exchange rates failed at start'));
const send = async () => {
  // Before the messages go out: a "new transaction" message says when its receipt is already here.
  await matchAndAskReceipts(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'matching receipts failed'));
  await queueMissedTransactionNotices(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'queueing missed transaction messages failed'));
  await queueMemberAlerts(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'queueing alerts about the additional user failed'));
  // On its own: their chat and the owner's do not wait for each other.
  void sendMemberTransactions(ctx, push).catch((e: Error) => ctx.log.warn({ err: e.message }, 'messages to the additional user failed'));
  await dispatchNotifications(ctx, push);
};
// Every two seconds: something new is sent at once. Every half minute: everything, also what waits for its time.
let busy = false;
let working = false;
let seen = 0;
let lastRound = 0;
const tick = async () => {
  if (busy) return;
  busy = true;
  try {
    const newest = await newestWaiting(ctx);
    const round = Date.now() - lastRound >= 30_000;
    if (!round && newest <= seen) return;
    seen = Math.max(seen, newest);
    if (round) {
      lastRound = Date.now();
      // On its own: a slow answer from Gemini must not hold back the notifications.
      void runAiReview(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'ai review failed'));
      void reviewDuplicates(ctx).catch((e: Error) => ctx.log.warn({ err: e.message }, 'duplicate check failed'));
    }
    await send();
    if (round && !working) {
      // On its own, one round at a time: the AI audit takes minutes.
      working = true;
      void runDueJobs(ctx, outboundJobs).catch((e: Error) => ctx.log.error({ err: e.message }, 'outbound jobs failed')).finally(() => { working = false; });
    }
  } catch (e) {
    ctx.log.error({ err: (e as Error).message }, 'outbound tick failed');
  } finally {
    busy = false;
  }
};
const timer = setInterval(() => void tick(), 2_000);
void tick();

const stop = async () => { clearInterval(timer); await api.close(); await tma.close(); await ctx.db.close(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
