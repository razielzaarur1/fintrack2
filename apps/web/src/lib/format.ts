export const ils = (n: number | null | undefined, opts: { sign?: boolean; digits?: number } = {}): string => {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  const s = Math.abs(n).toLocaleString('he-IL', { maximumFractionDigits: opts.digits ?? (Math.abs(n) >= 1000 ? 0 : 2), minimumFractionDigits: 0 });
  const sign = n < 0 ? '−' : opts.sign && n > 0 ? '+' : '';
  return `${sign}₪${s}`;
};

export const money = (n: number | null | undefined, currency = 'ILS'): string => {
  if (currency === 'ILS') return ils(n);
  if (n === null || n === undefined) return '—';
  return `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('he-IL', { maximumFractionDigits: 2 })} ${currency}`;
};

export const pct = (n: number | null | undefined): string => (n === null || n === undefined ? '—' : `${n.toLocaleString('he-IL', { maximumFractionDigits: 1 })}%`);

/** A FinQL value in its own unit. */
export type Unit = 'money' | 'percent' | 'number';
export const inUnit = (n: number | null | undefined, unit: Unit = 'money'): string =>
  n === null || n === undefined || Number.isNaN(n) ? '—' : unit === 'money' ? ils(n) : `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('he-IL', { maximumFractionDigits: unit === 'percent' ? 1 : 2 })}${unit === 'percent' ? '%' : ''}`;

/** Today on this device's clock (not in UTC, where the day changes at 2 or 3 at night). */
export const isoDay = (d: Date = new Date()): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export const date = (d: string | null | undefined): string => {
  if (!d) return '—';
  const [y, m, day] = d.slice(0, 10).split('-');
  return `${day}/${m}/${y?.slice(2)}`;
};

export const dateTime = (d: string | null | undefined): string => (d ? new Date(d).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' }) : '—');

export const monthLabel = (key: string): string => {
  const [y, m] = key.split('-').map(Number);
  return new Date(y!, m! - 1, 1).toLocaleDateString('he-IL', { month: 'short', year: '2-digit' });
};

export const KIND_HE: Record<string, string> = {
  purchase: 'קנייה', refund: 'זיכוי', income: 'הכנסה', card_settlement: 'חיוב כרטיס', own_transfer: 'העברה עצמית', prepaid_load: 'טעינת נטען',
  cash_withdrawal: 'משיכת מזומן', fee: 'עמלה', savings_deposit: 'חיסכון', loan: 'הלוואה', credit_line: 'מסגרת', adjustment: 'תיקון',
};

export const SOURCE_HE: Record<string, string> = {
  manual: 'ידני', link: 'מקישור', structural: 'מבני', rule: 'כלל', evidence: 'אלגוריתם', ai: 'AI', default: 'ברירת מחדל', legacy: 'מהמערכת הישנה',
};

export const LINK_HE: Record<string, string> = {
  refund_of: 'זיכוי של קנייה', statement_item: 'שייך לדף חיוב', settles_statement: 'מכסה דף חיוב כרטיס', transfer_pair: 'העברה בין חשבונות',
  prepaid_load_pair: 'טעינת כרטיס נטען', installment_of: 'תשלום מעסקה', fee_of: 'עמלה של עסקה', correction: 'תיקון', related: 'קשור',
};

export const ACCOUNT_KIND_HE: Record<string, string> = { checking: 'עו"ש', credit_card: 'כרטיס אשראי', prepaid: 'נטען / שובר', wallet: 'ארנק מזומן', savings: 'חיסכון', manual: 'ידני' };
