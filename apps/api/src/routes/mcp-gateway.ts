/**
 * MCP gateway (plan §16). The MCP server process has no DB and no secrets – it forwards tool
 * calls here with its Bearer token. This layer enforces: kill switch, read-only mode, permission
 * groups, bulk limits, rate limit; and writes the FULL audit (including every read: which
 * records and fields were returned) in mcp_audit_log. Bank credentials/OTP/danger are never
 * reachable from here.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  addNote, computeForecast, createRuleFromTxn, decideLink, getTxnDetail, loadSettings, patchSettings, rebuildLedger, reclassifyApply, reclassifyPreview,
  runFinql, setCategory, setSplits, updateTxnFields, UserError, verifyMcpToken, finqlCatalog,
} from '@fintrack/app';
import type { Settings, SettingsPatch } from '@fintrack/contracts';
import type { ApiDeps } from '../deps.ts';
import { listTransactions } from './transactions.ts';

type Group = keyof Settings['mcp']['groups'] | 'read';
interface Tool {
  name: string;
  description: string;
  group: Group;
  write: boolean;
  input: z.ZodType;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>) => Promise<unknown>;
}

const uuid = { type: 'string', format: 'uuid' };

function collectIds(v: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || v === null || v === undefined) return;
  if (typeof v === 'string') { if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) out.add(v); return; }
  if (Array.isArray(v)) { for (const x of v.slice(0, 2000)) collectIds(x, out, depth + 1); return; }
  if (typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) { if (k === 'id' || k.endsWith('Id') || k.endsWith('_id') || typeof x === 'object') collectIds(x, out, depth + 1); }
}

function topFields(v: unknown): string[] {
  const first = Array.isArray(v) ? v[0] : (v as { items?: unknown[] })?.items?.[0] ?? v;
  return first && typeof first === 'object' ? Object.keys(first as object).slice(0, 60) : [];
}

export async function mcpGatewayRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;
  const accountsList = async (showBalances: boolean) => (await ctx.db.query<Record<string, unknown>>(
    `SELECT a.id, a.display_name, a.kind, a.last4, a.currency, a.overdraft_limit, (SELECT balance_actual FROM balances WHERE account_id=a.id ORDER BY as_of DESC LIMIT 1) AS real_balance FROM accounts a WHERE a.user_id=$1`, [ctx.userId])).rows
    .map((r) => ({ id: r.id, name: r.display_name, kind: r.kind, last4: r.last4, currency: String(r.currency).trim(), ...(showBalances ? { realBalance: r.real_balance === null ? null : Number(r.real_balance), overdraftLimit: Number(r.overdraft_limit) } : {}) }));

  const tools: Tool[] = [
    { name: 'search_transactions', group: 'readTransactions', write: false, description: 'חיפוש תנועות לפי טווח תאריכים, טקסט, קטגוריות, חשבונות, סכום, סוג ודגלים. מחזיר עד 200 בעמוד.',
      input: z.record(z.string(), z.unknown()), inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, q: { type: 'string' }, categories: { type: 'string', description: 'מזהים מופרדים בפסיק' }, accounts: { type: 'string' }, kinds: { type: 'string' }, min: { type: 'number' }, max: { type: 'number' }, direction: { type: 'string', enum: ['debit', 'credit'] }, unreviewed: { type: 'string' }, page: { type: 'number' }, limit: { type: 'number' } } },
      run: async (a) => listTransactions(ctx, { ...a, limit: Math.min(Number(a.limit ?? 100), 200) }) },
    { name: 'get_transaction', group: 'readTransactions', write: false, description: 'פרטי תנועה מלאים: נתונים גולמיים, למה סווגה כך (trace), קישורים והסבר שלהם, איך נספרת בסטטיסטיקה, הערות, היסטוריה.',
      input: z.object({ id: z.string().uuid() }), inputSchema: { type: 'object', properties: { id: uuid }, required: ['id'] },
      run: async (a) => getTxnDetail(ctx, String(a.id), { includeRaw: true }) },
    { name: 'list_categories', group: 'read', write: false, description: 'עץ הקטגוריות עם התנהגות סטטיסטית ורמת הכרחיות.', input: z.object({}), inputSchema: { type: 'object', properties: {} },
      run: async () => (await ctx.db.query('SELECT id, parent_id, name, system_key, stats_behavior, essentiality, default_fixed, is_savings, archived_at FROM categories WHERE user_id=$1', [ctx.userId])).rows },
    { name: 'list_accounts', group: 'read', write: false, description: 'רשימת חשבונות (שם, סוג, 4 ספרות; יתרה אמיתית רק אם הותר בהגדרות). אין גישה לפרטי התחברות.', input: z.object({}), inputSchema: { type: 'object', properties: {} },
      run: async () => accountsList((await loadSettings(ctx.db, ctx.userId)).mcp.showBalances) },
    { name: 'list_review_items', group: 'read', write: false, description: 'תור הבדיקה: לא מסווגות, ביטחון נמוך, "באיזה מהם מדובר?".', input: z.object({}), inputSchema: { type: 'object', properties: {} },
      run: async () => (await ctx.db.query(`SELECT id, kind, txn_id, data, created_at FROM review_items WHERE user_id=$1 AND status='open' ORDER BY created_at DESC LIMIT 300`, [ctx.userId])).rows },
    { name: 'list_findings', group: 'read', write: false, description: 'ממצאי בדיקות וביקורת AI פתוחים.', input: z.object({}), inputSchema: { type: 'object', properties: {} },
      run: async () => (await ctx.db.query<Record<string, unknown>>(`SELECT id, check_key, severity, title, body_enc, txn_ids, data, suggestion, source FROM findings WHERE user_id=$1 AND status='open' ORDER BY created_at DESC LIMIT 300`, [ctx.userId])).rows.map((r) => ({ ...r, body: r.body_enc ? ctx.cipher.decrypt(r.body_enc as string) : (r.data as { body?: string }).body, body_enc: undefined })) },
    { name: 'list_rules', group: 'read', write: false, description: 'כללי הסיווג של המשתמש.', input: z.object({}), inputSchema: { type: 'object', properties: {} },
      run: async () => (await ctx.db.query('SELECT id, name, conditions, category_id, priority, is_active, hits_count, last_hit_at FROM rules WHERE user_id=$1', [ctx.userId])).rows },
    { name: 'list_recurring', group: 'read', write: false, description: 'חיובים קבועים והכנסות צפויות.', input: z.object({}), inputSchema: { type: 'object', properties: {} },
      run: async () => ({
        recurring: (await ctx.db.query<Record<string, unknown>>('SELECT * FROM recurring_items WHERE user_id=$1', [ctx.userId])).rows.map((r) => ({ ...r, name: ctx.cipher.decrypt(r.display_name_enc as string | null), display_name_enc: undefined })),
        income: (await ctx.db.query<Record<string, unknown>>('SELECT * FROM expected_income WHERE user_id=$1', [ctx.userId])).rows.map((r) => ({ ...r, name: ctx.cipher.decrypt(r.display_name_enc as string | null), display_name_enc: undefined })),
      }) },
    { name: 'get_forecast', group: 'read', write: false, description: 'תחזית תזרים לכל עו"ש על היתרה האמיתית, כולל התראות צפויות.', input: z.object({}), inputSchema: { type: 'object', properties: {} },
      run: async () => computeForecast(ctx, { alert: false }) },
    { name: 'get_settings', group: 'read', write: false, description: 'כל ההגדרות (אין בהן סודות).', input: z.object({}), inputSchema: { type: 'object', properties: {} },
      run: async () => loadSettings(ctx.db, ctx.userId) },
    { name: 'finql_catalog', group: 'finql', write: false, description: 'המקורות, השדות, הפונקציות והשמות שמותרים בשפת FinQL.', input: z.object({}), inputSchema: { type: 'object', properties: {} },
      run: async () => { const c = await finqlCatalog(ctx); return { categories: c.categories.map((x) => x.name), accounts: c.accounts.map((x) => x.name), trips: c.trips.map((x) => x.name), sources: (await import('@fintrack/finql')).SOURCES }; } },
    { name: 'run_finql', group: 'finql', write: false, description: 'הרצת סטטיסטיקה בשפת FinQL (קריאה בלבד). verify=true משווה לחישוב JS בלתי תלוי.',
      input: z.object({ source: z.string().min(1).max(20000), verify: z.boolean().optional() }), inputSchema: { type: 'object', properties: { source: { type: 'string' }, verify: { type: 'boolean' } }, required: ['source'] },
      run: async (a) => runFinql(ctx, deps.readonly, String(a.source), { verify: !!a.verify }) },
    { name: 'set_category', group: 'editTransactions', write: true, description: 'שינוי קטגוריה לתנועה (נלמד כסיווג ידני).',
      input: z.object({ id: z.string().uuid(), categoryId: z.string().uuid() }), inputSchema: { type: 'object', properties: { id: uuid, categoryId: uuid }, required: ['id', 'categoryId'] },
      run: async (a) => { const r = await setCategory(ctx, String(a.id), String(a.categoryId), 'mcp'); await rebuildLedger(ctx); return r; } },
    { name: 'update_transaction', group: 'editTransactions', write: true, description: 'עדכון שדות: is_excluded, excluded_reason, is_flagged, is_reviewed, effective_date, trip_id, tx_kind, user_description.',
      input: z.object({ id: z.string().uuid(), fields: z.record(z.string(), z.unknown()) }), inputSchema: { type: 'object', properties: { id: uuid, fields: { type: 'object' } }, required: ['id', 'fields'] },
      run: async (a) => { await updateTxnFields(ctx, String(a.id), a.fields as Record<string, unknown>, 'mcp'); await rebuildLedger(ctx); return getTxnDetail(ctx, String(a.id)); } },
    { name: 'add_note', group: 'editTransactions', write: true, description: 'הוספת הערה לתנועה.', input: z.object({ id: z.string().uuid(), body: z.string().min(1).max(2000) }), inputSchema: { type: 'object', properties: { id: uuid, body: { type: 'string' } }, required: ['id', 'body'] },
      run: async (a) => ({ noteId: await addNote(ctx, String(a.id), String(a.body), 'mcp') }) },
    { name: 'set_splits', group: 'editTransactions', write: true, description: 'פיצול תנועה לקטגוריות (סכומים בשקלים, באותו סימן).',
      input: z.object({ id: z.string().uuid(), splits: z.array(z.object({ amount: z.number(), categoryId: z.string().uuid().nullable(), note: z.string().optional() })) }),
      inputSchema: { type: 'object', properties: { id: uuid, splits: { type: 'array', items: { type: 'object', properties: { amount: { type: 'number' }, categoryId: uuid, note: { type: 'string' } } } } }, required: ['id', 'splits'] },
      run: async (a) => { await setSplits(ctx, String(a.id), a.splits as { amount: number; categoryId: string | null }[], 'mcp'); await rebuildLedger(ctx); return { ok: true }; } },
    { name: 'decide_link', group: 'editTransactions', write: true, description: 'אישור או דחייה של קישור בין תנועות.', input: z.object({ linkId: z.string().uuid(), decision: z.enum(['confirmed', 'rejected']) }),
      inputSchema: { type: 'object', properties: { linkId: uuid, decision: { type: 'string', enum: ['confirmed', 'rejected'] } }, required: ['linkId', 'decision'] },
      run: async (a) => { await decideLink(ctx, String(a.linkId), a.decision as 'confirmed', 'mcp'); await rebuildLedger(ctx); return { ok: true }; } },
    { name: 'create_rule_from_transaction', group: 'categoriesRules', write: true, description: 'יצירת כלל סיווג לפי שם העסק של תנועה.', input: z.object({ id: z.string().uuid(), categoryId: z.string().uuid() }),
      inputSchema: { type: 'object', properties: { id: uuid, categoryId: uuid }, required: ['id', 'categoryId'] },
      run: async (a) => ({ ruleId: await createRuleFromTxn(ctx, String(a.id), String(a.categoryId), 'mcp') }) },
    { name: 'reclassify_preview', group: 'categoriesRules', write: false, description: 'תצוגה מקדימה של סיווג מחדש (מה ישתנה, השפעה חודשית). מחזיר token להחלה.', input: z.object({ scope: z.enum(['all', 'unreviewed']) }),
      inputSchema: { type: 'object', properties: { scope: { type: 'string', enum: ['all', 'unreviewed'] } }, required: ['scope'] },
      run: async (a) => { const p = await reclassifyPreview(ctx, a.scope as 'all'); return { ...p, changes: p.changes.slice(0, 300) }; } },
    { name: 'reclassify_apply', group: 'bulkEdit', write: true, description: 'החלת סיווג מחדש עם token מהתצוגה המקדימה (ניתן לביטול כריצה אחת).', input: z.object({ scope: z.enum(['all', 'unreviewed']), token: z.string() }),
      inputSchema: { type: 'object', properties: { scope: { type: 'string', enum: ['all', 'unreviewed'] }, token: { type: 'string' } }, required: ['scope', 'token'] },
      run: async (a) => {
        const s = await loadSettings(ctx.db, ctx.userId);
        const p = await reclassifyPreview(ctx, a.scope as 'all');
        if (p.changes.length > s.mcp.maxBulkRecords) throw new UserError('bulk_limit', `יותר מ-${s.mcp.maxBulkRecords} שינויים – בצע מהאתר`);
        const r = await reclassifyApply(ctx, a.scope as 'all', String(a.token), 'mcp');
        await rebuildLedger(ctx);
        return r;
      } },
    { name: 'patch_settings', group: 'settings', write: true, description: 'עדכון הגדרות (מיזוג חלקי, ולידציה מלאה).', input: z.object({ patch: z.record(z.string(), z.unknown()) }),
      inputSchema: { type: 'object', properties: { patch: { type: 'object' } }, required: ['patch'] },
      run: async (a) => { const p = a.patch as Record<string, unknown>; if ('mcp' in p || 'security' in p) throw new UserError('forbidden', 'אסור לשנות הגדרות MCP/אבטחה דרך MCP'); return patchSettings(ctx, p as SettingsPatch, 'mcp'); } },
    { name: 'set_recurring_status', group: 'recurring', write: true, description: 'אישור / התעלמות / סיום של חיוב קבוע.', input: z.object({ id: z.string().uuid(), status: z.enum(['active', 'ignored', 'muted', 'ended']) }),
      inputSchema: { type: 'object', properties: { id: uuid, status: { type: 'string', enum: ['active', 'ignored', 'muted', 'ended'] } }, required: ['id', 'status'] },
      run: async (a) => { await ctx.db.query('UPDATE recurring_items SET status=$2 WHERE id=$1 AND user_id=$3', [a.id, a.status, ctx.userId]); return { ok: true }; } },
  ];

  const recent: number[] = [];

  app.get('/api/mcp/tools', async (req, reply) => {
    const tok = await verifyMcpToken(ctx, req.headers.authorization?.replace(/^Bearer\s+/i, ''));
    if (!tok) return reply.code(401).send({ error: 'unauthorized' });
    const s = (await loadSettings(ctx.db, ctx.userId)).mcp;
    if (!s.enabled) return reply.code(403).send({ error: 'mcp_disabled' });
    return tools.filter((t) => allowed(t, s)).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, write: t.write }));
  });

  function allowed(t: Tool, s: Settings['mcp']): boolean {
    if (t.write && s.readOnly) return false;
    if (t.group === 'read') return true;
    return !!s.groups[t.group as keyof Settings['mcp']['groups']];
  }

  const unauthLogged = new Map<string, number>();
  app.post('/api/mcp/call', async (req, reply) => {
    const started = Date.now();
    const tok = await verifyMcpToken(ctx, req.headers.authorization?.replace(/^Bearer\s+/i, ''));
    const body = (req.body ?? {}) as { tool?: string; args?: Record<string, unknown>; sessionId?: string };
    const log = async (status: string, extra: { kind?: string; result?: unknown; error?: string }) => {
      const ids = new Set<string>();
      if (extra.result !== undefined) collectIds(extra.result, ids);
      const t = tools.find((x) => x.name === body.tool);
      const write = !!t?.write;
      await ctx.db.query(
        `INSERT INTO mcp_audit_log(token_id, session_id, tool, kind, params, scope_summary, viewed_ids, viewed_fields, affected_ids, result_summary, status, error, duration_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [tok?.id ?? null, body.sessionId ?? null, String(body.tool ?? '?'), write ? 'write' : 'read', JSON.stringify(body.args ?? {}),
          `${tok?.name ?? 'לא מזוהה'}: ${body.tool} ${JSON.stringify(body.args ?? {}).slice(0, 200)}`,
          write ? [] : [...ids].slice(0, 5000), extra.result !== undefined ? topFields(extra.result) : [],
          write ? [String(body.args?.id ?? body.args?.linkId ?? '')].filter(Boolean) : [],
          extra.result !== undefined ? JSON.stringify({ size: JSON.stringify(extra.result).length, count: Array.isArray(extra.result) ? extra.result.length : (extra.result as { total?: number })?.total ?? null }) : null,
          status, extra.error ?? null, Date.now() - started]);
    };
    if (!tok) {
      // Log rejected calls at most once a minute per IP, so unauthenticated requests cannot flood the audit log.
      const last = unauthLogged.get(req.ip) ?? 0;
      if (Date.now() - last > 60_000) {
        unauthLogged.set(req.ip, Date.now());
        if (unauthLogged.size > 1000) unauthLogged.clear();
        await log('unauthorized', {});
      }
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const s = (await loadSettings(ctx.db, ctx.userId)).mcp;
    if (!s.enabled) { await log('disabled', {}); return reply.code(403).send({ error: 'mcp_disabled', message: 'MCP כבוי בהגדרות' }); }
    const now = Date.now();
    while (recent.length && now - recent[0]! > 60_000) recent.shift();
    if (recent.length >= s.ratePerMinute) { await log('rate_limited', {}); return reply.code(429).send({ error: 'rate_limited' }); }
    recent.push(now);
    const tool = tools.find((t) => t.name === body.tool);
    if (!tool) { await log('unknown_tool', {}); return reply.code(404).send({ error: 'unknown_tool' }); }
    if (!allowed(tool, s)) { await log('forbidden', {}); return reply.code(403).send({ error: 'forbidden', message: s.readOnly && tool.write ? 'MCP במצב קריאה בלבד' : `הקבוצה "${tool.group}" לא מורשית` }); }
    const parsed = tool.input.safeParse(body.args ?? {});
    if (!parsed.success) { await log('invalid', { error: parsed.error.message }); return reply.code(400).send({ error: 'invalid_args', message: parsed.error.message }); }
    try {
      const result = await tool.run(parsed.data as Record<string, unknown>);
      await log('ok', { result });
      return reply.send({ result });
    } catch (e) {
      const msg = e instanceof UserError ? e.message : 'שגיאה';
      await log('error', { error: (e as Error).message });
      return reply.code(e instanceof UserError ? 400 : 500).send({ error: e instanceof UserError ? e.code : 'internal', message: msg });
    }
  });
}
