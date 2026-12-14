/** Which drawing a category gets, and which others to offer (pure – see test/category-art.test.ts). */
import { LIBRARY } from './category-library.ts';

const BUILT_IN: Record<string, string> = { wallet: 'ארנק', salary: 'משכורת', calendar_coin: 'קצבה חודשית', house_coin: 'נכס מניב', briefcase: 'עסק', growth: 'השקעות', refund: 'החזר', coin_q: 'הכנסה לא ידועה', house: 'בית', key: 'מפתח', mortgage: 'משכנתא', cityhall: 'עירייה', building: 'בניין', bulb: 'חשמל', drop: 'מים', flame: 'גז', phone: 'טלפון ואינטרנט', shield_home: 'ביטוח דירה', tools: 'תחזוקה', washer: 'ניקיון וכביסה', plant: 'גינה', box: 'שונות לבית', bag: 'קניות', cart: 'סופר', sofa: 'ריהוט', laptop: 'אלקטרוניקה', shirt: 'בגדים', parcel: 'קניות אונליין', diamond: 'תכשיטים', cigarette: 'עישון', tag: 'תווית', car: 'רכב', fuel: 'דלק', bus: 'תחבורה ציבורית', taxi: 'מונית', parking: 'חנייה', road: 'כבישי אגרה', wrench: 'מוסך', shield_car: 'ביטוח רכב', license: 'רישוי', carkey: 'השכרת רכב', fine: 'קנס', trafficlight: 'תחבורה', heart: 'בריאות', stethoscope: 'רופאים', pill: 'בית מרקחת', tooth: 'שיניים', glasses: 'אופטיקה', shield_heart: 'ביטוח בריאות', leaf: 'רפואה משלימה', lipstick: 'טיפוח', dumbbell: 'כושר', firstaid: 'עזרה ראשונה', family: 'משפחה', backpack: 'בית ספר', gradcap: 'השכלה', tent: 'חוגים וקייטנות', teddy: 'בייביסיטר', bottle: 'גיל הרך', handheart: 'תמיכה', paw: 'חיות מחמד', balloon: 'משפחה – שונות', dish: 'אוכלים בחוץ', cheers: 'מסעדות ופאבים', coffee: 'בתי קפה', burger: 'מזון מהיר', pizza: 'פיצה', ticket: 'פנאי', popcorn: 'קולנוע והופעות', stream: 'מנויים דיגיטליים', gift: 'מתנות', ball: 'ספורט ותחביבים', book: 'ספרים ומוזיקה', gamepad: 'פנאי – שונות', plane: 'חופשות', flight: 'טיסות', bed: 'לינה', ferris: 'אטרקציות', suitcase: 'מזוודה', bank: 'פיננסי', piggy: 'חיסכון', hourglass: 'פנסיה', loan: 'הלוואה', percent: 'עמלות', calculator: 'ריביות', stamp: 'מיסים ורשויות', card: 'כרטיס אשראי', shapes: 'שונות', atm: 'משיכת מזומן', donate: 'תרומות', tie: 'שירותים מקצועיים', envelope: 'דואר', dice: 'הימורים', receipt: 'הוצאות שונות', question: 'ללא סיווג', transfer: 'העברות', card_pay: 'חיוב כרטיס', accounts: 'בין חשבונות', card_plus: 'טעינת כרטיס', cash_in: 'הלוואה שהתקבלה', gauge: 'מסגרת אשראי', scale: 'תיקון יתרה', star: 'כוכב', sparkle: 'ניצוץ', bookmark: 'סימנייה', puzzle: 'פאזל', palette: 'צבעים', compass: 'מצפן', globe: 'עולם', headphones: 'אוזניות', mountains: 'טבע', sun: 'שמש', bike: 'אופניים', watch: 'שעון' };

export const ART_LABELS: Record<string, string> = { ...BUILT_IN, ...Object.fromEntries(LIBRARY.filter(([, , label]) => label).map(([key, , label]) => [key, label])) };

/** Drawings for new categories whose name matches nothing – picked by name, so they differ from each other. */
const NEUTRAL = ['star', 'sparkle', 'bookmark', 'puzzle', 'palette', 'compass', 'globe', 'headphones', 'mountains', 'sun', 'bike', 'watch'];

/** Name → illustration. Ordered: the first pattern that matches wins (specific before generic). */
const BY_NAME: [RegExp, string][] = [
  // Parent categories first (their names combine two topics).
  [/^משק בית$/, 'house'], [/^קניות$/, 'bag'], [/^רכב ותחבורה$/, 'car'], [/^בריאות וטיפוח$/, 'heart'], [/^משפחה והשכלה$/, 'family'], [/^אוכלים בחוץ$/, 'dish'],
  [/^פנאי ותרבות$/, 'ticket'], [/^חופשות וטיולים$/, 'plane'], [/^פיננסי$/, 'bank'], [/^שונות$/, 'shapes'], [/^העברות/, 'transfer'], [/^הכנסות$/, 'wallet'],
  [/משק בית.*שונות/, 'box'], [/קניות.*שונות/, 'tag'],
  [/משכורת|(^| )שכר( |$)|salary/i, 'salary'], [/קצבה|מלגה|ביטוח לאומי|גמלה/, 'calendar_coin'], [/הכנסה מנכס|שכירות שהתקבלה|נכס/, 'house_coin'], [/הכנסה מעסק|עסק עצמאי|פרילנס/, 'briefcase'],
  [/דיבידנד|דיווידנד|רווח|תשואה/, 'growth'], [/החזר|הטב|זיכוי|cashback/i, 'refund'], [/הכנסה לא מסווגת/, 'coin_q'], [/^הכנסות?$/, 'wallet'],
  [/שכירות/, 'key'], [/משכנתא/, 'mortgage'], [/ארנונה|עירי/, 'cityhall'], [/ועד בית/, 'building'], [/חשמל/, 'bulb'], [/^מים|מים$|תאגיד/, 'drop'], [/גז|הסקה/, 'flame'],
  [/טלפון|אינטרנט|סלולר|תקשורת/, 'phone'], [/ביטוח דירה|ביטוח בית|ביטוח מבנה/, 'shield_home'], [/ביטוח רכב/, 'shield_car'], [/ביטוח.*(בריאות|חיים)|בריאות.*ביטוח/, 'shield_heart'],
  [/אחזקת בית|תיקונ|שיפוץ|אינסטלטור/, 'tools'], [/ניקיון|כביסה|מכבסה/, 'washer'], [/(^| )ו?(גינון|גינה|נוי|צמחים|משתלה)( |$)/, 'plant'], [/משק בית/, 'house'],
  [/סופר|מכולת|מרכול|ירקן|קצביה|מאפיי/, 'cart'], [/ריהוט|רהיט/, 'sofa'], [/אלקטרוניקה|מחשב|גאדג/, 'laptop'], [/בגד|הנעלה|אופנה|נעל/, 'shirt'], [/אונליין|online|משלוח בינלאומי/i, 'parcel'],
  [/תכשיט|שעונ/, 'diamond'], [/טבק|עישון|סיגר/, 'cigarette'], [/^קניות?$/, 'bag'],
  [/דלק|טעינה|תחנת/, 'fuel'], [/תחבורה ציבורית|אוטובוס|רכבת/, 'bus'], [/מונית|מוניות|taxi/i, 'taxi'], [/חני/, 'parking'], [/אגרה|כביש/, 'road'], [/מוסך|אחזקת רכב|טיפול רכב/, 'wrench'],
  [/רישוי|טסט|רישיון/, 'license'], [/השכרת רכב|ליסינג/, 'carkey'], [/קנס|דוח/, 'fine'], [/תחבורה/, 'trafficlight'], [/רכב/, 'car'],
  [/קופת חולים|רופא|מרפאה/, 'stethoscope'], [/מרקחת|תרופ|פארם/, 'pill'], [/שיניים|(^| )שן( |$)/, 'tooth'], [/אופטיקה|משקפ/, 'glasses'], [/משלימה|טבעי|דיקור/, 'leaf'],
  [/יופי|קוסמטיק|טיפוח|מספרה/, 'lipstick'], [/כושר/, 'dumbbell'], [/בריאות.*שונות/, 'firstaid'], [/בריאות/, 'heart'],
  [/(^| )ו?גן( |$)|בית ספר|בי"ס|גנים/, 'backpack'], [/השכלה|לימוד|אוניברסיט|מכללה|קורס/, 'gradcap'], [/חוג|קייטנ/, 'tent'], [/בייביסיטר|שמרטף/, 'teddy'], [/גיל הרך|תינוק|חיתול/, 'bottle'],
  [/מזונות|תמיכה/, 'handheart'], [/חיות|מחמד|וטרינר/, 'paw'], [/משפחה.*שונות/, 'balloon'], [/משפחה/, 'family'],
  [/מסעד|פאב|(^| )בר( |$)/, 'cheers'], [/קפה/, 'coffee'], [/מזון מהיר|המבורגר|וולט/, 'burger'], [/פיצה|אוכלים בחוץ.*שונות/, 'pizza'], [/אוכל|אוכלים/, 'dish'],
  [/הופע|קולנוע|תיאטרון|סרט/, 'popcorn'], [/מנוי|סטרימינג|דיגיטלי/, 'stream'], [/מתנ|אירוע/, 'gift'], [/תחביב|ספורט/, 'ball'], [/ספר|מוזיקה/, 'book'], [/פנאי.*שונות|משחק/, 'gamepad'], [/פנאי|תרבות/, 'ticket'],
  [/(^| )טיס(ה|ות)/, 'flight'], [/לינה|מלון|צימר|airbnb/i, 'bed'], [/אטרקצי/, 'ferris'], [/חופשות.*שונות|נסיע/, 'suitcase'], [/חופש|טיול/, 'plane'],
  [/חיסכון|השקע/, 'piggy'], [/פנסיה|גמל|השתלמות/, 'hourglass'], [/פירעון הלוואה|הלוואה(?! שהתקבלה)/, 'loan'], [/עמל/, 'percent'], [/ריבי/, 'calculator'], [/מיס|רשויות|מע"מ/, 'stamp'],
  [/חיוב כרטיס/, 'card_pay'], [/בין חשבונות/, 'accounts'], [/טעינת כרטיס|נטען/, 'card_plus'], [/הלוואה שהתקבלה/, 'cash_in'], [/מסגרת/, 'gauge'], [/תיקון יתרה/, 'scale'], [/העבר/, 'transfer'],
  [/פיננסי.*שונות|כרטיס/, 'card'], [/פיננסי|בנק/, 'bank'],
  [/מזומן|כספומט/, 'atm'], [/תרומ|צדקה|מעשר/, 'hand-coins'], [/(^| )דת( |$)|תפילה/, 'donate'], [/מקצועי|עו"ד|רואה חשבון|ייעוץ/, 'tie'], [/דואר|שליח/, 'envelope'], [/הימור|לוטו|טוטו/, 'dice'], [/ללא סיווג|לא מסווג/, 'question'],
  [/הוצאות שונות/, 'receipt'], [/שונות/, 'shapes'],
];

// ── matching a name against the words of every drawing ───────────────────────────────

const FINALS: Record<string, string> = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
const tokens = (text: string): string[] => text.toLowerCase().replace(/["'׳״`]/g, '').split(/[^a-z0-9א-ת]+/).filter(Boolean);

/**
 * A word and its likely bare forms: without a plural or feminine ending and – for the typed name only – without a
 * one-letter prefix (ו, ה, ל…). Stripping both sides made "בינה" and "לינה" the same word.
 */
function forms(word: string, prefix = false): Set<string> {
  const out = new Set([word]);
  if (prefix && word.length > 3 && /^[והלבמש]/.test(word)) out.add(word.slice(1));
  for (const w of [...out]) for (const end of ['יות', 'ים', 'ות', 'ה', 'ת', 'י']) if (w.endsWith(end) && w.length - end.length >= 3) out.add(w.slice(0, -end.length));
  return new Set([...out].map((w) => w.replace(/[ךםןףץ]/g, (c) => FINALS[c]!)));
}

const THEMES_OF_BUILT_IN: Record<string, string> = {
  money: 'wallet salary calendar_coin house_coin growth refund coin_q bank piggy hourglass loan percent calculator stamp card atm receipt transfer card_pay accounts card_plus cash_in gauge scale',
  home: 'house key mortgage cityhall building bulb drop flame phone shield_home tools washer plant box sofa',
  shopping: 'bag cart laptop shirt parcel diamond cigarette tag watch',
  car: 'car fuel bus taxi parking road wrench shield_car license carkey fine trafficlight bike',
  health: 'heart stethoscope pill tooth glasses shield_heart leaf lipstick dumbbell firstaid',
  family: 'family backpack gradcap tent teddy bottle handheart paw balloon',
  food: 'dish cheers coffee burger pizza',
  leisure: 'ticket popcorn stream gift ball book gamepad ferris headphones palette puzzle',
  travel: 'plane flight bed suitcase mountains sun compass globe',
  work: 'briefcase tie envelope',
  misc: 'shapes donate dice question star sparkle bookmark',
};
const THEME = new Map<string, string>(Object.entries(THEMES_OF_BUILT_IN).flatMap(([theme, keys]) => keys.split(' ').map((k) => [k, theme] as [string, string])));
for (const [key, theme, label] of LIBRARY) if (label) THEME.set(key, theme);

interface Phrase { key: string; words: Set<string>[]; text: string; rank: number }
const PHRASES: Phrase[] = [
  ...LIBRARY.flatMap(([key, , , words]) => words.split(',').map((w, rank) => ({ key, text: w, rank }))),
  ...Object.entries(ART_LABELS).map(([key, label]) => ({ key, text: label, rank: 6 })),
].map((p) => ({ ...p, words: tokens(p.text).map((w) => forms(w)) }));

/** How well each drawing fits a name: a whole phrase of several words beats a single word. */
function scores(name: string): Map<string, number> {
  const words = tokens(name).map((w) => forms(w, true));
  const whole = tokens(name).join(' ');
  const out = new Map<string, number>();
  for (const p of PHRASES) {
    if (!p.words.length || !p.words.every((need) => words.some((have) => [...need].some((f) => have.has(f))))) continue;
    const score = (p.words.length > 1 ? 100 : 60) + (tokens(p.text).join(' ') === whole ? 30 : 0) - p.rank;
    if (score > (out.get(p.key) ?? 0)) out.set(p.key, score);
  }
  return out;
}
const best = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]);
const byName = (name: string): string | null => BY_NAME.find(([re]) => re.test(name))?.[1] ?? null;

/**
 * A category's `icon` counts only when YOU picked it in the editor (stored as "art:<key>"). Older stored values are
 * ignored on purpose: at installation every sub-category received its parent's icon name, which made whole
 * families look identical.
 */
export function artFor(c: { name: string; icon?: string | null } | null | undefined): string {
  if (!c) return 'question';
  const picked = c.icon?.startsWith('art:') ? c.icon.slice(4) : null;
  if (picked && ART_LABELS[picked]) return picked;
  const whole = tokens(c.name).join(' ');
  const exact = PHRASES.filter((p) => p.rank !== 6 && tokens(p.text).join(' ') === whole).sort((a, b) => a.rank - b.rank)[0];
  if (exact) return exact.key; // the whole name is one of a drawing's words
  const found = best(scores(c.name))[0];
  const known = byName(c.name);
  if (known) return known;
  if (found) return found[0];
  let h = 0;
  for (const ch of c.name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return NEUTRAL[h % NEUTRAL.length]!;
}

/**
 * Every drawing, best fit first: the automatic one, the others whose words appear in the name, then drawings of
 * the same subject (of the match, otherwise of the parent category), then all the rest – so "suggest others"
 * never runs out. `related` is how many of them actually match the name.
 */
export function suggestArt(name: string, parentName?: string | null): { keys: string[]; related: number } {
  const auto = name.trim() ? artFor({ name }) : null;
  const matched = best(scores(name)).map(([k]) => k);
  const first = [...new Set([...(auto && !(NEUTRAL.includes(auto) && !matched.includes(auto) && !byName(name)) ? [auto] : []), ...matched, ...(byName(name) ? [byName(name)!] : [])])];
  const theme = THEME.get(first[0] ?? '') ?? (parentName ? THEME.get(artFor({ name: parentName })) : undefined);
  const sameSubject = [...THEME].filter(([, t]) => t === theme).map(([k]) => k);
  return { keys: [...new Set([...first, ...sameSubject, ...NEUTRAL, ...Object.keys(ART_LABELS)])], related: first.length };
}

/** Drawings whose label or words contain what was typed (for browsing the whole set). */
export function searchArt(query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return Object.keys(ART_LABELS).sort((a, b) => (THEME.get(a) ?? '').localeCompare(THEME.get(b) ?? ''));
  return [...new Set([...best(scores(q)).map(([k]) => k), ...PHRASES.filter((p) => p.text.toLowerCase().includes(q)).map((p) => p.key)])];
}
