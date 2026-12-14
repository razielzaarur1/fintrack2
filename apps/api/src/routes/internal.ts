/** Internal endpoints for the Telegram bot (service token only). */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { answerReceiptInChat, audit, CHOICE_ACTION, chooseReceiptTransaction, createMemberCode, createPairingCode, getSecret, ingestReceiptFile, ingestReceiptLink, joinMember, loadSettings, memberTelegramIds, muteNotification, rebuildLedger, upsertFinding, UserError } from '@fintrack/app';
import { financialMonthKey, todayIn, toAgorot } from '@fintrack/core';
import { safeEqual, sha256 } from '@fintrack/crypto';
import type { ApiDeps } from '../deps.ts';
import { setupRequired } from '../server.ts';
import { h, parse } from '../http.ts';
import { LinkText, linkReader } from './receipts.ts';

/** Plain-Hebrew alert: what happened, on which container, and whether it is a system service or a new one-off container. */
export function watchdogText(b: { action: string; container: string; image: string | null; at: string; service?: string | null; dataAccess?: boolean }): string {
  const kind = b.action.split(':')[0]!.trim();
  const cmd = b.action.includes(':') ? b.action.slice(b.action.indexOf(':') + 1).trim().replace(/\s+/g, ' ').slice(0, 120) : '';
  const what = kind === 'volume_mount' ? `קונטיינר חובר לנפח הנתונים האמיתי של FinTrack (${cmd})`
    : kind.startsWith('exec') ? `הורצה פקודה בתוך הקונטיינר${cmd ? `: ${cmd}` : ''}`
    : kind === 'attach' ? (b.service ? 'מישהו התחבר לפלט של שירות המערכת (docker attach) – רואה את מה שהשירות מדפיס ללוג' : 'הופעל קונטיינר חדש מהאימג\' (docker run). זה לא אומר גישה לנתונים – רק אם הוא חובר לנפחי הנתונים של FinTrack')
    : ['archive-path', 'extract-to-dir', 'copy'].includes(kind) ? 'הועתקו קבצים מהקונטיינר או אליו (docker cp)'
    : kind === 'export' ? 'יוצאה כל מערכת הקבצים של הקונטיינר (docker export)'
    : kind === 'commit' ? 'הקונטיינר נשמר כאימג\' (docker commit)' : kind;
  const where = b.service ? `שירות המערכת "${b.service}"` : `קונטיינר זמני חדש בשם ${b.container}, שהופעל מהאימג' ${b.image ?? '?'} (לא אחד משירותי המערכת)`;
  const when = new Date(b.at).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
  const base = `${what}.\nאיפה: ${where}.\nמתי: ${when}.`;
  if (!b.dataAccess) return `${base}\nאם זה לא אתה (או Claude לבקשתך) – בדוק את השרת.`;
  return `‼️ חמור: היתה גישה לנתונים האמיתיים (מסד הנתונים / מפתחות / קבלות).\n${base}\n\nאם זה לא אתה:\n1. נתק את השרת מהרשת.\n2. בדוק מי מחובר לשרת ואילו קונטיינרים רצים.\n3. החלף סיסמאות בנקים וטוקנים.`;
}

export async function internalRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  /** Bot must only serve the owner: it asks the API who that is. */
  app.get('/api/internal/owner', h(async () => (await ctx.db.query('SELECT telegram_user_id, chat_id FROM telegram_identity WHERE user_id=$1', [ctx.userId])).rows[0] ?? null));

  // The bot starts listening only once setup finished AND the owner is identified: until then the wizard /
  // Settings "identify me" reads getUpdates to find the owner's /start, and two readers on one token make
  // Telegram return 409.
  app.get('/api/internal/bot-token', h(async () => {
    if (await setupRequired(deps)) return { token: null };
    const owner = await ctx.db.query('SELECT 1 FROM telegram_identity WHERE user_id=$1', [ctx.userId]);
    return { token: owner.rowCount ? await getSecret(ctx, 'telegram_bot_token') : null };
  }));

  app.post('/api/internal/pairing-code', h(async () => createPairingCode(ctx, 'telegram')));

  // An additional user's chat can do two things: connect itself with the owner's one-time link, and get a code for their site.
  app.get('/api/internal/member', h(async () => ({ telegramUserIds: await memberTelegramIds(ctx) })));
  app.post('/api/internal/member/join', h(async (req) => {
    const b = parse(z.object({ token: z.string().regex(/^[\w-]{32}$/), userId: z.string().regex(/^\d{1,20}$/), chatId: z.string().regex(/^\d{1,20}$/), name: z.string().max(200) }), req.body);
    const m = await joinMember(ctx, b.token, b);
    return { joined: !!m && m !== 'taken', taken: m === 'taken' };
  }));
  app.post('/api/internal/member/code', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, h(async (req) => {
    const { userId } = parse(z.object({ userId: z.string().regex(/^\d{1,20}$/) }), req.body);
    return createMemberCode(ctx, { telegramUserId: userId });
  }));

  app.get('/api/internal/status', h(async () => {
    const s = await loadSettings(ctx.db, ctx.userId);
    const month = financialMonthKey(todayIn(s.general.timezone, ctx.now()), s.general.monthStartDay);
    const sums = (await ctx.db.query<{ bucket: string; s: string }>(`SELECT bucket, sum(amount_ils)::text AS s FROM ledger_entries WHERE user_id=$1 AND month_key=$2 GROUP BY bucket`, [ctx.userId, month])).rows;
    const balances = (await ctx.db.query<{ display_name: string; balance_actual: string; available_credit: string | null }>(
      `SELECT a.display_name, b.balance_actual, b.available_credit FROM accounts a JOIN LATERAL (SELECT balance_actual, available_credit FROM balances WHERE account_id=a.id ORDER BY as_of DESC LIMIT 1) b ON true
       WHERE a.user_id=$1 AND a.show_balance AND a.kind='checking'`, [ctx.userId])).rows;
    const logins = (await ctx.db.query<{ display_name: string; last_success_at: string | null; stopped_reason: string | null; otp_pending_since: string | null }>('SELECT display_name, last_success_at, stopped_reason, otp_pending_since FROM account_logins WHERE user_id=$1 AND is_active', [ctx.userId])).rows;
    const review = (await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM review_items WHERE user_id=$1 AND status='open'`, [ctx.userId])).rows[0]!.n;
    return {
      month,
      income: toAgorot(sums.find((x) => x.bucket === 'income')?.s ?? 0) / 100,
      expense: -toAgorot(sums.find((x) => x.bucket === 'expense')?.s ?? 0) / 100,
      balances: balances.map((b) => ({ name: b.display_name, real: Number(b.balance_actual), availableCredit: b.available_credit === null ? null : Number(b.available_credit) })),
      logins, review,
    };
  }));

  app.post('/api/internal/scrape-now', h(async () => {
    const r = await ctx.db.query('UPDATE account_logins SET next_run_at=now() WHERE user_id=$1 AND is_active AND stopped_reason IS NULL', [ctx.userId]);
    return { scheduled: r.rowCount };
  }));

  /** Inline-button callbacks from Telegram messages. */
  app.post('/api/internal/callback', h(async (req) => {
    const { action, id } = parse(z.object({ action: z.string().max(40), id: z.string().max(60) }), req.body);
    if (action === 'mute') {
      const r = (await ctx.db.query<{ dedupe_key: string }>('SELECT dedupe_key FROM notifications_outbox WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
      if (r) await muteNotification(ctx.db, r.dedupe_key);
      return { message: 'הושתק' };
    }
    if (action === 'recurring_confirm' || action === 'recurring_ignore') {
      const done = await ctx.db.query('UPDATE recurring_items SET status=$2 WHERE id=$1 AND user_id=$3', [parse(z.string().uuid(), id), action === 'recurring_confirm' ? 'active' : 'ignored', ctx.userId]);
      if (!done.rowCount) throw new UserError('not_found', 'החיוב הקבוע לא נמצא');
      await rebuildLedger(ctx);
      await audit(ctx.db, ctx.userId, { actor: 'bot', action, entity: 'recurring', entityId: id });
      return { message: action === 'recurring_confirm' ? 'אושר כחיוב קבוע' : 'סומן כלא קבוע' };
    }
    if (action === CHOICE_ACTION) return { message: 'בוצע', replaceText: await chooseReceiptTransaction(ctx, id) };
    throw new UserError('unknown_action', 'פעולה לא מוכרת');
  }));


  /** Watchdog: any docker exec / cp on FinTrack containers → audit + immediate Telegram alert. */
  app.post('/api/internal/watchdog', h(async (req) => {
    const b = parse(z.object({ action: z.string().max(300), container: z.string().max(120), image: z.string().max(200).nullable(), at: z.string().max(40), service: z.string().max(80).nullable().optional(), dataAccess: z.boolean().optional() }), req.body);
    await audit(ctx.db, ctx.userId, { actor: 'system', action: b.action.slice(0, 60), entity: 'watchdog', entityId: b.container, after: b });
    const s = await loadSettings(ctx.db, ctx.userId);
    const { enqueue } = await import('@fintrack/app');
    if (b.dataAccess) {
      // Real data reached: always alert (even if watchdog alerts are turned off), critical, plus a critical finding
      // that stays as a red banner on the home screen until it is handled.
      const body = watchdogText(b);
      await enqueue(ctx.db, ctx.userId, s, { type: 'security', dedupeKey: `watchdog-data:${b.container}:${b.at}`, title: '🚨🚨🚨 גישה לנתונים האמיתיים של FinTrack 🚨🚨🚨', body, critical: true }, ctx.now());
      await upsertFinding(ctx.db, ctx.userId, { checkKey: 'security_data_access', dedupeKey: `watchdog-data:${b.container}:${b.at}`, severity: 'critical', title: '🚨 גישה לנתונים האמיתיים של FinTrack', body, txnIds: [], data: { container: b.container, action: b.action, at: b.at } }, 'check');
    } else if (s.security.watchdogAlerts) {
      await enqueue(ctx.db, ctx.userId, s, { type: 'security', dedupeKey: `watchdog:${b.container}:${b.at}`, title: b.service || !b.action.startsWith('attach') ? '🛡️ גישה לתוך קונטיינר של FinTrack' : '🛡️ הופעל קונטיינר חדש מאימג\' של FinTrack', body: watchdogText(b), critical: true }, ctx.now());
    }
    return { ok: true };
  }));

  /**
   * Claude Code guard hook on the server: Claude tried to reach FinTrack's real data and was blocked.
   * Authenticated by an ALERT-ONLY token (only its sha256 is configured): it can raise this alert and nothing else.
   */
  app.post('/api/alert/claude', { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, h(async (req, reply) => {
    const want = process.env.CLAUDE_ALERT_TOKEN_SHA256 ?? '';
    const tok = req.headers['x-alert-token'];
    if (!want || typeof tok !== 'string' || !safeEqual(sha256(tok), want)) return reply.code(401).send({ error: 'unauthorized' });
    const b = parse(z.object({ reason: z.string().max(200), command: z.string().max(400).optional(), cwd: z.string().max(200).optional(), at: z.string().max(40) }), req.body);
    const cmd = (b.command ?? '').replace(/\d{6,}/g, '****').slice(0, 300);
    const when = new Date(b.at).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
    const body = `‼️ Claude (סוכן Claude Code בשרת) ניסה לגשת לנתונים האמיתיים של FinTrack – והחסימה עצרה אותו.\nמה: ${b.reason}\nפקודה: ${cmd || '—'}\n${b.cwd ? `תיקייה: ${b.cwd}\n` : ''}מתי: ${when}\n\nלא נקראו נתונים. אם לא ביקשת מ-Claude משהו כזה – בדוק מה הוא עשה בסשן.`;
    await audit(ctx.db, ctx.userId, { actor: 'system', action: 'claude_blocked', entity: 'security', after: { reason: b.reason, command: cmd, at: b.at } });
    const s = await loadSettings(ctx.db, ctx.userId);
    const { enqueue } = await import('@fintrack/app');
    await enqueue(ctx.db, ctx.userId, s, { type: 'security', dedupeKey: `claude-blocked:${b.at}`, title: '🚨🚨🚨 Claude ניסה לגשת לנתונים של FinTrack 🚨🚨🚨', body, critical: true }, ctx.now());
    await upsertFinding(ctx.db, ctx.userId, { checkKey: 'security_data_access', dedupeKey: `claude-blocked:${b.at}`, severity: 'critical', title: '🚨 Claude ניסה לגשת לנתונים האמיתיים (נחסם)', body, txnIds: [], data: { reason: b.reason, command: cmd, at: b.at } }, 'check');
    return { ok: true };
  }));

  /** A file, or a message with a receipt link, sent to the bot. Accepted at once; the answer goes to the chat when it has been read. */
  app.post('/api/internal/receipt', { bodyLimit: 15 * 1024 * 1024 }, h(async (req) => {
    const b = parse(z.union([z.object({ dataBase64: z.string().max(15_000_000) }), z.object({ text: LinkText })]), req.body);
    const work = () => ('text' in b ? ingestReceiptLink(ctx, deps.uploadsDir, b.text, linkReader(deps), 'telegram', null)
      : ingestReceiptFile(ctx, deps.uploadsDir, Buffer.from(b.dataBase64, 'base64'), 'telegram', null));
    void answerReceiptInChat(ctx, work, deps.telegramFetch).catch((e: Error) => ctx.log.warn({ err: e.message.slice(0, 200) }, 'could not answer about a receipt'));
    return { accepted: true };
  }));
}
