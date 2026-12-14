/**
 * Real balance (plan §9.10): balance 15,000 with a 10,000 overdraft limit is 15,000 – never
 * 25,000. Some banks report "available" (balance + limit); we remove the limit when the account
 * is marked (or detected) as including it. The available credit is shown separately.
 */
export function realBalance(raw: number, overdraftLimit: number, includesLimit: boolean | null): { actual: number; availableCredit: number | null } {
  const actual = includesLimit ? raw - overdraftLimit : raw;
  return { actual, availableCredit: overdraftLimit > 0 ? actual + overdraftLimit : null };
}

/**
 * Propose whether the scraped balance includes the overdraft limit by comparing it with the
 * balance implied by the transactions (previous known real balance + movements since).
 */
export function detectIncludesLimit(rawNow: number, impliedNow: number, overdraftLimit: number, tolerance = 500): { proposal: boolean | null; detail: string } {
  if (overdraftLimit <= 0) return { proposal: false, detail: 'אין מסגרת מוגדרת' };
  const gap = rawNow - impliedNow;
  if (Math.abs(gap - overdraftLimit) <= tolerance) return { proposal: true, detail: `היתרה שנסרקה גבוהה בדיוק בגובה המסגרת (₪${overdraftLimit / 100})` };
  if (Math.abs(gap) <= tolerance) return { proposal: false, detail: 'היתרה שנסרקה תואמת את התנועות' };
  return { proposal: null, detail: `פער של ₪${gap / 100} – לא ניתן לקבוע אוטומטית` };
}
