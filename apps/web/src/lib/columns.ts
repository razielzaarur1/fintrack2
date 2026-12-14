/**
 * Splits cards of different heights into columns: each card, in order, goes to the column that is shortest so
 * far. The first cards stay at the top and the columns end at about the same height.
 */
export function balanceColumns<T>(items: T[], count: number, height: (item: T) => number): T[][] {
  const columns: T[][] = Array.from({ length: Math.max(1, count) }, () => []);
  const used = columns.map(() => 0);
  for (const item of items) {
    const i = used.indexOf(Math.min(...used));
    columns[i]!.push(item);
    used[i]! += height(item);
  }
  return columns;
}
