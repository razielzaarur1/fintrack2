/**
 * Built-in statistics (plan §12.2) defined in FinQL – the same language the user and Gemini
 * write, so every built-in number is explainable and verifiable the same way.
 */
import type { AppContext } from './context.ts';

export const SYSTEM_WIDGETS: { key: string; name: string; source: string }[] = [
  { key: 'trend', name: 'הכנסות מול הוצאות – 12 חודשים', source: 'metric "הכנסות מול הוצאות" value sum(earn) + sum(spend) by bucket period last 12 months by month show bar' },
  { key: 'expense_trend', name: 'ממה מורכבות ההוצאות בכל חודש', source: 'metric "הוצאות לפי חודש וקטגוריה" where bucket = expense value sum(spend) by parent_category period last 12 months by month show bar' },
  { key: 'by_parent', name: 'הוצאות לפי קטגוריה (החודש)', source: 'metric "הוצאות לפי קטגוריה" where bucket = expense value sum(spend) by parent_category period this month show pie' },
  { key: 'by_category', name: 'תתי-קטגוריות (החודש)', source: 'metric "תתי-קטגוריות" where bucket = expense value sum(spend) by category period this month show bar limit 15' },
  { key: 'top_merchants', name: 'בתי עסק מובילים (החודש)', source: 'metric "בתי עסק מובילים" where bucket = expense value sum(spend) by merchant period this month show table limit 15' },
  { key: 'daily', name: 'הוצאה יומית', source: 'metric "הוצאה יומית" where bucket = expense value sum(spend) by date period this month show heatmap' },
  // 6 full months are 26 weeks, so ÷ 26 is an average Sunday, Monday… Fixed charges fall on a date, not on a day of the week.
  { key: 'weekday', name: 'יום ממוצע בשבוע – הוצאות משתנות (6 חודשים מלאים)', source: 'metric "הוצאה ביום ממוצע" where bucket = expense and is_fixed = false value sum(spend) / 26 by weekday period last 6 full months show bar' },
  { key: 'fixed_variable', name: 'קבוע מול משתנה', source: 'metric "קבוע מול משתנה" where bucket = expense value sum(spend) by is_fixed period this month show pie' },
  { key: 'essentiality', name: 'הכרחי / חשוב / גמיש', source: 'metric "רמת הכרחיות" where bucket = expense value sum(spend) by essentiality period this month show pie' },
  { key: 'by_account', name: 'לפי חשבון', source: 'metric "לפי חשבון" where bucket = expense value sum(spend) by account period this month show bar' },
  { key: 'category_avg', name: 'ממוצע חודשי לקטגוריה (6 חודשים מלאים)', source: 'metric "ממוצע חודשי לקטגוריה" where bucket = expense value sum(spend) / 6 by category period last 6 full months show table limit 30' },
  { key: 'savings_rate', name: 'שיעור חיסכון (% מההכנסה)', source: 'metric "שיעור חיסכון" value (sum(earn) - sum(spend) + sum(spend where is_savings = true)) / sum(earn) * 100 period last 12 full months by month show line' },
  { key: 'fx_cost', name: 'עלות המרה במט"ח', source: 'metric "עלות המרה" from transactions where status != voided value sum(fx_cost) period last 12 months by month show bar' },
  { key: 'balances', name: 'יתרה אמיתית בסוף כל חודש', source: 'metric "יתרות" from balances value last(balance) by account period last 6 months by month show line' },
  { key: 'installments', name: 'נותר לשלם בתשלומים', source: 'metric "התחייבויות תשלומים" from installments where status = open value sum(remaining) by account period all show bar' },
];

/** Adds built-in widgets that are missing and corrects ones whose formula was fixed. Placement (hidden, order) stays yours, and so does a source you edited. */
export async function ensureSystemWidgets(ctx: AppContext): Promise<void> {
  const have = (await ctx.db.query<{ id: string; name: string; key: string | null; source_text: string; version: number }>(
    `SELECT id, name, placement->>'key' AS key, source_text, version FROM finql_definitions WHERE user_id=$1 AND author='system'`, [ctx.userId])).rows;
  let order = 0;
  for (const w of SYSTEM_WIDGETS) {
    order++;
    const mine = have.filter((h) => (h.key ? h.key === w.key : h.name === w.name));
    for (const h of mine) if (h.version === 1 && (h.source_text !== w.source || h.name !== w.name)) await ctx.db.query('UPDATE finql_definitions SET name=$2, source_text=$3 WHERE id=$1', [h.id, w.name, w.source]);
    if (mine.length) continue;
    await ctx.db.query(`INSERT INTO finql_definitions(user_id, name, source_text, author, placement) VALUES ($1,$2,$3,'system',$4)`,
      [ctx.userId, w.name, w.source, JSON.stringify({ key: w.key, order, visible: true, size: 'm' })]);
  }
}
