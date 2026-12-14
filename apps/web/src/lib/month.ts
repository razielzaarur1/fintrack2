/** Turns one month's ledger rows into what the month screen shows. Works in agorot, so every list adds up exactly. */
export interface MonthEntry {
  txnId: string; date: string; bucket: 'income' | 'expense'; amount: number; categoryId: string | null; isFixed: boolean; isPending: boolean;
  merchantKey: string | null; title: string; installment: { number: number; total: number } | null; accountName: string;
}
export interface Usual { bucket: 'income' | 'expense'; categoryId: string | null; previous: number; average: number }
export interface Group { key: string; categoryId: string | null; title: string; total: number; count: number; entries: MonthEntry[] }
export interface RootGroup extends Group { average: number; previous: number; subs: Group[] }
interface Cat { id: string; parent_id: string | null; name: string }

export const total = (entries: MonthEntry[]): number => entries.reduce((a, e) => a + Math.round(e.amount * 100), 0) / 100;

function groupBy(entries: MonthEntry[], keyOf: (e: MonthEntry) => string, head: (e: MonthEntry) => { categoryId: string | null; title: string }): Group[] {
  const m = new Map<string, MonthEntry[]>();
  for (const e of entries) { const k = keyOf(e); const l = m.get(k); if (l) l.push(e); else m.set(k, [e]); }
  return [...m.entries()].map(([key, list]) => ({ key, ...head(list[0]!), total: total(list), count: new Set(list.map((e) => e.txnId)).size, entries: list })).sort((a, b) => b.total - a.total);
}

/** One row per business (or per payer, for income). */
export const byMerchant = (entries: MonthEntry[]): Group[] => groupBy(entries, (e) => e.merchantKey ?? `name:${e.title}`, (e) => ({ categoryId: e.categoryId, title: e.title }));

/** Main categories, each with its sub-categories and what it usually comes to. */
export function byCategory(entries: MonthEntry[], cats: Map<string, Cat>, usual: Usual[]): RootGroup[] {
  const name = (id: string | null) => (id ? cats.get(id)?.name : null) ?? 'ללא קטגוריה';
  const root = (id: string | null) => (id ? cats.get(id)?.parent_id ?? id : null);
  return groupBy(entries, (e) => root(e.categoryId) ?? '', (e) => ({ categoryId: root(e.categoryId), title: name(root(e.categoryId)) })).map((g) => {
    const u = usual.find((x) => x.bucket === g.entries[0]!.bucket && x.categoryId === g.categoryId);
    return { ...g, average: u?.average ?? 0, previous: u?.previous ?? 0, subs: groupBy(g.entries, (e) => e.categoryId ?? '', (e) => ({ categoryId: e.categoryId, title: name(e.categoryId) })) };
  });
}

/** A change worth a sentence: at least 100 ₪ and 15% away from the usual. */
const notable = (diff: number, average: number) => Math.abs(diff) >= 100 && Math.abs(diff) >= average * 0.15;

/**
 * The main category that went up the most and the one that went down the most. A month still running can already be
 * above the usual, but being below it means nothing yet. A category with no spending at all this month counts as a drop.
 */
export function changes(roots: RootGroup[], usual: Usual[], finished: boolean): { up: { categoryId: string | null; diff: number; average: number } | null; down: { categoryId: string | null; diff: number; average: number } | null } {
  const all = [...roots.map((g) => ({ categoryId: g.categoryId, diff: g.total - g.average, average: g.average })),
    ...usual.filter((u) => u.bucket === 'expense' && !roots.some((g) => g.categoryId === u.categoryId)).map((u) => ({ categoryId: u.categoryId, diff: -u.average, average: u.average }))]
    .filter((x) => x.average > 0 && notable(x.diff, x.average)).sort((a, b) => b.diff - a.diff);
  const first = all[0], last = all.at(-1);
  return { up: first && first.diff > 0 ? first : null, down: finished && last && last.diff < 0 ? last : null };
}
