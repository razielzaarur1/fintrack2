/**
 * Default data inserted once per user. Everything here is editable in the UI afterwards –
 * nothing in the engines depends on these exact names (only on `system_key`).
 */
import type { Essentiality, StatsBehavior } from '@fintrack/contracts';

export interface SeedCategory {
  name: string;
  key?: string;               // system_key (stable handle)
  behavior?: StatsBehavior;
  essentiality?: Essentiality;
  fixed?: boolean;
  savings?: boolean;
  icon?: string;
  color?: string;
  children?: SeedCategory[];
}

const E = 'essential' as const;
const I = 'important' as const;
const F = 'flexible' as const;

export const SEED_CATEGORIES: SeedCategory[] = [
  {
    name: 'הכנסות', key: 'income_root', behavior: 'income', icon: 'wallet', color: '#0ca30c',
    children: [
      { name: 'משכורת', key: 'salary', behavior: 'income', fixed: true },
      { name: 'קצבה או מלגה', key: 'allowance', behavior: 'income', fixed: true },
      { name: 'הכנסה מנכס', behavior: 'income' },
      { name: 'הכנסה מעסק', behavior: 'income' },
      { name: 'דיווידנדים ורווחים', behavior: 'income' },
      { name: 'החזרים והטבות', behavior: 'income' },
      { name: 'הכנסה לא מסווגת', key: 'income_unclassified', behavior: 'income' },
    ],
  },
  {
    name: 'משק בית', icon: 'home', color: '#3987e5', essentiality: E,
    children: [
      { name: 'דמי שכירות', key: 'rent', essentiality: E, fixed: true },
      { name: 'משכנתא', essentiality: E, fixed: true },
      { name: 'ארנונה', essentiality: E, fixed: true },
      { name: 'ועד בית', essentiality: E, fixed: true },
      { name: 'חשמל', essentiality: E, fixed: true },
      { name: 'מים', essentiality: E, fixed: true },
      { name: 'גז והסקה', essentiality: E, fixed: true },
      { name: 'טלפון ואינטרנט', essentiality: E, fixed: true },
      { name: 'ביטוח דירה', essentiality: E, fixed: true },
      { name: 'אחזקת בית', essentiality: I },
      { name: 'ניקיון וכביסה', essentiality: I },
      { name: 'גינון ונוי', essentiality: F },
      { name: 'משק בית - שונות', essentiality: I },
    ],
  },
  {
    name: 'קניות', icon: 'shopping-bag', color: '#d55181', essentiality: F,
    children: [
      { name: 'סופר ומכולת', key: 'groceries', essentiality: E },
      { name: 'ריהוט לבית', essentiality: F },
      { name: 'אלקטרוניקה', essentiality: F },
      { name: 'בגדים והנעלה', essentiality: I },
      { name: 'קניות אונליין', essentiality: F },
      { name: 'תכשיטים ושעונים', essentiality: F },
      { name: 'טבק ועישון', essentiality: F },
      { name: 'קניות - שונות', essentiality: F },
    ],
  },
  {
    name: 'רכב ותחבורה', icon: 'car', color: '#d95926', essentiality: I,
    children: [
      { name: 'דלק וטעינה', essentiality: I },
      { name: 'תחבורה ציבורית', essentiality: I },
      { name: 'מוניות', essentiality: F },
      { name: 'חנייה', essentiality: I },
      { name: 'כבישי אגרה', essentiality: I },
      { name: 'מוסך ואחזקה', essentiality: I },
      { name: 'ביטוח רכב', essentiality: E, fixed: true },
      { name: 'רישוי וטסט', essentiality: E },
      { name: 'השכרת רכב', essentiality: F },
      { name: 'קנסות', essentiality: F },
      { name: 'תחבורה - שונות', essentiality: I },
    ],
  },
  {
    name: 'בריאות וטיפוח', icon: 'heart', color: '#e66767', essentiality: I,
    children: [
      { name: 'קופת חולים ורופאים', essentiality: E },
      { name: 'בתי מרקחת', essentiality: I },
      { name: 'רפואת שיניים', essentiality: I },
      { name: 'אופטיקה', essentiality: I },
      { name: 'ביטוחי בריאות וחיים', essentiality: E, fixed: true },
      { name: 'רפואה משלימה', essentiality: F },
      { name: 'טיפולי יופי וקוסמטיקה', essentiality: F },
      { name: 'כושר', essentiality: F, fixed: true },
      { name: 'בריאות - שונות', essentiality: I },
    ],
  },
  {
    name: 'משפחה והשכלה', icon: 'users', color: '#199e70', essentiality: I,
    children: [
      { name: 'גן ובית ספר', essentiality: E, fixed: true },
      { name: 'השכלה גבוהה', essentiality: I },
      { name: 'חוגים וקייטנות', essentiality: F },
      { name: 'בייביסיטר', essentiality: I },
      { name: 'מוצרים לגיל הרך', essentiality: I },
      { name: 'תמיכה ומזונות', essentiality: E, fixed: true },
      { name: 'חיות מחמד', essentiality: I },
      { name: 'משפחה - שונות', essentiality: I },
    ],
  },
  {
    name: 'אוכלים בחוץ', icon: 'utensils', color: '#c98500', essentiality: F,
    children: [
      { name: 'מסעדות ופאבים', essentiality: F },
      { name: 'בתי קפה', essentiality: F },
      { name: 'מזון מהיר ומשלוחים', essentiality: F },
      { name: 'אוכלים בחוץ - שונות', essentiality: F },
    ],
  },
  {
    name: 'פנאי ותרבות', icon: 'ticket', color: '#9085e9', essentiality: F,
    children: [
      { name: 'הופעות וקולנוע', essentiality: F },
      { name: 'מנויים דיגיטליים', key: 'subscriptions', essentiality: F, fixed: true },
      { name: 'מתנות ואירועים', essentiality: F },
      { name: 'תחביבים וספורט', essentiality: F },
      { name: 'ספרים ומוזיקה', essentiality: F },
      { name: 'פנאי - שונות', essentiality: F },
    ],
  },
  {
    name: 'חופשות וטיולים', icon: 'plane', color: '#2aa7c4', essentiality: F,
    children: [
      { name: 'טיסות', essentiality: F },
      { name: 'לינה', essentiality: F },
      { name: 'אטרקציות', essentiality: F },
      { name: 'חופשות - שונות', essentiality: F },
    ],
  },
  {
    name: 'פיננסי', icon: 'landmark', color: '#6c84b8', essentiality: E,
    children: [
      { name: 'חיסכון והשקעות', key: 'savings', essentiality: E, fixed: true, savings: true },
      { name: 'פנסיה וגמל', key: 'pension', essentiality: E, fixed: true, savings: true },
      { name: 'פירעון הלוואה', key: 'loan_repayment', essentiality: E, fixed: true },
      { name: 'עמלות', key: 'fees', essentiality: I },
      { name: 'ריביות', key: 'interest', essentiality: E },
      { name: 'מיסים ורשויות', essentiality: E },
      { name: 'פיננסי - שונות', essentiality: I },
    ],
  },
  {
    name: 'שונות', icon: 'more-horizontal', color: '#7d879c', essentiality: F,
    children: [
      { name: 'משיכת מזומן', key: 'cash', essentiality: I },
      { name: 'דת ותרומות', essentiality: F },
      { name: 'שירותים מקצועיים', essentiality: I },
      { name: 'דואר ומשלוחים', essentiality: I },
      { name: 'הימורים', essentiality: F },
      { name: 'הוצאות שונות', essentiality: F },
      { name: 'ללא סיווג', key: 'uncategorized', essentiality: F },
    ],
  },
  {
    // Technical money movements. `exclude` = never counted in income/expense.
    name: 'העברות (לא נספר)', key: 'technical_root', behavior: 'exclude', icon: 'repeat', color: '#5b6478',
    children: [
      { name: 'חיוב כרטיס אשראי', key: 'card_settlement', behavior: 'exclude' },
      { name: 'העברה בין חשבונות', key: 'own_transfer', behavior: 'exclude' },
      { name: 'טעינת כרטיס נטען', key: 'prepaid_load', behavior: 'exclude' },
      { name: 'הלוואה שהתקבלה', key: 'loan_received', behavior: 'exclude' },
      { name: 'הגדלת מסגרת', key: 'credit_line', behavior: 'exclude' },
      { name: 'תיקון יתרה', key: 'adjustment', behavior: 'exclude' },
    ],
  },
];

/** Editable term lists used by normalization and kind detection. All lower-case. */
export const SEED_TERMS: Record<string, string[]> = {
  generic_name: ['העברה', 'הוראת קבע', 'הו"ק', 'תשלום', 'זיכוי', 'חיוב', 'הפקדה', 'בית עסק', 'העברה מהחשבון', 'העברה לחשבון', 'משיכה', 'payment', 'transfer', 'purchase', 'pos', 'עסקה'],
  card_settlement: [
    'חיוב כרטיס', 'כרטיסי אשראי', 'חיוב כרטיסי', 'כרטיס חיוב', 'הו"ק כרטיס', 'הוק כרטיס', 'הוראת קבע כרטיס',
    'כ.אשראי', 'חיוב כ.אשראי', 'סך חיוב', 'חיוב חשבון כרטיס', 'ח-ן כרטיס', 'העברה לכרטיס', 'ישראכרט', 'isracard',
    'ויזה כאל', 'כאל', 'cal', 'מקס איט', 'מקס פיננסים', 'max', 'מקס', 'לאומי קארד', 'אמריקן אקספרס', 'american express', 'דיינרס', 'diners',
  ],
  noise_token: ['בע"מ', 'בעמ', 'ltd', 'inc', 'llc', 'בע מ', 'סניף', 'מס', 'קופה', 'www', 'com', 'co', 'il'],
  intermediary: ['paypal', 'google', 'apple.com/bill', 'apple.com', 'amzn', 'amazon', 'sq', 'sumup', 'pp'],
  refund_word: ['זיכוי', 'ביטול', 'החזר', 'refund', 'reversal', 'credit'],
  salary_word: ['משכורת', 'שכר', 'salary', 'payroll'],
  savings_word: ['פנסיה', 'גמל', 'השתלמות', 'פיקדון', 'פקדון', 'חיסכון', 'קופת גמל', 'קרן השתלמות', 'השקעה', 'ני"ע', 'ניירות ערך'],
  // Buying securities, as the banks shorten it. Only the purchase itself: commissions and custody fees are fees.
  securities_word: ['נע-קניה', 'נע-קנייה', 'נע קניה', 'נע קנייה', 'ני"ע-קניה', 'ני"ע-קנייה', 'ני"ע קניה', 'ני"ע קנייה', 'קניית ני"ע', 'קנית ני"ע', 'קנית ניירות ערך', 'רכישת ני"ע', 'קניית ניירות ערך', 'רכישת ניירות ערך'],
  transfer_word: ['העברה', 'העב.', 'transfer', 'העברה מהחשבון', 'העברה לחשבון', 'העברה עצמית'],
  cash_word: ['משיכת מזומן', 'משיכה מכספומט', 'כספומט', 'מזומן', 'atm', 'cash withdrawal'],
  fee_word: ['עמלה', 'עמלת', 'דמי ניהול', 'דמי כרטיס', 'fee', 'commission'],
  loan_word: ['הלוואה', 'הלואה', 'loan'],
  credit_line_word: ['הגדלת מסגרת', 'מסגרת אשראי'],
  city: ['תל אביב', 'ת"א', 'ירושלים', 'חיפה', 'ראשון לציון', 'פתח תקווה', 'אשדוד', 'נתניה', 'באר שבע', 'חולון', 'בני ברק', 'רמת גן', 'אשקלון', 'רחובות', 'בת ים', 'הרצליה', 'כפר סבא', 'רעננה', 'מודיעין', 'tel aviv', 'jerusalem', 'haifa'],
};

export interface SeedInstitution {
  code: string;
  name: string;
  kind: 'bank' | 'credit_card' | 'other';
  fields: string[];
}

/** israeli-bank-scrapers company ids + their login fields. */
export const SEED_INSTITUTIONS: SeedInstitution[] = [
  { code: 'hapoalim', name: 'בנק הפועלים', kind: 'bank', fields: ['userCode', 'password'] },
  { code: 'leumi', name: 'בנק לאומי', kind: 'bank', fields: ['username', 'password'] },
  { code: 'discount', name: 'בנק דיסקונט', kind: 'bank', fields: ['id', 'password', 'num'] },
  { code: 'mercantile', name: 'בנק מרכנתיל', kind: 'bank', fields: ['id', 'password', 'num'] },
  { code: 'mizrahi', name: 'בנק מזרחי טפחות', kind: 'bank', fields: ['username', 'password'] },
  { code: 'otsarHahayal', name: 'בנק אוצר החייל', kind: 'bank', fields: ['username', 'password'] },
  { code: 'union', name: 'בנק איגוד', kind: 'bank', fields: ['username', 'password'] },
  { code: 'beinleumi', name: 'הבינלאומי', kind: 'bank', fields: ['username', 'password'] },
  { code: 'massad', name: 'בנק מסד', kind: 'bank', fields: ['username', 'password'] },
  { code: 'yahav', name: 'בנק יהב', kind: 'bank', fields: ['username', 'nationalID', 'password'] },
  { code: 'pagi', name: 'בנק פאג"י', kind: 'bank', fields: ['username', 'password'] },
  { code: 'oneZero', name: 'וואן זירו', kind: 'bank', fields: ['email', 'password', 'phoneNumber'] },
  { code: 'visaCal', name: 'כאל', kind: 'credit_card', fields: ['username', 'password'] },
  { code: 'max', name: 'מקס', kind: 'credit_card', fields: ['username', 'password'] },
  { code: 'isracard', name: 'ישראכרט', kind: 'credit_card', fields: ['id', 'card6Digits', 'password'] },
  { code: 'amex', name: 'אמריקן אקספרס', kind: 'credit_card', fields: ['id', 'card6Digits', 'password'] },
  { code: 'beyahadBishvilha', name: 'ביחד בשבילך', kind: 'credit_card', fields: ['id', 'password'] },
  { code: 'behatsdaa', name: 'בהצדעה', kind: 'credit_card', fields: ['id', 'password'] },
];

/**
 * Merchant directory: [pattern, sub-category name, ambiguous?]. Patterns are matched on the
 * normalized text with word boundaries. Short/ambiguous words (hot, yes, ace, bug, ten, דן, מיקה,
 * 019, 012, ביט) are deliberately absent – they caused the old misclassifications.
 * More specific patterns are listed before general ones only for readability; the engine itself
 * prefers the longest match.
 */
export const SEED_DIRECTORY: [string, string, boolean?][] = [
  // groceries
  ['שופרסל', 'סופר ומכולת'], ['shufersal', 'סופר ומכולת'], ['רמי לוי', 'סופר ומכולת'], ['rami levy', 'סופר ומכולת'],
  ['יוחננוף', 'סופר ומכולת'], ['טיב טעם', 'סופר ומכולת'], ['ויקטורי', 'סופר ומכולת'], ['יינות ביתן', 'סופר ומכולת'],
  ['מחסני השוק', 'סופר ומכולת'], ['קרפור', 'סופר ומכולת'], ['carrefour', 'סופר ומכולת'], ['אושר עד', 'סופר ומכולת'],
  ['חצי חינם', 'סופר ומכולת'], ['פרשמרקט', 'סופר ומכולת'], ['am pm', 'סופר ומכולת'], ['מגה בעיר', 'סופר ומכולת'],
  ['סטופ מרקט', 'סופר ומכולת'], ['קינג סטור', 'סופר ומכולת'], ['מעיין 2000', 'סופר ומכולת'],
  // eating out
  ['wolt', 'מזון מהיר ומשלוחים'], ['וולט', 'מזון מהיר ומשלוחים'], ['10bis', 'מזון מהיר ומשלוחים'], ['תן ביס', 'מזון מהיר ומשלוחים'],
  ['מקדונלדס', 'מזון מהיר ומשלוחים'], ['mcdonalds', 'מזון מהיר ומשלוחים'], ['בורגר קינג', 'מזון מהיר ומשלוחים'],
  ['burger king', 'מזון מהיר ומשלוחים'], ['דומינוס', 'מזון מהיר ומשלוחים'], ['פיצה האט', 'מזון מהיר ומשלוחים'], ['kfc', 'מזון מהיר ומשלוחים'],
  ['ארומה', 'בתי קפה'], ['aroma', 'בתי קפה'], ['קפה קפה', 'בתי קפה'], ['לנדוור', 'בתי קפה'], ['גרג', 'בתי קפה'],
  ['קפה גרג', 'בתי קפה'], ['רולדין', 'בתי קפה'], ['גולדה', 'מסעדות ופאבים'], ['בנדיקט', 'מסעדות ופאבים'],
  // fuel & transport
  ['פזומט', 'דלק וטעינה'], ['סונול', 'דלק וטעינה'], ['sonol', 'דלק וטעינה'], ['דור אלון', 'דלק וטעינה'], ['dor alon', 'דלק וטעינה'],
  ['delek', 'דלק וטעינה'], ['תחנת דלק', 'דלק וטעינה'], ['yellow', 'דלק וטעינה'], ['פז yellow', 'דלק וטעינה'], ['תן דלק', 'דלק וטעינה'],
  ['פנגו', 'חנייה'], ['pango', 'חנייה'], ['סלופארק', 'חנייה'], ['cellopark', 'חנייה'], ['חניון', 'חנייה'], ['אחוזות החוף', 'חנייה'],
  ['כביש 6', 'כבישי אגרה'], ['דרך ארץ', 'כבישי אגרה'], ['נתיב מהיר', 'כבישי אגרה'], ['מנהרות הכרמל', 'כבישי אגרה'],
  ['רב קו', 'תחבורה ציבורית'], ['רב-קו', 'תחבורה ציבורית'], ['rav kav', 'תחבורה ציבורית'], ['רכבת ישראל', 'תחבורה ציבורית'], ['moovit', 'תחבורה ציבורית'],
  ['gett', 'מוניות'], ['yango', 'מוניות'], ['uber', 'מוניות'],
  ['משרד התחבורה', 'רישוי וטסט'], ['מכון רישוי', 'רישוי וטסט'],
  // health
  ['סופר פארם', 'בתי מרקחת'], ['super pharm', 'בתי מרקחת'], ['superpharm', 'בתי מרקחת'], ['be פארם', 'בתי מרקחת'], ['ניו פארם', 'בתי מרקחת'],
  ['מכבי', 'קופת חולים ורופאים', true], ['כללית', 'קופת חולים ורופאים', true], ['מאוחדת', 'קופת חולים ורופאים', true], ['לאומית', 'קופת חולים ורופאים', true],
  ['אסותא', 'קופת חולים ורופאים', true], ['הולמס פלייס', 'כושר'], ['holmes place', 'כושר'], ['גו אקטיב', 'כושר'],
  ['הלפרין', 'אופטיקה'], ['אופטיקנה', 'אופטיקה'], ['קרולינה למקה', 'אופטיקה'],
  // shopping
  ['זארה', 'בגדים והנעלה'], ['zara', 'בגדים והנעלה'], ['קסטרו', 'בגדים והנעלה'], ['castro', 'בגדים והנעלה'], ['h&m', 'בגדים והנעלה'],
  ['פול אנד בר', 'בגדים והנעלה'], ['ברשקה', 'בגדים והנעלה'], ['bershka', 'בגדים והנעלה'], ['רנואר', 'בגדים והנעלה'], ['טרמינל x', 'בגדים והנעלה'],
  ['terminal x', 'בגדים והנעלה'], ['נייקי', 'בגדים והנעלה'], ['nike', 'בגדים והנעלה'], ['אדידס', 'בגדים והנעלה'], ['adidas', 'בגדים והנעלה'],
  ['פוקס הום', 'ריהוט לבית'], ['shein', 'קניות אונליין'], ['שיין', 'קניות אונליין'], ['aliexpress', 'קניות אונליין'], ['עליאקספרס', 'קניות אונליין'],
  ['temu', 'קניות אונליין'], ['asos', 'קניות אונליין'], ['amazon', 'קניות אונליין'], ['ebay', 'קניות אונליין'],
  ['ksp', 'אלקטרוניקה'], ['איביי', 'קניות אונליין'], ['איבורי', 'אלקטרוניקה'], ['ivory', 'אלקטרוניקה'], ['מחסני חשמל', 'אלקטרוניקה'],
  ['idigital', 'אלקטרוניקה'], ['איידיגיטל', 'אלקטרוניקה'], ['באג מולטיסיסטם', 'אלקטרוניקה'],
  ['איקאה', 'ריהוט לבית'], ['ikea', 'ריהוט לבית'], ['הום סנטר', 'ריהוט לבית'], ['ace hardware', 'ריהוט לבית'], ['טמבור', 'אחזקת בית'],
  // household bills
  ['סלקום', 'טלפון ואינטרנט'], ['cellcom', 'טלפון ואינטרנט'], ['פרטנר', 'טלפון ואינטרנט'], ['partner', 'טלפון ואינטרנט'],
  ['בזק', 'טלפון ואינטרנט'], ['bezeq', 'טלפון ואינטרנט'], ['hot mobile', 'טלפון ואינטרנט'], ['הוט מובייל', 'טלפון ואינטרנט'],
  ['הוט טלקום', 'טלפון ואינטרנט'], ['גולן טלקום', 'טלפון ואינטרנט'], ['we4g', 'טלפון ואינטרנט'], ['פלאפון', 'טלפון ואינטרנט'], ['pelephone', 'טלפון ואינטרנט'],
  ['חברת החשמל', 'חשמל'], ['חשמל ישיר', 'חשמל'], ['electra power', 'חשמל'], ['סלקום אנרגיה', 'חשמל'],
  ['מי אביבים', 'מים'], ['הגיחון', 'מים'], ['מי כרמל', 'מים'], ['מי שבע', 'מים'], ['מי שיקמה', 'מים'], ['מי רעננה', 'מים'], ['תאגיד מים', 'מים'],
  ['ארנונה', 'ארנונה'], ['עיריית', 'ארנונה', true], ['מועצה אזורית', 'ארנונה', true], ['מועצה מקומית', 'ארנונה', true],
  ['פזגז', 'גז והסקה'], ['אמישראגז', 'גז והסקה'], ['סופרגז', 'גז והסקה'], ['דורגז', 'גז והסקה'],
  // leisure & subscriptions
  ['netflix', 'מנויים דיגיטליים'], ['נטפליקס', 'מנויים דיגיטליים'], ['spotify', 'מנויים דיגיטליים'], ['ספוטיפיי', 'מנויים דיגיטליים'],
  ['disney plus', 'מנויים דיגיטליים'], ['youtube premium', 'מנויים דיגיטליים'], ['google one', 'מנויים דיגיטליים'], ['icloud', 'מנויים דיגיטליים'],
  ['chatgpt', 'מנויים דיגיטליים'], ['openai', 'מנויים דיגיטליים'], ['anthropic', 'מנויים דיגיטליים'], ['claude.ai', 'מנויים דיגיטליים'],
  ['סינמה סיטי', 'הופעות וקולנוע'], ['cinema city', 'הופעות וקולנוע'], ['יס פלאנט', 'הופעות וקולנוע'], ['yes planet', 'הופעות וקולנוע'],
  ['לב סינמה', 'הופעות וקולנוע'], ['זאפה', 'הופעות וקולנוע'], ['eventim', 'הופעות וקולנוע'], ['לאן', 'הופעות וקולנוע', true],
  ['סטימצקי', 'ספרים ומוזיקה'], ['צומת ספרים', 'ספרים ומוזיקה'],
  // travel
  ['אל על', 'טיסות'], ['el al', 'טיסות'], ['ארקיע', 'טיסות'], ['ישראייר', 'טיסות'], ['ryanair', 'טיסות'], ['wizz air', 'טיסות'], ['easyjet', 'טיסות'],
  ['booking.com', 'לינה'], ['airbnb', 'לינה'], ['hotels.com', 'לינה'], ['agoda', 'לינה'], ['expedia', 'לינה'], ['פתאל', 'לינה'], ['ישרוטל', 'לינה'],
  ['דן מלונות', 'לינה'], ['אטלס מלונות', 'לינה'], ['hotel', 'לינה'], ['מלון', 'לינה'],
  // finance & authorities
  ['ביטוח לאומי', 'מיסים ורשויות', true], ['מס הכנסה', 'מיסים ורשויות'], ['רשות המסים', 'מיסים ורשויות'], ['רשות האוכלוסין', 'מיסים ורשויות'],
  ['הראל פנסיה', 'פנסיה וגמל'], ['מגדל מקפת', 'פנסיה וגמל'], ['מנורה מבטחים פנסיה', 'פנסיה וגמל'], ['כלל פנסיה', 'פנסיה וגמל'],
  ['אלטשולר שחם', 'חיסכון והשקעות'], ['מור גמל', 'פנסיה וגמל'], ['ילין לפידות', 'חיסכון והשקעות'],
  ['הראל ביטוח', 'ביטוחי בריאות וחיים', true], ['מגדל ביטוח', 'ביטוחי בריאות וחיים', true], ['הפניקס', 'ביטוחי בריאות וחיים', true],
  ['כלל ביטוח', 'ביטוחי בריאות וחיים', true], ['מנורה מבטחים', 'ביטוחי בריאות וחיים', true], ['ביטוח ישיר', 'ביטוח רכב', true],
  ['שירביט', 'ביטוח רכב', true], ['ליברה', 'ביטוח רכב', true], ['aig', 'ביטוח רכב', true],
  ['דואר ישראל', 'דואר ומשלוחים'], ['israel post', 'דואר ומשלוחים'],
];

/** Card-company sector text (normalized) → sub-category. Direction guards salary words. */
export const SEED_SECTORS: [string, string, 'debit' | 'credit' | 'any'][] = [
  ['מזון', 'סופר ומכולת', 'any'], ['רשתות שיווק', 'סופר ומכולת', 'any'], ['סופרמרקט', 'סופר ומכולת', 'any'], ['מכולת', 'סופר ומכולת', 'any'],
  ['מסעדות', 'מסעדות ופאבים', 'any'], ['בתי קפה', 'בתי קפה', 'any'], ['מזון מהיר', 'מזון מהיר ומשלוחים', 'any'],
  ['דלק', 'דלק וטעינה', 'any'], ['תחנות דלק', 'דלק וטעינה', 'any'], ['חניה', 'חנייה', 'any'], ['חניונים', 'חנייה', 'any'],
  ['תחבורה', 'תחבורה - שונות', 'any'], ['מוניות', 'מוניות', 'any'],
  ['הלבשה', 'בגדים והנעלה', 'any'], ['הנעלה', 'בגדים והנעלה', 'any'], ['אופנה', 'בגדים והנעלה', 'any'],
  ['אלקטרוניקה', 'אלקטרוניקה', 'any'], ['מחשבים', 'אלקטרוניקה', 'any'],
  ['ריהוט', 'ריהוט לבית', 'any'], ['עיצוב הבית', 'ריהוט לבית', 'any'], ['חומרי בניין', 'אחזקת בית', 'any'],
  ['פארם', 'בתי מרקחת', 'any'], ['בתי מרקחת', 'בתי מרקחת', 'any'], ['רפואה', 'קופת חולים ורופאים', 'any'], ['אופטיקה', 'אופטיקה', 'any'],
  ['קוסמטיקה', 'טיפולי יופי וקוסמטיקה', 'any'], ['מספרות', 'טיפולי יופי וקוסמטיקה', 'any'], ['כושר', 'כושר', 'any'],
  ['תקשורת', 'טלפון ואינטרנט', 'any'], ['סלולר', 'טלפון ואינטרנט', 'any'],
  ['חשמל וגז', 'חשמל', 'any'], ['עיריות', 'ארנונה', 'any'], ['ביטוח', 'ביטוחי בריאות וחיים', 'any'],
  ['פנאי', 'פנאי - שונות', 'any'], ['בידור', 'הופעות וקולנוע', 'any'], ['קולנוע', 'הופעות וקולנוע', 'any'],
  ['תיירות', 'חופשות - שונות', 'any'], ['מלונות', 'לינה', 'any'], ['טיסות', 'טיסות', 'any'], ['סוכנויות נסיעות', 'חופשות - שונות', 'any'],
  ['שכר דירה', 'דמי שכירות', 'debit'], ['שכר לימוד', 'השכלה גבוהה', 'debit'], ['חינוך', 'גן ובית ספר', 'debit'],
  ['משכורת', 'משכורת', 'credit'], ['שכר', 'משכורת', 'credit'], ['קצבה', 'קצבה או מלגה', 'credit'],
];

/**
 * Broad card sectors: the other categories each one also covers. A broad sector does not choose between them by
 * itself – its points follow the sources that know more (your history, the business directory, Gemini).
 */
export const SEED_SECTOR_ALSO: Record<string, string[]> = {
  'מזון': ['בתי מרקחת', 'טיפולי יופי וקוסמטיקה', 'מסעדות ופאבים', 'בתי קפה', 'מזון מהיר ומשלוחים', 'טבק ועישון', 'קניות - שונות'],
  'רפואה': ['בתי מרקחת', 'רפואת שיניים', 'אופטיקה', 'רפואה משלימה', 'ביטוחי בריאות וחיים', 'בריאות - שונות'],
  'ביטוח': ['ביטוח רכב', 'ביטוח דירה', 'פנסיה וגמל'],
  'פנאי': ['הופעות וקולנוע', 'מנויים דיגיטליים', 'תחביבים וספורט', 'ספרים ומוזיקה', 'כושר'],
  'תקשורת': ['מנויים דיגיטליים', 'אלקטרוניקה'],
  'מחשבים': ['מנויים דיגיטליים', 'קניות אונליין'],
  'תחבורה': ['תחבורה ציבורית', 'מוניות', 'כבישי אגרה', 'חנייה', 'דלק וטעינה'],
  'תיירות': ['לינה', 'טיסות', 'השכרת רכב'],
};

/** Alias → canonical brand (both normalized). Lets "שופרסל דיל" and "SHUFERSAL ONLINE" share history. */
export const SEED_ALIASES: [string, string][] = [
  ['שופרסל דיל', 'שופרסל'], ['שופרסל אונליין', 'שופרסל'], ['שופרסל שלי', 'שופרסל'], ['shufersal online', 'שופרסל'], ['shufersal', 'שופרסל'],
  ['רמי לוי שיווק השקמה', 'רמי לוי'], ['rami levy', 'רמי לוי'], ['super pharm', 'סופר פארם'], ['superpharm', 'סופר פארם'],
  ['wolt', 'וולט'], ['mcdonalds', 'מקדונלדס'], ['netflix', 'נטפליקס'], ['spotify', 'ספוטיפיי'], ['aroma', 'ארומה'],
];
