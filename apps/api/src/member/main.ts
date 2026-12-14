/** The additional user's site, API side. Own container, own database user, no internet access (see server.ts). */
import { createRuntime } from '@fintrack/app';
import { buildMemberServer } from './server.ts';
import { loadCountries } from './visitor.ts';

loadCountries();
const { ctx, readonlyDb } = await createRuntime('member');
const app = await buildMemberServer({
  ctx, readonly: readonlyDb!, uploadsDir: process.env.UPLOADS_DIR ?? '/data/uploads', secureCookies: true,
  // Nothing here seals credentials, answers other services or writes to Telegram.
  credsPublicPem: '', serviceToken: null, sendTelegram: async () => false,
});
await app.listen({ host: '0.0.0.0', port: Number(process.env.MEMBER_PORT ?? 4400) });
ctx.log.info({}, 'additional user site listening');

const stop = async () => { await app.close(); await readonlyDb!.close(); await ctx.db.close(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
