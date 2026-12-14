/** In-memory context built from the seed data (category id = category name, for readable asserts). */
import { defaultSettings } from '@fintrack/contracts';
import { seedData } from '@fintrack/db';
import { makeLexicon, type CategoryInfo, type ClassifyContext, type HistoryItem, type Rule } from '../src/index.ts';

export const lex = makeLexicon(
  Object.entries(seedData.SEED_TERMS).flatMap(([list, terms]) => terms.map((term) => ({ list, term }))),
  seedData.SEED_ALIASES.map(([alias, canonical]) => ({ alias, canonical })),
);

export function makeCtx(over: { rules?: Rule[]; history?: Record<string, HistoryItem[]> } = {}): ClassifyContext {
  const categories = new Map<string, CategoryInfo>();
  const bySystemKey = new Map<string, string>();
  const walk = (c: seedData.SeedCategory, parent: seedData.SeedCategory | null, behavior: string) => {
    const b = (c.behavior ?? behavior) as CategoryInfo['behavior'];
    categories.set(c.name, { id: c.name, name: c.name, parentId: parent?.name ?? null, behavior: b, systemKey: c.key ?? null, archived: false });
    if (c.key) bySystemKey.set(c.key, c.name);
    for (const ch of c.children ?? []) walk(ch, c, b);
  };
  for (const c of seedData.SEED_CATEGORIES) walk(c, null, 'expense');
  return {
    categories,
    bySystemKey,
    rules: over.rules ?? [],
    directory: seedData.SEED_DIRECTORY.map(([pattern, cat, amb], i) => ({ id: `d${i}`, pattern, matchType: 'word' as const, categoryId: cat, ambiguous: !!amb })),
    sectors: seedData.SEED_SECTORS.map(([sector, cat, direction]) => ({ sector, categoryId: cat, direction, also: seedData.SEED_SECTOR_ALSO[sector] })),
    history: new Map(Object.entries(over.history ?? {})),
    settings: defaultSettings().classify,
    today: '2026-11-23',
  };
}
