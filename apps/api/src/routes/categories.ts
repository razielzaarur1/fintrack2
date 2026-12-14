/**
 * Category tree (ids, so renaming never breaks anything), editable business lists (merchant
 * directory, aliases, card-sector map, term lists) and rules with hit counts and conflicts.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, rebuildLedger, UserError } from '@fintrack/app';
import { cmpForm } from '@fintrack/core';
import { ESSENTIALITY, STATS_BEHAVIORS, TX_KINDS } from '@fintrack/contracts';
import type { ApiDeps } from '../deps.ts';
import { h, parse } from '../http.ts';

const Id = z.object({ id: z.string().uuid() });

export async function categoryRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;

  app.get('/api/categories', h(async () => (await ctx.db.query(
    `SELECT c.id, c.parent_id, c.name, c.name_en, c.system_key, c.stats_behavior, c.essentiality, c.default_fixed, c.is_savings, c.color, c.icon, c.custom_svg, c.sort_order, c.archived_at,
            (SELECT count(*) FROM transactions t WHERE t.category_id = c.id)::int AS txn_count
     FROM categories c WHERE c.user_id=$1 ORDER BY c.parent_id NULLS FIRST, c.sort_order, c.name`, [ctx.userId])).rows));

  const CatBody = z.object({
    name: z.string().min(1).max(60), parentId: z.string().uuid().nullable(), statsBehavior: z.enum(STATS_BEHAVIORS), essentiality: z.enum(ESSENTIALITY),
    defaultFixed: z.boolean(), isSavings: z.boolean(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/), icon: z.string().max(40), customSvg: z.string().max(20000).nullable(), sortOrder: z.number().int(),
  });

  app.post('/api/categories', h(async (req) => {
    const b = parse(CatBody.partial({ statsBehavior: true, essentiality: true, defaultFixed: true, isSavings: true, color: true, icon: true, customSvg: true, sortOrder: true }), req.body);
    const id = (await ctx.db.query<{ id: string }>(
      `INSERT INTO categories(user_id, parent_id, name, stats_behavior, essentiality, default_fixed, is_savings, color, icon, custom_svg, sort_order)
       VALUES ($1,$2,$3,COALESCE($4,'expense'),COALESCE($5,'flexible'),COALESCE($6,false),COALESCE($7,false),COALESCE($8,'#6366f1'),COALESCE($9,'tag'),$10,COALESCE($11,0)) RETURNING id`,
      [ctx.userId, b.parentId, b.name, b.statsBehavior ?? null, b.essentiality ?? null, b.defaultFixed ?? null, b.isSavings ?? null, b.color ?? null, b.icon ?? null, b.customSvg ?? null, b.sortOrder ?? null])).rows[0]!.id;
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'create', entity: 'category', entityId: id, after: b });
    return { id };
  }));

  /** The order of the sub-categories inside one parent (also the order in the category picker). */
  app.post('/api/categories/reorder', h(async (req) => {
    const { parentId, ids } = parse(z.object({ parentId: z.string().uuid(), ids: z.array(z.string().uuid()).min(1).max(500) }), req.body);
    await ctx.db.tx(async (q) => {
      const mine = new Set((await q.query<{ id: string }>('SELECT id FROM categories WHERE user_id=$1 AND parent_id=$2', [ctx.userId, parentId])).rows.map((x) => x.id));
      if (new Set(ids).size !== ids.length || ids.some((id) => !mine.has(id))) throw new UserError('bad_order', 'הרשימה לא תואמת את תתי-הקטגוריות של קטגוריית האב');
      for (const [order, id] of ids.entries()) await q.query('UPDATE categories SET sort_order=$2 WHERE id=$1', [id, order]);
      await audit(q, ctx.userId, { actor: 'web', action: 'reorder', entity: 'category', entityId: parentId, after: { ids } });
    });
    return { ok: true };
  }));

  app.patch('/api/categories/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(CatBody.partial(), req.body);
    const before = (await ctx.db.query<Record<string, unknown>>('SELECT * FROM categories WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
    if (!before) throw new UserError('not_found', 'לא נמצא');
    if (b.parentId === id) throw new UserError('self_parent', 'קטגוריה לא יכולה להיות אבא של עצמה');
    if (b.parentId) {
      // prevent cycles
      let p: string | null = b.parentId;
      while (p) {
        if (p === id) throw new UserError('cycle', 'זה ייצור מעגל בעץ');
        p = (await ctx.db.query<{ parent_id: string | null }>('SELECT parent_id FROM categories WHERE id=$1', [p])).rows[0]?.parent_id ?? null;
      }
    }
    const map: Record<string, string> = { name: 'name', parentId: 'parent_id', statsBehavior: 'stats_behavior', essentiality: 'essentiality', defaultFixed: 'default_fixed', isSavings: 'is_savings', color: 'color', icon: 'icon', customSvg: 'custom_svg', sortOrder: 'sort_order' };
    const keys = Object.keys(b);
    if (keys.length) await ctx.db.query(`UPDATE categories SET ${keys.map((k, i) => `${map[k]}=$${i + 2}`).join(', ')} WHERE id=$1`, [id, ...keys.map((k) => (b as Record<string, unknown>)[k])]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'update', entity: 'category', entityId: id, before, after: b });
    if ('statsBehavior' in b || 'essentiality' in b || 'defaultFixed' in b || 'isSavings' in b || 'parentId' in b) await rebuildLedger(ctx);
    return { ok: true };
  }));

  /** Archive with a mandatory target: every transaction/split/rule/budget moves – nothing is orphaned. */
  app.post('/api/categories/:id/archive', h(async (req) => {
    const { id } = parse(Id, req.params);
    const { moveTo } = parse(z.object({ moveTo: z.string().uuid() }), req.body);
    if (moveTo === id) throw new UserError('same', 'בחר קטגוריית יעד אחרת');
    const c = (await ctx.db.query<{ system_key: string | null }>('SELECT system_key FROM categories WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
    if (!c) throw new UserError('not_found', 'לא נמצא');
    if (c.system_key) throw new UserError('system', 'אי אפשר להעביר לארכיון קטגוריית מערכת');
    const kids = await ctx.db.query('SELECT 1 FROM categories WHERE parent_id=$1 AND archived_at IS NULL', [id]);
    if (kids.rowCount) throw new UserError('has_children', 'יש תתי-קטגוריות – העבר או מחק אותן קודם');
    await ctx.db.tx(async (q) => {
      const moved = (await q.query('UPDATE transactions SET category_id=$2 WHERE category_id=$1', [id, moveTo])).rowCount;
      await q.query('UPDATE transaction_splits SET category_id=$2 WHERE category_id=$1', [id, moveTo]);
      await q.query('UPDATE rules SET category_id=$2 WHERE category_id=$1', [id, moveTo]);
      await q.query('UPDATE merchant_directory SET category_id=$2 WHERE category_id=$1', [id, moveTo]);
      await q.query('UPDATE card_sector_map SET category_id=$2 WHERE category_id=$1', [id, moveTo]);
      await q.query('UPDATE budgets SET category_ids = array_replace(category_ids, $1::uuid, $2::uuid) WHERE $1::uuid = ANY(category_ids)', [id, moveTo]);
      await q.query('DELETE FROM budget_pins WHERE category_id=$1', [id]);
      await q.query('UPDATE categories SET archived_at=now() WHERE id=$1', [id]);
      await audit(q, ctx.userId, { actor: 'web', action: 'archive', entity: 'category', entityId: id, after: { moveTo, moved } });
    });
    await rebuildLedger(ctx);
    return { ok: true };
  }));

  // ── editable lists ──────────────────────────────────────────────────────
  const listTable = { directory: 'merchant_directory', aliases: 'merchant_aliases', sectors: 'card_sector_map', terms: 'term_lists' } as const;
  type ListName = keyof typeof listTable;

  app.get('/api/lists/:list', h(async (req) => {
    const { list } = parse(z.object({ list: z.enum(['directory', 'aliases', 'sectors', 'terms']) }), req.params);
    return (await ctx.db.query(`SELECT * FROM ${listTable[list as ListName]} ORDER BY 2`)).rows;
  }));

  app.post('/api/lists/directory', h(async (req) => {
    const b = parse(z.object({ pattern: z.string().min(2).max(80), matchType: z.enum(['word', 'exact', 'prefix', 'regex']).default('word'), categoryId: z.string().uuid(), ambiguous: z.boolean().default(false) }), req.body);
    if (b.matchType === 'regex') { try { new RegExp(b.pattern, 'u'); } catch { throw new UserError('bad_regex', 'ביטוי רגולרי לא תקין'); } }
    const r = await ctx.db.query<{ id: string }>(`INSERT INTO merchant_directory(pattern, match_type, category_id, ambiguous, source) VALUES ($1,$2,$3,$4,'user')
      ON CONFLICT (pattern, match_type) DO UPDATE SET category_id=EXCLUDED.category_id, ambiguous=EXCLUDED.ambiguous, is_active=true RETURNING id`, [cmpForm(b.pattern), b.matchType, b.categoryId, b.ambiguous]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'upsert', entity: 'directory', entityId: r.rows[0]!.id, after: b });
    return { id: r.rows[0]!.id };
  }));

  app.post('/api/lists/aliases', h(async (req) => {
    const b = parse(z.object({ alias: z.string().min(2).max(80), canonical: z.string().min(2).max(80) }), req.body);
    await ctx.db.query(`INSERT INTO merchant_aliases(alias, canonical, source) VALUES ($1,$2,'user') ON CONFLICT (alias) DO UPDATE SET canonical=EXCLUDED.canonical`, [cmpForm(b.alias), cmpForm(b.canonical)]);
    return { ok: true };
  }));

  app.post('/api/lists/sectors', h(async (req) => {
    const b = parse(z.object({ sector: z.string().min(2).max(80), direction: z.enum(['debit', 'credit', 'any']).default('any'), categoryId: z.string().uuid() }), req.body);
    await ctx.db.query(`INSERT INTO card_sector_map(sector, direction, category_id) VALUES ($1,$2,$3) ON CONFLICT (sector, direction) DO UPDATE SET category_id=EXCLUDED.category_id, is_active=true, also_category_ids='{}'`, [cmpForm(b.sector), b.direction, b.categoryId]);
    return { ok: true };
  }));

  app.post('/api/lists/terms', h(async (req) => {
    const b = parse(z.object({ list: z.enum(['generic_name', 'card_settlement', 'noise_token', 'intermediary', 'refund_word', 'salary_word', 'savings_word', 'securities_word', 'transfer_word', 'cash_word', 'fee_word', 'loan_word', 'credit_line_word', 'city']), term: z.string().min(1).max(60) }), req.body);
    await ctx.db.query(`INSERT INTO term_lists(list, term, source) VALUES ($1,$2,'user') ON CONFLICT (list, term) DO UPDATE SET is_active=true`, [b.list, b.term.toLowerCase()]);
    return { ok: true };
  }));

  app.patch('/api/lists/:list/:id', h(async (req) => {
    const { list, id } = parse(z.object({ list: z.enum(['directory', 'aliases', 'sectors', 'terms']), id: z.string().uuid() }), req.params);
    const { isActive } = parse(z.object({ isActive: z.boolean() }), req.body);
    if (list === 'aliases') throw new UserError('unsupported', 'לכינויים אין השבתה – מחק במקום');
    await ctx.db.query(`UPDATE ${listTable[list as ListName]} SET is_active=$2 WHERE id=$1`, [id, isActive]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: isActive ? 'enable' : 'disable', entity: list, entityId: id });
    return { ok: true };
  }));

  // ── rules ───────────────────────────────────────────────────────────────
  const RuleBody = z.object({
    name: z.string().max(80).nullable().optional(),
    conditions: z.object({
      signature: z.object({ op: z.enum(['exact', 'contains', 'regex']), value: z.string().min(1).max(100) }).optional(),
      direction: z.enum(['debit', 'credit']).optional(), accountIds: z.array(z.string().uuid()).optional(),
      amountMin: z.number().int().min(0).optional(), amountMax: z.number().int().min(0).optional(), memoContains: z.string().max(60).optional(),
      dayFrom: z.number().int().min(1).max(31).optional(), dayTo: z.number().int().min(1).max(31).optional(), kinds: z.array(z.enum(TX_KINDS)).optional(),
    }).refine((c) => Object.keys(c).length > 0, 'כלל חייב לכלול לפחות תנאי אחד'),
    categoryId: z.string().uuid(), priority: z.number().int().default(0), isActive: z.boolean().default(true),
  });

  app.get('/api/rules', h(async () => {
    const rules = (await ctx.db.query<Record<string, unknown>>(`SELECT * FROM rules WHERE user_id=$1 ORDER BY priority DESC, updated_at DESC`, [ctx.userId])).rows;
    // conflicts: same signature condition, different category
    const bySig = new Map<string, Set<string>>();
    for (const r of rules) {
      const sig = (r.conditions as { signature?: { value: string } }).signature?.value;
      if (!sig || !r.is_active) continue;
      const k = cmpForm(sig);
      (bySig.get(k) ?? bySig.set(k, new Set()).get(k)!).add(String(r.category_id));
    }
    return rules.map((r) => {
      const sig = (r.conditions as { signature?: { value: string } }).signature?.value;
      return { ...r, conflict: !!sig && (bySig.get(cmpForm(sig))?.size ?? 0) > 1, dead: !r.last_hit_at || Date.now() - new Date(String(r.last_hit_at)).getTime() > 180 * 86400_000 };
    });
  }));

  app.post('/api/rules', h(async (req) => {
    const b = parse(RuleBody, req.body);
    if (b.conditions.signature?.op === 'regex') { try { new RegExp(b.conditions.signature.value, 'u'); } catch { throw new UserError('bad_regex', 'ביטוי רגולרי לא תקין'); } }
    const id = (await ctx.db.query<{ id: string }>('INSERT INTO rules(user_id, name, conditions, category_id, priority, is_active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [ctx.userId, b.name ?? null, JSON.stringify(b.conditions), b.categoryId, b.priority, b.isActive])).rows[0]!.id;
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'create', entity: 'rule', entityId: id, after: b });
    return { id };
  }));

  app.put('/api/rules/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const b = parse(RuleBody, req.body);
    const before = (await ctx.db.query('SELECT * FROM rules WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
    if (!before) throw new UserError('not_found', 'לא נמצא');
    await ctx.db.query('UPDATE rules SET name=$2, conditions=$3, category_id=$4, priority=$5, is_active=$6, updated_at=now() WHERE id=$1', [id, b.name ?? null, JSON.stringify(b.conditions), b.categoryId, b.priority, b.isActive]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'update', entity: 'rule', entityId: id, before, after: b });
    return { ok: true };
  }));

  app.delete('/api/rules/:id', h(async (req) => {
    const { id } = parse(Id, req.params);
    const before = (await ctx.db.query('SELECT * FROM rules WHERE id=$1 AND user_id=$2', [id, ctx.userId])).rows[0];
    await ctx.db.query('DELETE FROM rules WHERE id=$1 AND user_id=$2', [id, ctx.userId]);
    await audit(ctx.db, ctx.userId, { actor: 'web', action: 'delete', entity: 'rule', entityId: id, before });
    return { ok: true };
  }));
}
