/**
 * The additional user's site: the only FinTrack service meant for the open internet besides the Mini App.
 * - A closed list. Only the routes named here exist: the figures (read) and edits of one transaction. Accounts,
 *   settings, scans, rules, links, uploads, exports and deletion are not hidden, they are not in this server.
 * - Every route needs a connected device, except the two that connect one.
 * - It runs as its own container with its own database user, which cannot reach bank logins, secrets or the
 *   owner's devices even if this code were broken (migration 023), and it has no way out to the internet.
 * - Every edit and every stranger is reported to the owner (members.ts). What they open is kept for the owner (member-activity.ts).
 */
import Fastify, { type FastifyInstance, type FastifyRequest, type RouteShorthandOptions } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import {
  addNote, audit, getTxnDetail, loadCatalogs, logoutMemberDevice, memberPushOn, getSecret, pairMemberDevice, rebuildLedger, recordSeen, recordVisit, removeMemberPush, SEEN, setMemberPush, setAmortization, setCategory, setSplits, txnLines, txns,
  updateTxnFields, UserError, verifyMemberDevice, voidTxn, writeMemberEvent, type MemberAlert, type Seen, type Visitor,
} from '@fintrack/app';
import { formatDay } from '@fintrack/core';
import { TX_KINDS } from '@fintrack/contracts';
import type { ApiDeps } from '../deps.ts';
import { h, parse } from '../http.ts';
import { accountRoutes } from '../routes/accounts.ts';
import { categoryRoutes } from '../routes/categories.ts';
import { planningRoutes } from '../routes/planning.ts';
import { receiptRoutes } from '../routes/receipts.ts';
import { statsRoutes } from '../routes/stats.ts';
import { listTransactions } from '../routes/transactions.ts';
import { maskNumbers } from './mask.ts';
import { countryOf, deviceOf } from './visitor.ts';

/** `__Host-`: the browser accepts it only over HTTPS, for this host alone. */
export const MEMBER_COOKIE = '__Host-ft_member';
/** The home network port speaks plain HTTP, so it needs its own cookie. nginx says which port a request came through. */
export const HOME_COOKIE = 'ft_member_lan';
const atHome = (req: FastifyRequest) => req.headers['x-forwarded-proto'] === 'http';
/** The token a request may use: one connected at home is worth nothing from outside, and the other way round. */
const tokenOf = (req: FastifyRequest) => {
  const t = req.cookies[atHome(req) ? HOME_COOKIE : MEMBER_COOKIE];
  return t?.startsWith('lan.') === atHome(req) ? t : undefined;
};

declare module 'fastify' {
  interface FastifyContextConfig { open?: boolean }
  interface FastifyRequest { member?: { id: string; memberId: string } }
}

/** The owner's read routes that also exist here. Anything else those files define is dropped. */
export const SHARED_ROUTES = [
  'GET /api/categories', 'GET /api/accounts', 'GET /api/stats/overview', 'GET /api/stats/month', 'GET /api/stats/top-expenses', 'GET /api/stats/year', 'GET /api/stats/pace',
  // POST because the question is long. They run on a connection that can only read.
  'POST /api/finql/run', 'POST /api/finql/explain',
  'GET /api/forecast', 'GET /api/recurring', 'GET /api/expected-income', 'GET /api/installments', 'GET /api/budgets', 'GET /api/goals', 'GET /api/coach', 'GET /api/trips',
  'GET /api/receipts/:id', 'GET /api/receipts/:id/url', 'GET /api/receipt-file/:id',
] as const;

/** Stands in for the server while the owner's route files register themselves: only the listed routes go through. */
function onlyShared(app: FastifyInstance, added: Set<string>): FastifyInstance {
  const allowed = new Set<string>(SHARED_ROUTES);
  const register = (method: 'get' | 'post' | 'put' | 'patch' | 'delete') => (url: string, a: unknown, b?: unknown) => {
    const name = `${method.toUpperCase()} ${url}`;
    if (!allowed.has(name)) return;
    added.add(name);
    const [opts, handler] = b === undefined ? [{}, a] : [a, b];
    app[method](url, opts as RouteShorthandOptions, handler as never);
  };
  return { get: register('get'), post: register('post'), put: register('put'), patch: register('patch'), delete: register('delete') } as unknown as FastifyInstance;
}

const visitor = (req: FastifyRequest): Visitor => ({ ip: req.ip.slice(0, 45), country: countryOf(req.ip), device: deviceOf(req.headers['user-agent']) });

const Id = z.object({ id: z.string().uuid() });
/** Which of the owner's switches an edited field belongs to. */
const ALERT_OF_EDIT: Record<string, MemberAlert> = { isFlagged: 'txn_marks', isReviewed: 'txn_marks', isExcluded: 'txn_excluded', excludedReason: 'txn_excluded', userDescription: 'txn_text', effectiveDate: 'txn_details', tripId: 'txn_details', kind: 'txn_details' };
const KIND_OF_EDIT: Record<string, (v: unknown) => string> = {
  isFlagged: (v) => (v ? 'סומנה לחזור אליה' : 'הוסר הסימון לחזור אליה'),
  isReviewed: (v) => (v ? 'סומנה כנבדקה' : 'סומנה כלא נבדקה'),
  isExcluded: (v) => (v ? 'לא תיספר בסטטיסטיקה' : 'חזרה להיספר בסטטיסטיקה'),
  excludedReason: (v) => (v ? `הסיבה: ${String(v)}` : ''),
  userDescription: (v) => (v ? `התיאור החדש: ${String(v)}` : 'התיאור האישי נמחק'),
  effectiveDate: (v) => (v ? `התאריך לסטטיסטיקה: ${formatDay(String(v))}` : 'התאריך לסטטיסטיקה חזר לברירת המחדל'),
  kind: () => 'סוג התנועה שונה',
};

export async function buildMemberServer(deps: ApiDeps): Promise<FastifyInstance> {
  const { ctx } = deps;
  // Only nginx in front of it can connect, and it always writes the visitor's address itself.
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn', redact: ['req.headers.cookie', 'req.headers.authorization'] }, trustProxy: true, bodyLimit: 64 * 1024 });
  await app.register(cookie);
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });

  app.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'x-robots-tag': 'noindex, nofollow',
      'cross-origin-resource-policy': 'same-origin', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    });
    // Another site, or another service on this host, may not use the visitor's cookie.
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return reply.code(403).send({ error: 'forbidden' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      let from: string | null = null;
      try { from = new URL(String(req.headers.origin)).host; } catch { /* no origin */ }
      if (!from || from !== req.headers.host) return reply.code(403).send({ error: 'forbidden' });
    }
    // By the route that matched, not by the text of the address. An unknown address is refused like a closed one.
    if (req.routeOptions.config.open) return;
    const d = await verifyMemberDevice(ctx, tokenOf(req), visitor(req));
    if (!d) return reply.code(401).send({ error: 'unauthorized', message: 'המכשיר לא מחובר' });
    req.member = d;
  });

  // Files (receipts) are streams and do not pass here.
  app.addHook('preSerialization', async (_req, _reply, payload) => maskNumbers(payload));

  // ── connecting a device ───────────────────────────────────────────────────────────────
  app.get('/api/auth/status', { config: { open: true, rateLimit: { max: 60, timeWindow: '1 minute' } } }, h(async (req) => {
    const v = visitor(req);
    const d = await verifyMemberDevice(ctx, tokenOf(req), v);
    if (!d) await recordVisit(ctx, v);
    return { paired: !!d };
  }));
  app.post('/api/auth/pair', { config: { open: true, rateLimit: { max: 10, timeWindow: '10 minutes' } } }, h(async (req, reply) => {
    const b = parse(z.object({ code: z.string().min(1).max(40), name: z.string().trim().min(1).max(60) }), req.body);
    const home = atHome(req);
    const { token } = await pairMemberDevice(ctx, b.code, b.name, visitor(req), home);
    reply.setCookie(home ? HOME_COOKIE : MEMBER_COOKIE, token, { httpOnly: true, secure: !home, sameSite: 'strict', path: '/', maxAge: 400 * 86400 });
    return { ok: true };
  }));
  app.post('/api/auth/logout', h(async (req, reply) => {
    await logoutMemberDevice(ctx, req.member!, visitor(req));
    reply.clearCookie(atHome(req) ? HOME_COOKIE : MEMBER_COOKIE, { path: '/', secure: !atHome(req), httpOnly: true, sameSite: 'strict' });
    return { ok: true };
  }));

  // ── push messages about new transactions, for the device in use ───────────────────────
  const pushChange = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  const pushSwitched = (req: FastifyRequest, kind: 'push_on' | 'push_off') => writeMemberEvent(ctx, ctx.db, kind, req.member!.memberId, [], null, { deviceId: req.member!.id, quiet: true });
  app.get('/api/push', h(async (req) => ({ on: await memberPushOn(ctx, req.member!.id), publicKey: await getSecret(ctx, 'vapid_public') })));
  app.put('/api/push', pushChange, h(async (req) => {
    const key = (length: number) => z.string().max(200).regex(/^[\w-]+=*$/).refine((v) => Buffer.from(v, 'base64url').length === length);
    const sub = parse(z.object({ endpoint: z.string().max(1000), keys: z.object({ p256dh: key(65), auth: key(16) }) }), req.body);
    // The page also sends it each time it opens, in case the address changed.
    const was = await memberPushOn(ctx, req.member!.id);
    await setMemberPush(ctx, req.member!.id, sub);
    if (!was) await pushSwitched(req, 'push_on');
    return { ok: true };
  }));
  app.delete('/api/push', pushChange, h(async (req) => {
    const was = await memberPushOn(ctx, req.member!.id);
    await removeMemberPush(ctx, req.member!.id);
    if (was) await pushSwitched(req, 'push_off');
  }));

  // ── what they open, for the owner's list ──────────────────────────────────────────────
  app.post('/api/seen', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, h(async (req) => {
    await recordSeen(ctx, req.member!, parse(z.object({ what: z.enum(Object.keys(SEEN) as [Seen, ...Seen[]]), page: z.string().max(40).optional(), txnId: z.string().uuid().optional(), text: z.string().trim().max(300).optional() }), req.body));
    return { ok: true };
  }));

  // ── reading ───────────────────────────────────────────────────────────────────────────
  const added = new Set<string>();
  const shared = onlyShared(app, added);
  for (const routes of [categoryRoutes, accountRoutes, statsRoutes, planningRoutes, receiptRoutes]) await routes(shared, deps);
  const missing = SHARED_ROUTES.filter((r) => !added.has(r));
  if (missing.length) throw new Error(`routes that no longer exist: ${missing.join(', ')}`);

  // The owner's version also adds built-in charts that are missing.
  app.get('/api/finql/definitions', h(async () => (await ctx.db.query(
    `SELECT id, name, source_text, version, author, placement, created_at FROM finql_definitions WHERE user_id=$1 AND archived_at IS NULL ORDER BY (placement->>'order')::int NULLS LAST, created_at`, [ctx.userId])).rows));
  app.get('/api/transactions', h(async (req) => listTransactions(ctx, req.query)));
  app.get('/api/transactions/:id', h(async (req) => {
    const d = await getTxnDetail(ctx, parse(Id, req.params).id);
    if (!d) throw new UserError('not_found', 'לא נמצא');
    return d;
  }));

  // ── editing one transaction ───────────────────────────────────────────────────────────
  const edits = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const by = (req: FastifyRequest) => `member:${req.member!.memberId}` as const;
  const report = async (req: FastifyRequest, id: string, alert: MemberAlert, what: string[]) => {
    await writeMemberEvent(ctx, ctx.db, alert, req.member!.memberId, [...((await txnLines(ctx, id)) ?? []), ...what.filter(Boolean)], null, { deviceId: req.member!.id, txnId: id });
  };
  const categoryName = async (id: string | null | undefined) => {
    const all = (await loadCatalogs(ctx.db, ctx.userId)).categories;
    const c = id ? all.get(id) : undefined;
    const parent = c?.parentId ? all.get(c.parentId) : undefined;
    return c ? (parent ? `${parent.name} › ${c.name}` : c.name) : 'לא סווגה';
  };

  app.put('/api/transactions/:id/category', edits, h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ categoryId: z.string().uuid(), similar: z.enum(['preview', 'apply']).optional(), similarToken: z.string().max(200).optional() }), req.body);
    const before = (await txns(ctx, [id]))[0]?.category_id ?? null;
    const r = await setCategory(ctx, id, b.categoryId, by(req), b);
    await rebuildLedger(ctx);
    const what = [
      before !== b.categoryId ? `הקטגוריה: מ"${await categoryName(before)}" ל"${await categoryName(b.categoryId)}"` : '',
      b.similar === 'apply' && r.similar?.count ? `"${await categoryName(b.categoryId)}" הוחלה גם על ${r.similar.count} תנועות של אותו עסק` : '',
    ].filter(Boolean);
    if (what.length) await report(req, id, 'txn_category', what);
    // A permanent rule is a setting, so it is not offered here.
    return { ...r, ruleProposal: null };
  }));

  app.patch('/api/transactions/:id', edits, h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({
      isFlagged: z.boolean(), isReviewed: z.boolean(), isExcluded: z.boolean(), excludedReason: z.string().max(200).nullable(), userDescription: z.string().max(500).nullable(),
      effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), tripId: z.string().uuid().nullable(), kind: z.enum(TX_KINDS),
    }).partial(), req.body);
    const map: Record<string, string> = { isFlagged: 'is_flagged', isReviewed: 'is_reviewed', isExcluded: 'is_excluded', excludedReason: 'excluded_reason', userDescription: 'user_description', effectiveDate: 'effective_date', tripId: 'trip_id', kind: 'tx_kind' };
    const trip = b.tripId ? (await ctx.db.query<{ name: string }>('SELECT name FROM trips WHERE id=$1 AND user_id=$2', [b.tripId, ctx.userId])).rows[0]?.name : null;
    if (b.tripId && !trip) throw new UserError('not_found', 'הטיול לא נמצא');
    await updateTxnFields(ctx, id, Object.fromEntries(Object.entries(b).map(([k, x]) => [map[k]!, x])), by(req));
    await rebuildLedger(ctx);
    const said = Object.entries(b).map(([k, v]) => ({ alert: ALERT_OF_EDIT[k]!, text: k === 'tripId' ? (trip ? `שויכה לטיול: ${trip}` : 'הוצאה מהטיול') : KIND_OF_EDIT[k]?.(v) ?? '' }));
    for (const alert of new Set(said.map((x) => x.alert))) await report(req, id, alert, said.filter((x) => x.alert === alert).map((x) => x.text));
    return { ok: true };
  }));

  app.put('/api/transactions/:id/splits', edits, h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ splits: z.array(z.object({ amount: z.number(), categoryId: z.string().uuid().nullable(), note: z.string().max(200).nullable().optional() })).max(30) }), req.body);
    await setSplits(ctx, id, b.splits, by(req));
    await rebuildLedger(ctx);
    await report(req, id, 'txn_split', [b.splits.length ? `פוצלה ל-${b.splits.length} חלקים` : 'הפיצול בוטל']);
    return { ok: true };
  }));

  app.put('/api/transactions/:id/amortization', edits, h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ entries: z.array(z.object({ month: z.string().max(7), amount: z.number() })).max(120).nullable() }), req.body);
    await setAmortization(ctx, id, b.entries, by(req));
    await rebuildLedger(ctx);
    await report(req, id, 'txn_split', [b.entries ? `נפרסה על ${b.entries.length} חודשים` : 'הפריסה בוטלה']);
    return { ok: true };
  }));

  app.post('/api/transactions/:id/notes', edits, h(async (req) => {
    const { id } = parse(Id, req.params);
    const { body } = parse(z.object({ body: z.string().min(1).max(2000) }), req.body);
    const noteId = await addNote(ctx, id, body, by(req));
    await report(req, id, 'txn_text', [`הערה חדשה: ${body.slice(0, 300)}`]);
    return { id: noteId };
  }));
  app.delete('/api/transactions/:id/notes/:noteId', edits, h(async (req) => {
    const { id, noteId } = parse(z.object({ id: z.string().uuid(), noteId: z.string().uuid() }), req.params);
    const r = await ctx.db.query('DELETE FROM notes WHERE id=$1 AND txn_id=$2', [noteId, id]);
    if (!r.rowCount) throw new UserError('not_found', 'לא נמצא');
    await audit(ctx.db, ctx.userId, { actor: by(req), action: 'delete', entity: 'note', entityId: noteId });
    await report(req, id, 'txn_text', ['הערה נמחקה']);
    return { ok: true };
  }));

  app.post('/api/transactions/:id/void', edits, h(async (req) => {
    const { id } = parse(Id, req.params);
    const { reason } = parse(z.object({ reason: z.string().min(1).max(200) }), req.body);
    await voidTxn(ctx, id, reason, by(req));
    await rebuildLedger(ctx);
    await report(req, id, 'txn_excluded', [`התנועה בוטלה. הסיבה: ${reason}`]);
    return { ok: true };
  }));

  // Fastify's own answer holds the error's text, which can name internal addresses and paths.
  app.setErrorHandler((e: { statusCode?: number }, req, reply) => {
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) return reply.send(e);
    req.log.error(e);
    return reply.code(500).type('application/json').send({ error: 'internal', message: 'שגיאה פנימית' });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found' }));
  return app;
}
