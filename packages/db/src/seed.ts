/** Idempotent bootstrap: owner user, default categories, editable lists, institutions, settings. */
import { defaultSettings, SETTINGS_GROUPS } from '@fintrack/contracts';
import type { Queryable } from './client.ts';
import { SEED_ALIASES, SEED_CATEGORIES, SEED_DIRECTORY, SEED_INSTITUTIONS, SEED_SECTOR_ALSO, SEED_SECTORS, SEED_TERMS, type SeedCategory } from './seed-data.ts';

export async function seedGlobal(q: Queryable): Promise<void> {
  for (const i of SEED_INSTITUTIONS) {
    await q.query(
      `INSERT INTO institutions(code, name_he, kind, login_fields) VALUES ($1,$2,$3,$4)
       ON CONFLICT (code) DO NOTHING`,
      [i.code, i.name, i.kind, JSON.stringify(i.fields)],
    );
  }
  for (const [list, terms] of Object.entries(SEED_TERMS)) {
    for (const term of terms) {
      await q.query(`INSERT INTO term_lists(list, term) VALUES ($1,$2) ON CONFLICT (list, term) DO NOTHING`, [list, term]);
    }
  }
  for (const [alias, canonical] of SEED_ALIASES) {
    await q.query(`INSERT INTO merchant_aliases(alias, canonical) VALUES ($1,$2) ON CONFLICT (alias) DO NOTHING`, [alias, canonical]);
  }
}

async function insertCategory(q: Queryable, userId: string, c: SeedCategory, parentId: string | null, order: number, parent?: SeedCategory): Promise<void> {
  const behavior = c.behavior ?? parent?.behavior ?? 'expense';
  const ess = c.essentiality ?? parent?.essentiality ?? 'flexible';
  const existing = await q.query<{ id: string }>(
    `SELECT id FROM categories WHERE user_id=$1 AND COALESCE(parent_id,'00000000-0000-0000-0000-000000000000'::uuid)=COALESCE($2::uuid,'00000000-0000-0000-0000-000000000000'::uuid) AND name=$3`,
    [userId, parentId, c.name],
  );
  let id = existing.rows[0]?.id;
  if (!id) {
    const r = await q.query<{ id: string }>(
      `INSERT INTO categories(user_id, parent_id, name, system_key, stats_behavior, essentiality, default_fixed, is_savings, icon, color, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [userId, parentId, c.name, c.key ?? null, behavior, ess, c.fixed ?? false, c.savings ?? false, c.icon ?? parent?.icon ?? 'tag', c.color ?? parent?.color ?? '#6366f1', order],
    );
    id = r.rows[0]!.id;
  }
  let i = 0;
  for (const child of c.children ?? []) await insertCategory(q, userId, child, id, i++, { ...c, behavior, essentiality: ess });
}

export async function seedUser(q: Queryable, userId: string): Promise<void> {
  let order = 0;
  for (const c of SEED_CATEGORIES) await insertCategory(q, userId, c, null, order++);
  const cats = new Map(
    (await q.query<{ id: string; name: string }>(`SELECT id, name FROM categories WHERE user_id=$1 AND parent_id IS NOT NULL`, [userId])).rows.map((r) => [r.name, r.id]),
  );
  const cat = (name: string) => {
    const id = cats.get(name);
    if (!id) throw new Error(`seed references unknown category "${name}"`);
    return id;
  };
  for (const [pattern, name, ambiguous] of SEED_DIRECTORY) {
    await q.query(
      `INSERT INTO merchant_directory(pattern, match_type, category_id, ambiguous) VALUES ($1,'word',$2,$3) ON CONFLICT (pattern, match_type) DO NOTHING`,
      [pattern, cat(name), ambiguous ?? false],
    );
  }
  for (const [sector, name, direction] of SEED_SECTORS) {
    await q.query(`INSERT INTO card_sector_map(sector, direction, category_id) VALUES ($1,$2,$3) ON CONFLICT (sector, direction) DO NOTHING`, [sector, direction, cat(name)]);
    // Filled once. A category you renamed or removed is simply left out of the list.
    const also = (SEED_SECTOR_ALSO[sector] ?? []).flatMap((n) => cats.get(n) ?? []);
    await q.query('UPDATE card_sector_map SET also_category_ids=$3::uuid[] WHERE sector=$1 AND direction=$2 AND also_category_ids IS NULL', [sector, direction, also]);
  }
  const defaults = defaultSettings();
  for (const g of SETTINGS_GROUPS) {
    await q.query(`INSERT INTO settings(user_id, grp, value) VALUES ($1,$2,$3) ON CONFLICT (user_id, grp) DO NOTHING`, [userId, g, JSON.stringify(defaults[g])]);
  }
}

/** Returns the owner user id, creating and seeding it on first run. */
export async function bootstrap(q: Queryable): Promise<string> {
  await seedGlobal(q);
  const u = await q.query<{ id: string }>(`SELECT id FROM users ORDER BY created_at LIMIT 1`);
  let userId = u.rows[0]?.id;
  if (!userId) userId = (await q.query<{ id: string }>(`INSERT INTO users(display_name) VALUES ('owner') RETURNING id`)).rows[0]!.id;
  await seedUser(q, userId);
  return userId;
}
