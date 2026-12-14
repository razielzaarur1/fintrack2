/**
 * DEMO DATA – everything here is invented. No real person, account, merchant or amount.
 * The data is generated in the browser from a fixed seed, relative to today's date, so the demo
 * always shows ~26 months of history up to "today".
 */
import { SEED_CATEGORIES, type SeedCategory } from '../../../packages/db/src/seed-data.ts';

// ── tiny helpers ────────────────────────────────────────────────────────────────────

let seed = 20241013;
export function rand(): number {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (a: number, b: number) => a + rand() * (b - a);
const money = (a: number, b: number) => Math.round(between(a, b) * 10) / 10;
const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;

export const pad = (n: number) => String(n).padStart(2, '0');
export const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const addDays = (s: string, n: number) => { const d = new Date(`${s}T12:00:00`); d.setDate(d.getDate() + n); return iso(d); };
export const addMonths = (s: string, n: number) => { const d = new Date(`${s}T12:00:00`); const day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n); const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); d.setDate(Math.min(day, last)); return iso(d); };
export const ymOf = (s: string) => s.slice(0, 7);
export const TODAY = iso(new Date());
const nowTs = () => new Date().toISOString();
export const tsAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

let idn = 0;
export const newId = (p: string) => `${p}-${(++idn).toString(36)}-${Math.floor(rand() * 1e6).toString(36)}`;

// ── categories (the app's own default tree) ─────────────────────────────────────────

export interface Cat {
  id: string; parent_id: string | null; name: string; system_key: string | null; stats_behavior: 'expense' | 'income' | 'exclude';
  essentiality: 'essential' | 'important' | 'flexible'; default_fixed: boolean; is_savings: boolean; color: string; icon: string; sort_order: number; archived_at: string | null; txn_count?: number;
}
export const categories: Cat[] = [];
function addCat(c: SeedCategory, parent: Cat | null, order: number, parentSeed?: SeedCategory) {
  const behavior = c.behavior ?? parentSeed?.behavior ?? 'expense';
  const ess = c.essentiality ?? parentSeed?.essentiality ?? 'flexible';
  const cat: Cat = {
    id: `cat${categories.length + 1}`, parent_id: parent?.id ?? null, name: c.name, system_key: c.key ?? null, stats_behavior: behavior, essentiality: ess,
    default_fixed: c.fixed ?? false, is_savings: c.savings ?? false, icon: c.icon ?? parent?.icon ?? 'tag', color: c.color ?? parent?.color ?? '#6366f1', sort_order: order, archived_at: null,
  };
  categories.push(cat);
  (c.children ?? []).forEach((ch, i) => addCat(ch, cat, i, { ...c, behavior, essentiality: ess }));
}
SEED_CATEGORIES.forEach((c, i) => addCat(c, null, i));
// The technical root ("not counted") is excluded from statistics.
for (const c of categories) {
  const root = c.parent_id ? categories.find((x) => x.id === c.parent_id) : c;
  if (root?.system_key === 'technical_root') c.stats_behavior = 'exclude';
}
export const catByName = (name: string): Cat => {
  const c = categories.find((x) => x.name === name && x.parent_id) ?? categories.find((x) => x.name === name);
  if (!c) throw new Error(`demo: unknown category ${name}`);
  return c;
};
export const catByKey = (key: string): Cat => categories.find((x) => x.system_key === key)!;
export const catById = (id: string | null | undefined) => (id ? categories.find((c) => c.id === id) ?? null : null);

// ── accounts (fictional bank "בנק הדגמה") ──────────────────────────────────────────

export interface Account {
  id: string; kind: string; displayName: string; last4: string | null; currency: string; loginId: string | null; institution: string | null; fundingAccountId: string | null;
  overdraftLimit: number; scrapedBalanceIncludesLimit: boolean | null; lowBalanceThreshold: number | null; includeInStats: boolean; showBalance: boolean; isActive: boolean;
  billingDay: number | null; openingBalance: number; openingBalanceDate: string | null; prepaid: null;
  balance: { balance_raw: string; balance_actual: string; available_credit: string | null; as_of: string } | null;
}
const acc = (a: Partial<Account> & Pick<Account, 'id' | 'kind' | 'displayName'>): Account => ({
  last4: null, currency: 'ILS', loginId: null, institution: null, fundingAccountId: null, overdraftLimit: 0, scrapedBalanceIncludesLimit: null, lowBalanceThreshold: null,
  includeInStats: true, showBalance: true, isActive: true, billingDay: null, openingBalance: 0, openingBalanceDate: null, prepaid: null, balance: null, ...a,
});
export const accounts: Account[] = [
  acc({ id: 'acc-chk', kind: 'checking', displayName: 'עו"ש · בנק הדגמה', last4: '7310', loginId: 'login-bank', institution: 'בנק הדגמה', overdraftLimit: 10000, scrapedBalanceIncludesLimit: true, lowBalanceThreshold: 2000 }),
  acc({ id: 'acc-sav', kind: 'savings', displayName: 'פיקדון חיסכון', last4: '7311', loginId: 'login-bank', institution: 'בנק הדגמה' }),
  acc({ id: 'acc-cc1', kind: 'credit_card', displayName: 'כרטיס כחול · 4417', last4: '4417', loginId: 'login-card', institution: 'כרטיסי הדגמה', fundingAccountId: 'acc-chk', billingDay: 10 }),
  acc({ id: 'acc-cc2', kind: 'credit_card', displayName: 'כרטיס ירוק · 9052', last4: '9052', loginId: 'login-card', institution: 'כרטיסי הדגמה', fundingAccountId: 'acc-chk', billingDay: 2 }),
];
export const accById = (id: string) => accounts.find((a) => a.id === id)!;

// ── trips ──────────────────────────────────────────────────────────────────────────

export interface Trip { id: string; name: string; destination: string | null; start_date: string; end_date: string; auto_tag_foreign: boolean; currency: string; rate: number }
const firstOfStart = (() => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 26); return iso(d); })();
export const START = firstOfStart;
/** Trips placed relative to today: ~16 months ago (abroad), ~10 months ago (domestic), ~2 months ago (abroad). */
const tripAt = (monthsAgo: number, day: number, len: number) => { const s = addMonths(`${ymOf(TODAY)}-${pad(day)}`, -monthsAgo); return { start: s, end: addDays(s, len) }; };
export const trips: Trip[] = [
  { id: 'trip-1', name: 'חופשה באיים היווניים', destination: 'יוון', ...(() => { const t = tripAt(16, 9, 8); return { start_date: t.start, end_date: t.end }; })(), auto_tag_foreign: true, currency: 'EUR', rate: 3.98 },
  { id: 'trip-2', name: 'סופ"ש בדרום', destination: 'אילת', ...(() => { const t = tripAt(10, 12, 3); return { start_date: t.start, end_date: t.end }; })(), auto_tag_foreign: false, currency: 'ILS', rate: 1 },
  { id: 'trip-3', name: 'טיול בצפון פורטוגל', destination: 'פורטוגל', ...(() => { const t = tripAt(2, 5, 7); return { start_date: t.start, end_date: t.end }; })(), auto_tag_foreign: true, currency: 'EUR', rate: 3.91 },
];

// ── transactions ───────────────────────────────────────────────────────────────────

export interface Txn {
  id: string; accountId: string; date: string; postedDate: string | null; amount: number; currency: string; originalAmount: number | null; originalCurrency: string | null;
  fx: { applied: number | null; reference: number | null; spreadPct: number | null; costIls: number | null } | null;
  status: 'pending' | 'posted' | 'voided'; kind: string; categoryId: string | null; categorySource: string; confidence: number | null;
  isReviewed: boolean; isFlagged: boolean; isExcluded: boolean; installment: { number: number; total: number; planId: string | null } | null; tripId: string | null;
  merchant: string | null; description: string | null; memo: string | null; userDescription: string | null; sector: string | null; recurringId: string | null;
  notes: { id: string; body: string | null; createdAt: string }[]; history: { ts: string; actor: string; actorName: string | null; action: string; before: unknown; after: unknown }[];
  splits: { id: string; amount: number; categoryId: string | null; note: string | null }[];
}
export const txns: Txn[] = [];

function addTxn(t: Partial<Txn> & Pick<Txn, 'accountId' | 'date' | 'amount' | 'merchant'> & { cat?: string | null }): Txn {
  const { cat, ...rest } = t;
  const c = cat === undefined ? null : cat === null ? catByKey('uncategorized') : catByName(cat);
  const old = t.date < addDays(TODAY, -21);
  const x: Txn = {
    id: newId('t'), postedDate: t.date, currency: 'ILS', originalAmount: null, originalCurrency: null, fx: null, status: 'posted', kind: t.amount > 0 ? 'income' : 'purchase',
    categoryId: c?.id ?? null, categorySource: cat === null ? 'default' : 'evidence', confidence: cat === null ? 0 : between(0.82, 0.99), isReviewed: old || rand() < 0.4, isFlagged: false, isExcluded: false,
    installment: null, tripId: null, description: null, memo: null, userDescription: null, sector: null, recurringId: null, notes: [], history: [], splits: [], ...rest,
  };
  if (x.date > addDays(TODAY, -3) && accById(x.accountId).kind === 'credit_card') { x.status = 'pending'; x.postedDate = null; }
  x.amount = Math.round(x.amount * 100) / 100;
  txns.push(x);
  return x;
}

/** Variable spending: [merchant, category, card, times per month, min, max]. */
const VARIABLE: [string, string, string, number, number, number][] = [
  ['סופר השכונה', 'סופר ומכולת', 'acc-cc1', 5, 140, 620],
  ['מרכול הגבעה', 'סופר ומכולת', 'acc-cc2', 2.5, 45, 260],
  ['פירות וירקות השוק', 'סופר ומכולת', 'acc-cc1', 2, 40, 170],
  ['מאפיית בוקר טוב', 'סופר ומכולת', 'acc-cc2', 3, 18, 75],
  ['בית קפה נוף', 'בתי קפה', 'acc-cc2', 4, 24, 78],
  ['מסעדת הגפן', 'מסעדות ופאבים', 'acc-cc1', 1, 190, 430],
  ['פיצה על האש', 'מזון מהיר ומשלוחים', 'acc-cc2', 1.2, 69, 145],
  ['משלוחים בקליק', 'מזון מהיר ומשלוחים', 'acc-cc1', 2, 55, 165],
  ['תחנת דלק הצפון', 'דלק וטעינה', 'acc-cc1', 3, 190, 380],
  ['כרטיס תחבורה חכם', 'תחבורה ציבורית', 'acc-cc2', 2, 50, 100],
  ['חניון מרכז העיר', 'חנייה', 'acc-cc2', 2, 14, 48],
  ['בית מרקחת השקד', 'בתי מרקחת', 'acc-cc1', 1.2, 35, 190],
  ['אופנת עונה', 'בגדים והנעלה', 'acc-cc1', 0.6, 120, 640],
  ['שופ-און ליין', 'קניות אונליין', 'acc-cc2', 1.1, 59, 420],
  ['בית וכלים', 'אחזקת בית', 'acc-cc1', 0.5, 45, 380],
  ['קולנוע הכוכבים', 'הופעות וקולנוע', 'acc-cc2', 0.6, 58, 130],
  ['חנות הספרים הקטנה', 'ספרים ומוזיקה', 'acc-cc2', 0.35, 49, 160],
  ['מתנות ושמחות', 'מתנות ואירועים', 'acc-cc1', 0.6, 100, 450],
  ['חנות החיות הטובה', 'חיות מחמד', 'acc-cc1', 1, 75, 210],
  ['ניקוי יבש הכוכב', 'ניקיון וכביסה', 'acc-cc2', 0.4, 40, 120],
  ['מספרת סטייל', 'טיפולי יופי וקוסמטיקה', 'acc-cc2', 0.7, 70, 180],
];

/** Fixed charges: [merchant, category, account, day, amount, every N months, jitter]. */
const FIXED: [string, string, string, number, number, number, number][] = [
  ['שכר דירה – העברה למשכיר', 'דמי שכירות', 'acc-chk', 1, 5400, 1, 0],
  ['ועד הבית', 'ועד בית', 'acc-chk', 3, 250, 1, 0],
  ['עיריית הדגמה – ארנונה', 'ארנונה', 'acc-chk', 15, 780, 2, 0],
  ['ספק החשמל – חשבון דו-חודשי', 'חשמל', 'acc-chk', 20, 560, 2, 190],
  ['תאגיד המים העירוני', 'מים', 'acc-chk', 22, 210, 2, 45],
  ['תקשורת אחת – סלולר ואינטרנט', 'טלפון ואינטרנט', 'acc-cc1', 6, 149, 1, 0],
  ['סטרים+ מנוי חודשי', 'מנויים דיגיטליים', 'acc-cc2', 8, 39.9, 1, 0],
  ['מוזיקה ללא הפסקה', 'מנויים דיגיטליים', 'acc-cc2', 12, 19.9, 1, 0],
  ['מכון כושר אנרגיה', 'כושר', 'acc-cc1', 4, 249, 1, 0],
  ['ביטוח רכב – פוליסת הדגמה', 'ביטוח רכב', 'acc-cc1', 17, 312, 1, 0],
  ['ביטוח בריאות משלים', 'ביטוחי בריאות וחיים', 'acc-chk', 25, 128, 1, 0],
  ['עמלת ניהול חשבון', 'עמלות', 'acc-chk', 28, 12.9, 1, 0],
];

function monthsFrom(start: string, end: string): string[] {
  const out: string[] = [];
  for (let m = start.slice(0, 7); m <= end.slice(0, 7); m = addMonths(`${m}-01`, 1).slice(0, 7)) out.push(m);
  return out;
}
const months = monthsFrom(START, TODAY);
const dayIn = (ym: string, d: number) => { const last = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate(); return `${ym}-${pad(Math.min(d, last))}`; };
const inPast = (d: string) => d <= TODAY;

// Recurring ids (for the cash-flow screen).
export interface Recurring { id: string; name: string; kind: string; direction: 'debit' | 'credit'; day: number; amount: number; min: number; max: number; account: string; every: number; categoryId: string }
export const recurring: Recurring[] = FIXED.map(([name, cat, account, day, amount, every, jit], i) => ({ id: `rec-${i + 1}`, name, kind: 'fixed', direction: 'debit', day, amount, min: amount - jit, max: amount + jit, account, every, categoryId: catByName(cat).id }));
recurring.push({ id: 'rec-sav', name: 'הפקדה לחיסכון', kind: 'savings', direction: 'debit', day: 11, amount: 1500, min: 1500, max: 1500, account: 'acc-chk', every: 1, categoryId: catByKey('savings').id });

const SALARY = 'משכורת – אלפא מערכות בע"מ';
export const SALARY_NAME = SALARY;

for (const [mi, ym] of months.entries()) {
  const seasonal = [1.05, 0.95, 1, 1.05, 1, 1.02, 1.12, 1.15, 1.08, 1.1, 0.98, 1.06][Number(ym.slice(5, 7)) - 1]!;
  const raise = mi >= 14 ? 1.06 : 1;
  // income
  const payDay = dayIn(ym, 9 + Math.floor(rand() * 2));
  if (inPast(payDay)) addTxn({ accountId: 'acc-chk', date: payDay, amount: money(16900, 17300) * raise, merchant: SALARY, cat: 'משכורת', kind: 'income', isReviewed: true });
  if (ym.endsWith('-03') && inPast(dayIn(ym, 9))) addTxn({ accountId: 'acc-chk', date: dayIn(ym, 9), amount: 6200, merchant: 'מענק שנתי – אלפא מערכות', cat: 'משכורת', kind: 'income' });
  if (mi % 3 === 1) { const d = dayIn(ym, 18); if (inPast(d)) addTxn({ accountId: 'acc-chk', date: d, amount: money(1400, 3600), merchant: 'עבודות פרילנס – עיצוב', cat: 'הכנסה מעסק', kind: 'income' }); }
  if (ym.endsWith('-06')) { const d = dayIn(ym, 23); if (inPast(d)) addTxn({ accountId: 'acc-chk', date: d, amount: money(900, 1800), merchant: 'החזר מס הכנסה', cat: 'החזרים והטבות', kind: 'income' }); }
  // fixed
  for (const [i, [name, cat, account, day, amount, every, jit]] of FIXED.entries()) {
    if (mi % every !== 0) continue;
    const d = dayIn(ym, day);
    if (!inPast(d)) continue;
    const t = addTxn({ accountId: account, date: d, amount: -(amount + (jit ? between(-jit, jit) * seasonal : 0)), merchant: name, cat, recurringId: `rec-${i + 1}`, isReviewed: true });
    if (cat === 'עמלות') t.kind = 'fee';
  }
  const sd = dayIn(ym, 11);
  if (inPast(sd)) addTxn({ accountId: 'acc-chk', date: sd, amount: -1500, merchant: 'הפקדה לפיקדון חיסכון', cat: 'חיסכון והשקעות', kind: 'savings_deposit', recurringId: 'rec-sav', isReviewed: true });
  // variable
  for (const [name, cat, account, perMonth, lo, hi] of VARIABLE) {
    const n = Math.max(0, Math.round(perMonth * seasonal + between(-0.6, 0.6)));
    for (let k = 0; k < n; k++) {
      const d = dayIn(ym, 1 + Math.floor(rand() * 28));
      if (!inPast(d)) continue;
      addTxn({ accountId: account, date: d, amount: -money(lo, hi) * seasonal, merchant: name, cat });
    }
  }
  // occasional
  if (rand() < 0.25) { const d = dayIn(ym, 1 + Math.floor(rand() * 27)); if (inPast(d)) addTxn({ accountId: 'acc-chk', date: d, amount: -pick([200, 300, 400, 500]), merchant: 'משיכת מזומן – כספומט', cat: 'משיכת מזומן', kind: 'cash_withdrawal' }); }
  if (rand() < 0.3) { const d = dayIn(ym, 1 + Math.floor(rand() * 27)); if (inPast(d)) addTxn({ accountId: 'acc-cc1', date: d, amount: -money(90, 260), merchant: 'מרפאת הבריאות', cat: 'קופת חולים ורופאים' }); }
  if (mi % 6 === 2) { const d = dayIn(ym, 14); if (inPast(d)) addTxn({ accountId: 'acc-cc1', date: d, amount: -money(280, 650), merchant: 'מרפאת שיניים חיוך', cat: 'רפואת שיניים' }); }
  if (mi % 8 === 5) { const d = dayIn(ym, 21); if (inPast(d)) addTxn({ accountId: 'acc-cc1', date: d, amount: -money(650, 1900), merchant: 'מוסך הגליל', cat: 'מוסך ואחזקה' }); }
  if (mi % 12 === 7) { const d = dayIn(ym, 16); if (inPast(d)) addTxn({ accountId: 'acc-chk', date: d, amount: -1240, merchant: 'רישוי רכב שנתי', cat: 'רישוי וטסט' }); }
  if (rand() < 0.15) { const d = dayIn(ym, 1 + Math.floor(rand() * 27)); if (inPast(d)) addTxn({ accountId: 'acc-cc2', date: d, amount: money(40, 220), merchant: 'שופ-און ליין', cat: 'קניות אונליין', kind: 'refund' }); }
  if (rand() < 0.2) { const d = dayIn(ym, 1 + Math.floor(rand() * 27)); if (inPast(d)) addTxn({ accountId: 'acc-chk', date: d, amount: -pick([100, 180, 250]), merchant: 'תרומה – עמותת הדגמה', cat: 'דת ותרומות' }); }
}

// Installment deals: [merchant, category, card, months ago, total, payments].
export interface Plan { id: string; merchant: string; account: string; dealDate: string; total: number; payments: number; categoryId: string }
export const plans: Plan[] = [];
for (const [merchant, cat, account, ago, total, payments] of [
  ['רהיטי העמק', 'ריהוט לבית', 'acc-cc1', 21, 7200, 12],
  ['אלקטרו פלוס', 'אלקטרוניקה', 'acc-cc1', 13, 4800, 12],
  ['מחשבים ועוד', 'אלקטרוניקה', 'acc-cc2', 7, 6000, 10],
  ['מטבחים ומכשירים', 'אחזקת בית', 'acc-cc2', 3, 2400, 6],
] as [string, string, string, number, number, number][]) {
  const deal = addMonths(`${ymOf(TODAY)}-14`, -ago);
  const plan: Plan = { id: newId('plan'), merchant, account, dealDate: deal, total, payments, categoryId: catByName(cat).id };
  plans.push(plan);
  for (let k = 0; k < payments; k++) {
    const d = addMonths(deal, k);
    if (!inPast(d)) break;
    addTxn({ accountId: account, date: d, amount: -(total / payments), merchant, cat, installment: { number: k + 1, total: payments, planId: plan.id }, originalAmount: -total, originalCurrency: 'ILS', isReviewed: true });
  }
}

// Trips: flights before, spending abroad during.
for (const trip of trips) {
  if (trip.currency === 'EUR') {
    const flight = addDays(trip.start_date, -55);
    if (inPast(flight)) addTxn({ accountId: 'acc-cc1', date: flight, amount: -money(2900, 3600), merchant: 'טיסות כנף – הזמנה מקוונת', cat: 'טיסות', tripId: trip.id, isReviewed: true });
    const hotel = addDays(trip.start_date, -40);
    if (inPast(hotel)) addTxn({ accountId: 'acc-cc1', date: hotel, amount: -money(2400, 3800), merchant: 'לינה בקליק – הזמנת מלון', cat: 'לינה', tripId: trip.id, originalAmount: -money(620, 900), originalCurrency: 'EUR', isReviewed: true });
    const SPOTS: [string, string, number, number][] = [['Taverna Delfini', 'מסעדות ופאבים', 28, 95], ['Mini Market Sol', 'סופר ומכולת', 9, 46], ['Museu da Cidade', 'אטרקציות', 12, 35], ['Cafe Aurora', 'בתי קפה', 5, 18], ['Rent-a-Car Demo', 'השכרת רכב', 180, 260], ['Boat Tours Azul', 'אטרקציות', 40, 90]];
    for (let d = trip.start_date; d <= trip.end_date && inPast(d); d = addDays(d, 1)) {
      const n = 1 + Math.floor(rand() * 3);
      for (let k = 0; k < n; k++) {
        const [m, cat, lo, hi] = pick(SPOTS);
        const eur = money(lo, hi);
        const applied = trip.rate * 1.025;
        addTxn({ accountId: 'acc-cc1', date: d, amount: -(eur * applied), merchant: m, cat, tripId: trip.id, originalAmount: -eur, originalCurrency: 'EUR', currency: 'ILS', fx: { applied, reference: trip.rate, spreadPct: 2.5, costIls: Math.round(eur * (applied - trip.rate) * 100) / 100 } });
      }
    }
  } else {
    const hotel = addDays(trip.start_date, -20);
    if (inPast(hotel)) addTxn({ accountId: 'acc-cc2', date: hotel, amount: -money(1600, 2200), merchant: 'מלון החוף הדרומי', cat: 'לינה', tripId: trip.id, isReviewed: true });
    for (let d = trip.start_date; d <= trip.end_date && inPast(d); d = addDays(d, 1)) {
      addTxn({ accountId: 'acc-cc2', date: d, amount: -money(120, 380), merchant: pick(['מסעדת המפרץ', 'גלידה ים', 'שוק האומנים']), cat: pick(['מסעדות ופאבים', 'בתי קפה', 'חופשות - שונות']), tripId: trip.id });
    }
  }
}

// A few transactions waiting for review (recent, unclear).
for (const [days, merchant, amount, cat, conf] of [
  [2, 'ת.ב.ע תשלומים 88213', -184, null, 0],
  [4, 'א.ר. שיווק בע"מ', -76.5, 'קניות - שונות', 0.41],
  [6, 'PAYNET *DEMOSTORE', -129, 'קניות אונליין', 0.55],
  [9, 'העברה מאת דנה כ.', 350, null, 0],
  [12, 'קיוסק הפינה', -32, 'מזון מהיר ומשלוחים', 0.48],
  [15, 'ש.מ. שירותים 4471', -260, null, 0],
] as [number, string, number, string | null, number][]) {
  const t = addTxn({ accountId: amount > 0 ? 'acc-chk' : 'acc-cc2', date: addDays(TODAY, -days), amount, merchant, cat: cat === null && amount > 0 ? 'הכנסה לא מסווגת' : cat });
  t.confidence = conf; t.isReviewed = false; t.categorySource = cat ? 'evidence' : 'default';
  if (amount > 0 && cat === null) t.categorySource = 'default';
}

// Card settlements on the checking account: what each card charged in its cycle.
txns.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
for (const card of accounts.filter((a) => a.kind === 'credit_card')) {
  for (const ym of months) {
    const charge = dayIn(ym, card.billingDay!);
    if (!inPast(charge)) continue;
    const from = addMonths(charge, -1), to = addDays(charge, -1);
    const sum = txns.filter((t) => t.accountId === card.id && t.date >= from && t.date <= to && t.status !== 'voided').reduce((a, t) => a + t.amount, 0);
    if (sum >= 0) continue;
    addTxn({ accountId: 'acc-chk', date: charge, amount: sum, merchant: `חיוב ${card.displayName}`, cat: 'חיוב כרטיס אשראי', kind: 'card_settlement', isReviewed: true, categorySource: 'structural', confidence: 1 });
  }
}
for (const t of txns) if (t.date < addDays(TODAY, -21)) t.isReviewed = t.isReviewed || t.categorySource !== 'default';
txns.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

// Some notes and history so the drawer has content.
for (const t of txns.filter((x) => x.merchant === 'מוסך הגליל').slice(0, 2)) t.notes.push({ id: newId('n'), body: 'טיפול 30,000 ק"מ + החלפת בלמים', createdAt: `${t.date}T18:20:00Z` });
for (const t of txns.slice(0, 400)) if (t.categorySource === 'evidence' && rand() < 0.05) { t.history.push({ ts: `${t.date}T20:00:00Z`, actor: 'web', actorName: 'אני', action: 'set_category', before: { categoryId: null }, after: { categoryId: t.categoryId } }); t.categorySource = 'manual'; t.confidence = 1; }
const flag = txns.find((t) => t.merchant === 'אופנת עונה'); if (flag) flag.isFlagged = true;

// ── balances ───────────────────────────────────────────────────────────────────────

/** End-of-day balances for the checking account, computed from its own transactions. */
export function balanceSeries(accountId: string, opening: number): { date: string; balance: number }[] {
  const mine = txns.filter((t) => t.accountId === accountId && t.status !== 'voided').slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  const out: { date: string; balance: number }[] = [];
  let bal = opening;
  let i = 0;
  for (let d = START; d <= TODAY; d = addDays(d, 1)) {
    while (i < mine.length && mine[i]!.date <= d) bal += mine[i++]!.amount;
    out.push({ date: d, balance: Math.round(bal * 100) / 100 });
  }
  return out;
}
const OPENING = 9200;
export const checkingSeries = balanceSeries('acc-chk', OPENING);
export const savingsSeries = (() => { const deposits = txns.filter((t) => t.kind === 'savings_deposit'); return checkingSeries.map((p) => ({ date: p.date, balance: 24000 + 1500 * deposits.filter((d) => d.date <= p.date).length })); })();
function setBalance(a: Account, bal: number, limit: number | null) {
  a.balance = { balance_raw: String(bal + (a.overdraftLimit || 0)), balance_actual: bal.toFixed(2), available_credit: limit === null ? null : String(limit), as_of: tsAgo(95) };
}
setBalance(accById('acc-chk'), checkingSeries.at(-1)!.balance, accById('acc-chk').overdraftLimit);
setBalance(accById('acc-sav'), savingsSeries.at(-1)!.balance, null);
accById('acc-chk').openingBalance = OPENING; accById('acc-chk').openingBalanceDate = START;
for (const c of accounts.filter((a) => a.kind === 'credit_card')) {
  const open = txns.filter((t) => t.accountId === c.id && t.date >= addMonths(TODAY, -1)).reduce((a, t) => a + t.amount, 0);
  c.balance = { balance_raw: open.toFixed(2), balance_actual: open.toFixed(2), available_credit: String(Math.round(18000 + open)), as_of: tsAgo(95) };
  c.showBalance = false;
}

export const now = nowTs;
