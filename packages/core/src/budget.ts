/**
 * Budget suggestions, plan checker and the aggregate the monthly coach (Gemini) receives
 * (plan §11.5). The checker is deterministic; the coach only phrases advice over these numbers.
 */
import { median } from './money.ts';

export interface MonthlyCategoryTotals {
  categoryId: string;
  name: string;
  essentiality: 'essential' | 'important' | 'flexible';
  isFixed: boolean;
  isSavings?: boolean;
  months: Record<string, number>;      // monthKey → spend (positive agorot)
}

const shekels = (agorot: number) => `₪${Math.round(agorot / 100).toLocaleString('en-US')}`;
const TEN = 1000; // ten shekels, in agorot

export interface CategoryStats {
  /** What a normal month costs: the median, or – for spending that appears in half the months or fewer – the average. */
  typical: number;
  median: number;
  min: number;
  max: number;
  activeMonths: number;
  irregular: boolean;
}

/** A month in which refunds exceeded the spending counts as zero spending, never as negative. */
export function categoryStats(months: Record<string, number>, monthKeys: string[]): CategoryStats {
  const values = monthKeys.map((k) => Math.max(0, months[k] ?? 0));
  const activeMonths = values.filter((v) => v > 0).length;
  const irregular = activeMonths > 0 && activeMonths * 2 <= monthKeys.length;
  const med = median(values);
  const average = values.length ? Math.round(values.reduce((a, v) => a + v, 0) / values.length) : 0;
  return { typical: irregular ? average : med, median: med, min: values.length ? Math.min(...values) : 0, max: values.length ? Math.max(...values) : 0, activeMonths, irregular };
}

export interface BudgetSuggestion extends CategoryStats {
  categoryId: string;
  name: string;
  suggested: number;
  /** Essential, fixed, savings or pinned by you: the plan never cuts it. */
  isProtected: boolean;
  /** You set this amount yourself; history does not change it. */
  pinned: boolean;
  /** Cut further than a normal saving cut, only so the plan fits the income – check that it is realistic. */
  deep: boolean;
  explanation: string;
}

export interface PlanWarning {
  categoryId: string | null;
  level: 'warning' | 'info';
  message: string;
}

export interface BudgetPlan {
  months: string[];
  items: BudgetSuggestion[];
  income: number;
  savingsPct: number;
  typicalTotal: number;
  total: number;
  /** income − total: what the plan leaves for savings (negative = the plan spends more than comes in). */
  left: number;
  notes: PlanWarning[];
}

/**
 * What may be cut, and in which order. A step takes categories of one kind down to a share of a normal month,
 * only as far as needed.
 *
 *   1. To reach the savings target, gently: flexible to 60%, important to 85%.
 *   2. If the plan is still above the INCOME, the savings target is given up and the cuts go deeper, step by step,
 *      so that the plan fits whenever that is arithmetically possible. Deep cuts are marked.
 *
 * Never changed: amounts you pinned, and fixed bills that are essential or important (rent, insurance…).
 */
type CutClass = 'flexible' | 'important' | 'essential' | 'fixedFlexible' | 'savings';
type Step = [CutClass, floor: number];
const GENTLE: Step[] = [['flexible', 0.6], ['important', 0.85]];
const TO_FIT: Step[] = [['flexible', 0.3], ['fixedFlexible', 0.5], ['important', 0.65], ['essential', 0.85], ['flexible', 0], ['fixedFlexible', 0], ['important', 0.4], ['savings', 0]];
/** Below these shares of a normal month a cut counts as deep. */
const GENTLE_FLOOR: Record<CutClass, number> = { flexible: 0.6, important: 0.85, essential: 1, fixedFlexible: 1, savings: 1 };

function cutClass(x: { pinned: boolean; isFixed: boolean; isSavings: boolean; essentiality: MonthlyCategoryTotals['essentiality'] }): CutClass | null {
  if (x.pinned) return null;
  if (x.isSavings) return 'savings';
  if (x.isFixed) return x.essentiality === 'flexible' ? 'fixedFlexible' : null;
  return x.essentiality;
}

/**
 * A plan that fits the income. Every category starts from what it normally costs (flexible ones 10% lower) and is
 * then cut by the steps above. When even that is not enough – pinned amounts and fixed bills alone exceed the
 * income – the plan says so, with the numbers, instead of presenting an overspending plan as if it were fine.
 *
 * `pins` (category → agorot) are amounts you fixed, for what history cannot know yet (a new daycare fee that
 * only appears in the last months). They are taken as they are and the other categories are fitted around them.
 */
export function buildBudgetPlan(rows: MonthlyCategoryTotals[], monthKeys: string[], income: number, savingsPct = 10, pins: Record<string, number> = {}): BudgetPlan {
  const items = rows.map((r) => {
    const st = categoryStats(r.months, monthKeys);
    const pin = pins[r.categoryId];
    const pinned = pin !== undefined;
    const isProtected = pinned || r.essentiality === 'essential' || r.isFixed || !!r.isSavings;
    const base = pinned ? pin : isProtected ? Math.ceil(st.typical / TEN) * TEN : Math.floor((r.essentiality === 'flexible' ? st.typical * 0.9 : st.typical) / TEN) * TEN;
    return { ...st, categoryId: r.categoryId, name: r.name, essentiality: r.essentiality, isFixed: r.isFixed, isSavings: !!r.isSavings, isProtected, pinned, deep: false, suggested: base, explanation: '' };
  }).filter((x) => x.typical > 0 || x.pinned);

  const sum = () => items.reduce((a, x) => a + x.suggested, 0);
  const available = income - Math.round((income * savingsPct) / 100);
  const cut = ([kind, floor]: Step, limit: number) => {
    const over = sum() - limit;
    if (over <= 0) return;
    const group = items.filter((x) => cutClass(x) === kind);
    const room = group.map((x) => Math.max(0, x.suggested - Math.ceil((x.typical * floor) / TEN) * TEN));
    const all = room.reduce((a, v) => a + v, 0);
    if (!all) return;
    const share = Math.min(1, over / all);
    group.forEach((x, i) => { x.suggested -= Math.min(room[i]!, Math.ceil((room[i]! * share) / TEN) * TEN); });
  };
  if (income > 0) {
    for (const step of GENTLE) cut(step, available);
    // Deeper cuts only help someone if they actually reach the income; otherwise the gentle plan is the honest one.
    // The least the plan can come to: every category at the lowest share any step may take it to.
    const least = items.reduce((a, x) => {
      const kind = cutClass(x);
      if (!kind) return a + x.suggested;
      const floor = Math.min(...TO_FIT.filter(([k]) => k === kind).map(([, f]) => f));
      return a + Math.min(x.suggested, Math.ceil((x.typical * floor) / TEN) * TEN);
    }, 0);
    if (least <= income) for (const step of TO_FIT) cut(step, income);
  }
  for (const x of items) {
    const kind = cutClass(x);
    x.deep = !!kind && x.typical > 0 && x.suggested < Math.floor((x.typical * GENTLE_FLOOR[kind]) / TEN) * TEN;
  }

  for (const x of items) {
    const change = x.typical ? Math.round((1 - x.suggested / x.typical) * 100) : 0;
    const normal = x.irregular
      ? `לא כל חודש (${x.activeMonths} מתוך ${monthKeys.length}) – ממוצע ${shekels(x.typical)} לחודש`
      : `חודש רגיל ${shekels(x.typical)}`;
    if (x.pinned) { x.explanation = `קבעת בעצמך ${shekels(x.suggested)}. ${x.typical > 0 ? `בהיסטוריה: ${normal}` : 'אין לה הוצאות בחודשים האלה'}`; continue; }
    if (x.deep) { x.explanation = `${normal}. קיצוץ עמוק של ${change}% כדי להיכנס להכנסה – בדוק שזה אפשרי`; continue; }
    x.explanation = x.isProtected ? `${normal}. ${x.isSavings ? 'חיסכון' : 'הכרחי או קבוע'} – לא מקוצץ`
      : change > 0 ? `${normal}. מוצע ${change}% פחות` : `${normal}. נשאר כרגיל`;
  }
  items.sort((a, b) => b.suggested - a.suggested);

  const total = sum();
  const typicalTotal = items.reduce((a, x) => a + x.typical, 0);
  const left = income - total;
  const notes: PlanWarning[] = [];
  if (monthKeys.length < 3) notes.push({ categoryId: null, level: 'info', message: `התוכנית מבוססת על ${monthKeys.length} חודשים בלבד, ולכן היא פחות אמינה.` });
  if (income <= 0) {
    notes.push({ categoryId: null, level: 'warning', message: 'לא נמצאה הכנסה בחודשים האחרונים. הזן הכנסה חודשית צפויה כדי שהתוכנית תתאים אליה.' });
  } else if (left < 0) {
    const locked = items.filter((x) => cutClass(x) === null).sort((a, b) => b.suggested - a.suggested);
    const pinnedSum = locked.filter((x) => x.pinned).reduce((a, x) => a + x.suggested, 0);
    const billsSum = locked.filter((x) => !x.pinned).reduce((a, x) => a + x.suggested, 0);
    notes.push({ categoryId: null, level: 'warning', message: `אי אפשר לבנות תוכנית שנכנסת בהכנסה: התוכנית גבוהה מההכנסה ב-${shekels(-left)}. מה שקיבעת (${shekels(pinnedSum)}) והחשבונות הקבועים (${shekels(billsSum)}) לא משתנים, ויחד עם המינימום להוצאות ההכרחיות הם יותר ממה שנכנס. הגדולים: ${locked.slice(0, 4).map((x) => `${x.name} ${shekels(x.suggested)}`).join(', ')}. כדי לאזן: להקטין אחד מהם, או לעדכן את ההכנסה אם היא גבוהה יותר מ-${shekels(income)}.` });
  } else {
    const deep = items.filter((x) => x.deep).sort((a, b) => (b.typical - b.suggested) - (a.typical - a.suggested));
    if (deep.length) {
      notes.push({ categoryId: null, level: 'warning', message: `התוכנית נכנסת בהכנסה, אבל רק עם קיצוצים עמוקים ב-${deep.length} קטגוריות (מסומנות "קיצוץ עמוק"). הגדולים: ${deep.slice(0, 4).map((x) => `${x.name} מ-${shekels(x.typical)} ל-${shekels(x.suggested)}`).join(', ')}. אם משהו לא מציאותי, קבע לו סכום ריאלי: ההפרש יחושב מקטגוריות אחרות, או שהתוכנית תגיד שאין מאיפה.` });
    }
    if (left < income - available) {
      notes.push({ categoryId: null, level: 'info', message: `התוכנית משאירה ${shekels(left)} לחיסכון (${Math.floor((left / income) * 100)}%) ולא ${savingsPct}%.` });
    }
  }
  return { months: monthKeys, items: items.map(({ essentiality: _e, isSavings: _s, isFixed: _f, ...x }) => x), income, savingsPct, typicalTotal, total, left, notes };
}

export function checkBudgetPlan(
  plan: { categoryId: string; amount: number }[],
  rows: MonthlyCategoryTotals[],
  monthKeys: string[],
  expectedIncome: number,
  pinned: ReadonlySet<string> = new Set(),
): PlanWarning[] {
  const out: PlanWarning[] = [];
  const byId = new Map(rows.map((r) => [r.categoryId, r]));
  let total = 0;
  for (const p of plan) {
    total += p.amount;
    const r = byId.get(p.categoryId);
    if (!r || pinned.has(p.categoryId)) continue; // an amount you fixed is not compared with history
    const st = categoryStats(r.months, monthKeys);
    if (!st.typical) continue;
    const active = monthKeys.map((k) => r.months[k] ?? 0).filter((v) => v > 0);
    const lowest = Math.min(...active);
    if (r.essentiality === 'essential' && !st.irregular && p.amount < lowest) {
      out.push({ categoryId: p.categoryId, level: 'warning', message: `"${r.name}": תקציב ${shekels(p.amount)} לא מציאותי – בחודשים האחרונים לא ירדת מתחת ל-${shekels(lowest)}` });
    } else if (p.amount < st.typical * 0.6 - TEN) {
      out.push({ categoryId: p.categoryId, level: 'info', message: `"${r.name}": ${Math.round((1 - p.amount / st.typical) * 100)}% פחות מחודש רגיל (${shekels(st.typical)}) – אפשרי, אבל דורש שינוי הרגלים` });
    }
    if (p.amount > st.typical * 1.15 && p.amount - st.typical > 5000) {
      out.push({ categoryId: p.categoryId, level: 'info', message: `"${r.name}": גבוה מחודש רגיל (${shekels(st.typical)}) ב-${shekels(p.amount - st.typical)} שאפשר להעביר לחיסכון` });
    }
  }
  if (expectedIncome > 0 && total > expectedIncome) {
    out.push({ categoryId: null, level: 'warning', message: `סך התקציבים ${shekels(total)} גבוה מההכנסה הצפויה ${shekels(expectedIncome)}: לפי התוכנית תוציא ${shekels(total - expectedIncome)} יותר ממה שנכנס בכל חודש` });
  }
  return out;
}

export interface CoachInput {
  months: string[];
  income: Record<string, number>;
  expense: Record<string, number>;
  byEssentiality: Record<'essential' | 'important' | 'flexible', Record<string, number>>;
  topFlexible: { name: string; avg: number; lastMonth: number }[];
  savingsShare: number;
}

/** Aggregates only – the coach never receives raw transactions. */
export function coachInput(rows: MonthlyCategoryTotals[], months: string[], income: Record<string, number>): CoachInput {
  const expense: Record<string, number> = {};
  const byEss: CoachInput['byEssentiality'] = { essential: {}, important: {}, flexible: {} };
  for (const r of rows) for (const k of months) {
    const v = r.months[k] ?? 0;
    expense[k] = (expense[k] ?? 0) + v;
    byEss[r.essentiality][k] = (byEss[r.essentiality][k] ?? 0) + v;
  }
  const last = months[months.length - 1]!;
  const topFlexible = rows
    .filter((r) => r.essentiality === 'flexible')
    .map((r) => ({ name: r.name, avg: Math.round(months.reduce((s, k) => s + (r.months[k] ?? 0), 0) / months.length), lastMonth: r.months[last] ?? 0 }))
    .filter((r) => r.avg > 0)
    .sort((a, b) => b.avg - a.avg)
    .slice(0, 12);
  const totalInc = months.reduce((s, k) => s + (income[k] ?? 0), 0);
  const totalExp = months.reduce((s, k) => s + (expense[k] ?? 0), 0);
  return { months, income, expense, byEssentiality: byEss, topFlexible, savingsShare: totalInc ? Number(((totalInc - totalExp) / totalInc).toFixed(3)) : 0 };
}

/**
 * What is actually sent to the coach: whole SHEKELS. Everything inside the app is in agorot, and sending agorot
 * made the coach report every amount 100 times too big.
 */
export function coachInShekels(c: CoachInput): CoachInput {
  const sh = (v: number) => Math.round(v / 100);
  const map = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, sh(v)]));
  return {
    months: c.months, income: map(c.income), expense: map(c.expense), savingsShare: c.savingsShare,
    byEssentiality: { essential: map(c.byEssentiality.essential), important: map(c.byEssentiality.important), flexible: map(c.byEssentiality.flexible) },
    topFlexible: c.topFlexible.map((f) => ({ name: f.name, avg: sh(f.avg), lastMonth: sh(f.lastMonth) })),
  };
}

export interface CoachRecommendation { category: string; currentAvg: number; suggested: number; monthlySaving: number; why: string }

/** The coach chooses a category and a target; today's amount and the saving are OURS, never the model's. */
export function groundRecommendations(advice: unknown, sent: CoachInput): CoachRecommendation[] {
  const list = (advice as { recommendations?: { category?: string; suggested?: number; why?: string }[] })?.recommendations ?? [];
  return list.flatMap((r) => {
    const mine = sent.topFlexible.find((f) => f.name === String(r.category ?? '').trim());
    const target = Number(r.suggested);
    if (!mine || !Number.isFinite(target) || target < 0 || target >= mine.avg) return [];
    return [{ category: mine.name, currentAvg: mine.avg, suggested: Math.round(target), monthlySaving: mine.avg - Math.round(target), why: String(r.why ?? '').slice(0, 300) }];
  });
}
