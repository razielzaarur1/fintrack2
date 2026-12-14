/**
 * API server (Tailscale only). Every route except /health and the first-run setup requires a
 * paired device. Internal routes accept the service token (bot). TMA routes live in tma.ts and
 * are served by a separate listener on the external port.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { safeEqual } from '@fintrack/crypto';
import { getSecret, verifyDevice } from '@fintrack/app';
import type { ApiDeps } from './deps.ts';
import { refuseLinksNetwork } from './links-guard.ts';
import { setupRoutes } from './routes/setup.ts';
import { authRoutes } from './routes/auth.ts';
import { settingsRoutes } from './routes/settings.ts';
import { accountRoutes } from './routes/accounts.ts';
import { transactionRoutes } from './routes/transactions.ts';
import { categoryRoutes } from './routes/categories.ts';
import { reviewRoutes } from './routes/review.ts';
import { statsRoutes } from './routes/stats.ts';
import { planningRoutes } from './routes/planning.ts';
import { systemRoutes } from './routes/system.ts';
import { receiptRoutes } from './routes/receipts.ts';
import { internalRoutes } from './routes/internal.ts';
import { memberRoutes } from './routes/members.ts';
import { mcpGatewayRoutes } from './routes/mcp-gateway.ts';

declare module 'fastify' {
  interface FastifyRequest {
    deviceId?: string;
    isService?: boolean;
  }
}

export const DEVICE_COOKIE = 'ft_dev';

export async function setupRequired(deps: ApiDeps): Promise<boolean> {
  if (await getSecret(deps.ctx, 'setup_completed')) return false;
  const d = await deps.ctx.db.query('SELECT 1 FROM devices WHERE revoked_at IS NULL LIMIT 1');
  return !d.rowCount;
}

function deviceToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Device ')) return auth.slice(7).trim();
  return (req.cookies as Record<string, string | undefined>)[DEVICE_COOKIE] ?? null;
}

export async function buildServer(deps: ApiDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-service-token"]'] }, trustProxy: true, bodyLimit: 2 * 1024 * 1024 });
  refuseLinksNetwork(app, deps.linksSubnet);
  await app.register(cookie);
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute', keyGenerator: (req) => req.ip });

  app.get('/health', async () => ({ ok: true }));

  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0]!;
    if (url === '/health') return;
    if (url.startsWith('/api/setup')) return; // setup routes check setupRequired() themselves
    if (url === '/api/auth/pair' || url === '/api/auth/status') return;
    if (url === '/api/mcp/tools' || url === '/api/mcp/call') return; // MCP gateway authenticates with MCP tokens (exact paths only)
    if (url === '/api/alert/claude') return; // authenticated by the alert-only token inside the route
    if (url.startsWith('/api/internal/')) {
      // Each caller has its own secret, and each secret opens only that caller's routes.
      const tok = req.headers['x-service-token'];
      const is = (secret: string | null | undefined) => !!secret && typeof tok === 'string' && safeEqual(tok, secret);
      const watchdogRoute = url === '/api/internal/watchdog';
      if (watchdogRoute ? is(deps.watchdogToken ?? deps.serviceToken) : is(deps.serviceToken)) { req.isService = true; return; }
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (await setupRequired(deps)) return reply.code(503).send({ error: 'setup_required' });
    const dev = await verifyDevice(deps.ctx, deviceToken(req));
    if (!dev) return reply.code(401).send({ error: 'unauthorized', message: 'המכשיר לא מחובר – חבר אותו עם קוד מהבוט' });
    req.deviceId = dev;
  });

  await app.register(async (r) => setupRoutes(r, deps));
  await app.register(async (r) => authRoutes(r, deps));
  await app.register(async (r) => settingsRoutes(r, deps));
  await app.register(async (r) => accountRoutes(r, deps));
  await app.register(async (r) => transactionRoutes(r, deps));
  await app.register(async (r) => categoryRoutes(r, deps));
  await app.register(async (r) => reviewRoutes(r, deps));
  await app.register(async (r) => statsRoutes(r, deps));
  await app.register(async (r) => planningRoutes(r, deps));
  await app.register(async (r) => systemRoutes(r, deps));
  await app.register(async (r) => receiptRoutes(r, deps));
  await app.register(async (r) => internalRoutes(r, deps));
  await app.register(async (r) => memberRoutes(r, deps));
  await app.register(async (r) => mcpGatewayRoutes(r, deps));
  return app;
}
