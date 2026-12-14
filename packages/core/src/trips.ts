/**
 * Which transactions look like they belong to a trip. Suggestions only – nothing is added without a tap
 * (except foreign-currency purchases in the trip's dates, when the trip asks for that).
 */
import { addDays } from './dates.ts';

export interface TripTxn {
  date: string;
  amount: number;
  kind: string;
  foreign: boolean;
  merchant: string;
  category: string;
  parentCategory: string;
  /** A bill that comes anyway: a recurring charge or a category marked as fixed. */
  routine: boolean;
}

export interface TripMatch {
  when: 'before' | 'during' | 'after';
  suggestion: 'strong' | 'likely' | null;
  reason: string | null;
}

/** Not spending at all – never part of a trip. */
const NOT_SPENDING = new Set(['card_settlement', 'own_transfer', 'prepaid_load', 'credit_line', 'adjustment', 'loan', 'savings_deposit', 'income']);
const TRAVEL_CATEGORY = /טיס|לינה|מלון|חופש|טיול|נסיעות|השכרת רכב/;
const TRAVEL_MERCHANT = /booking|airbnb|agoda|expedia|hotels?\b|hostel|trip\.com|kayak|skyscanner|ryanair|wizz ?air|easyjet|el ?al\b|israir|arkia|lufthansa|aegean|transavia|airlines?|airways|rentalcars|hertz|\bsixt\b|\bavis\b|getyourguide|tiqets|viator|klook|airalo|esim|passportcard|duty ?free|אל על|ארקיע|ישראייר|טיסות|מלון|צימר|דיוטי|נתב.?ג|נסיעות|תיירות/i;
/** Spending that belongs to the home even while you are away. */
const AT_HOME = /משק בית|פיננסי|משפחה והשכלה/;
const AT_HOME_CATEGORY = /ביטוח|קופת חולים|ארנונה|שכירות|משכנתא|מנוי|פנסיה|גן |בית ספר/;
export const TRIP_DAYS_AFTER = 7;

export function matchTrip(t: TripTxn, trip: { start: string; end: string }): TripMatch | null {
  if (NOT_SPENDING.has(t.kind) || (t.amount > 0 && t.kind !== 'refund')) return null;
  const when = t.date < trip.start ? 'before' : t.date > trip.end ? 'after' : 'during';
  const none: TripMatch = { when, suggestion: null, reason: null };
  if (when === 'after' && t.date > addDays(trip.end, TRIP_DAYS_AFTER)) return none;
  const travel = TRAVEL_CATEGORY.test(t.category) || TRAVEL_CATEGORY.test(t.parentCategory) || TRAVEL_MERCHANT.test(t.merchant);
  if (travel) return { when, suggestion: 'strong', reason: when === 'before' ? 'נראה כמו הזמנה מראש (טיסה, לינה או נסיעה)' : 'טיסה, לינה או תיירות' };
  if (t.routine) return none;
  if (t.foreign) {
    if (when === 'during') return { when, suggestion: 'strong', reason: 'במטבע זר בתאריכי הטיול' };
    if (when === 'after') return { when, suggestion: 'likely', reason: 'במטבע זר, נרשמה אחרי הטיול' };
    return none;
  }
  if (when === 'during' && !AT_HOME.test(t.parentCategory) && !AT_HOME_CATEGORY.test(t.category)) {
    return { when, suggestion: 'likely', reason: `בתאריכי הטיול${t.category ? ` · ${t.category}` : ''}` };
  }
  return none;
}
