/**
 * Pie math in one tested place. Amounts keep their sign: a category whose refunds exceed its purchases is
 * negative, gets no slice, is listed as a credit, and REDUCES the total – the same total as everywhere else.
 */
export interface PieRow { key: string | null; name: string; value: number }
export interface PieSlice { key: string | null; label: string; value: number; color: string; /** exactly the groups behind this row */ keys: (string | null)[]; title: string }

export function pieSlices(input: PieRow[], colorOf: (row: PieRow, index: number) => string, otherColor: string, max = 7): PieSlice[] {
  let rows = input.filter((r) => Math.abs(r.value) >= 0.005);
  // A metric that is negative throughout (summing raw debit amounts) is simply shown by size.
  if (rows.length && rows.every((r) => r.value < 0)) rows = rows.map((r) => ({ ...r, value: -r.value }));
  const sorted = [...rows].sort((a, b) => b.value - a.value);
  const positive = sorted.filter((r) => r.value > 0);
  const slices: PieSlice[] = positive.slice(0, max).map((r, i) => ({ key: r.key, label: r.name, value: r.value, color: colorOf(r, i), keys: [r.key], title: r.name }));
  const rest = positive.slice(max);
  if (rest.length) {
    slices.push({
      key: null, label: rest.length === 1 ? rest[0]!.name : `אחר (${rest.length})`, value: rest.reduce((a, r) => a + r.value, 0),
      color: otherColor, keys: rest.map((r) => r.key), title: `אחר: ${rest.map((r) => r.name).join(', ')}`,
    });
  }
  for (const r of sorted.filter((x) => x.value < 0)) slices.push({ key: r.key, label: r.name, value: r.value, color: 'var(--good)', keys: [r.key], title: `${r.name} (זיכוי)` });
  return slices;
}

/** Total shown in the middle (net) and the base for percentages (what was actually spent, without the credits). */
export function pieTotals(values: number[]): { net: number; gross: number } {
  const round = (x: number) => Math.round(x * 100) / 100;
  return { net: round(values.reduce((a, v) => a + v, 0)), gross: round(values.reduce((a, v) => a + Math.max(0, v), 0)) };
}
