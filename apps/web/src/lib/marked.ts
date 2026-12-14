/** The total of the transactions that were marked, in agorot so it adds up exactly. Currencies are never mixed. */
export interface MarkedTotal { currency: string; net: number; out: number; in: number }

export function markedTotals(rows: Iterable<{ amount: number; currency: string }>): MarkedTotal[] {
  const m = new Map<string, { out: number; in: number }>();
  for (const r of rows) {
    const t = m.get(r.currency) ?? m.set(r.currency, { out: 0, in: 0 }).get(r.currency)!;
    const v = Math.round(r.amount * 100);
    if (v < 0) t.out += v; else t.in += v;
  }
  return [...m].map(([currency, t]) => ({ currency, net: (t.out + t.in) / 100, out: t.out / 100, in: t.in / 100 })).sort((a, b) => Number(b.currency === 'ILS') - Number(a.currency === 'ILS'));
}
