/** What FinQL may read. Anything not listed here does not exist for the language. */
import type { Source } from './ast.ts';

export type FieldType =
  | { t: 'money' } | { t: 'number' } | { t: 'bool' } | { t: 'date' } | { t: 'month' } | { t: 'id' } | { t: 'text' }
  | { t: 'enum'; values: string[] } | { t: 'category' } | { t: 'account' } | { t: 'trip' } | { t: 'merchant' };

export interface FieldDef {
  col: string;            // SQL column/expression in the view (never user input)
  type: FieldType;
  he: string;             // Hebrew description for the editor/help
}

const money = { t: 'money' } as const;
const num = { t: 'number' } as const;
const bool = { t: 'bool' } as const;

export const SOURCES: Record<Source, { view: string; dateCol: string | null; monthCol: string | null; fields: Record<string, FieldDef>; he: string }> = {
  ledger: {
    view: 'fq_ledger', dateCol: 'entry_date', monthCol: 'month_key', he: 'ספר החשבונות – כל השפעה כלכלית פעם אחת',
    fields: {
      amount: { col: 'amount', type: money, he: 'סכום בשקלים עם סימן (הוצאה שלילית)' },
      spend: { col: 'spend', type: money, he: 'הוצאה נטו כמספר חיובי (זיכויים מקטינים)' },
      earn: { col: 'earn', type: money, he: 'הכנסה כמספר חיובי' },
      bucket: { col: 'bucket', type: { t: 'enum', values: ['expense', 'income'] }, he: 'expense / income' },
      category: { col: 'category_id', type: { t: 'category' }, he: 'קטגוריה' },
      parent_category: { col: 'parent_category_id', type: { t: 'category' }, he: 'קטגוריית אב' },
      merchant: { col: 'merchant_signature', type: { t: 'merchant' }, he: 'בית עסק (שם מלא)' },
      account: { col: 'account_id', type: { t: 'account' }, he: 'חשבון' },
      month: { col: 'month_key', type: { t: 'month' }, he: 'חודש פיננסי YYYY-MM' },
      date: { col: 'entry_date', type: { t: 'date' }, he: 'תאריך' },
      trip: { col: 'trip_id', type: { t: 'trip' }, he: 'טיול' },
      essentiality: { col: 'essentiality', type: { t: 'enum', values: ['essential', 'important', 'flexible'] }, he: 'הכרחי / חשוב / גמיש' },
      is_fixed: { col: 'is_fixed', type: bool, he: 'הוצאה קבועה' },
      is_savings: { col: 'is_savings', type: bool, he: 'חיסכון/פנסיה' },
      is_pending: { col: 'is_pending', type: bool, he: 'זמנית' },
      weekday: { col: 'weekday', type: num, he: 'יום בשבוע 0=ראשון … 6=שבת' },
      id: { col: 'txn_id', type: { t: 'id' }, he: 'מזהה תנועה (לספירה)' },
    },
  },
  transactions: {
    view: 'fq_transactions', dateCol: 'txn_date', monthCol: null, he: 'תנועות גולמיות (כולל טכניות ומבוטלות)',
    fields: {
      amount: { col: 'amount', type: money, he: 'סכום במטבע החשבון' },
      original_amount: { col: 'original_amount', type: money, he: 'סכום במטבע המקורי' },
      original_currency: { col: 'original_currency', type: { t: 'text' }, he: 'מטבע מקורי' },
      fx_cost: { col: 'fx_cost', type: money, he: 'עלות ההמרה בשקלים (מול שער יציג)' },
      fx_spread_pct: { col: 'fx_spread_pct', type: num, he: 'מרווח המרה באחוזים' },
      kind: { col: 'tx_kind', type: { t: 'enum', values: ['purchase', 'refund', 'income', 'card_settlement', 'own_transfer', 'prepaid_load', 'cash_withdrawal', 'fee', 'savings_deposit', 'loan', 'credit_line', 'adjustment'] }, he: 'סוג תנועה' },
      status: { col: 'status', type: { t: 'enum', values: ['pending', 'posted', 'voided'] }, he: 'סטטוס' },
      category: { col: 'category_id', type: { t: 'category' }, he: 'קטגוריה' },
      account: { col: 'account_id', type: { t: 'account' }, he: 'חשבון' },
      merchant: { col: 'merchant_signature', type: { t: 'merchant' }, he: 'בית עסק' },
      trip: { col: 'trip_id', type: { t: 'trip' }, he: 'טיול' },
      date: { col: 'txn_date', type: { t: 'date' }, he: 'תאריך עסקה' },
      posted_date: { col: 'posted_date', type: { t: 'date' }, he: 'תאריך חיוב' },
      is_excluded: { col: 'is_excluded', type: bool, he: 'מסומנת לא נספרת' },
      installment_total: { col: 'installment_total', type: num, he: 'מספר תשלומים' },
      id: { col: 'id', type: { t: 'id' }, he: 'מזהה' },
    },
  },
  balances: {
    view: 'fq_balances', dateCol: 'as_of_date', monthCol: null, he: 'יתרות אמיתיות (אחרי קיזוז מסגרת)',
    fields: {
      balance: { col: 'balance_actual', type: money, he: 'יתרה אמיתית' },
      account: { col: 'account_id', type: { t: 'account' }, he: 'חשבון' },
      date: { col: 'as_of_date', type: { t: 'date' }, he: 'תאריך' },
    },
  },
  recurring: {
    view: 'fq_recurring', dateCol: null, monthCol: null, he: 'חיובים קבועים',
    fields: {
      amount: { col: 'amount_typical', type: money, he: 'סכום טיפוסי' },
      status: { col: 'status', type: { t: 'enum', values: ['pending', 'active', 'ended', 'muted', 'ignored'] }, he: 'סטטוס' },
      direction: { col: 'direction', type: { t: 'enum', values: ['debit', 'credit'] }, he: 'כיוון' },
      kind: { col: 'kind', type: { t: 'text' }, he: 'סוג' },
      account: { col: 'account_id', type: { t: 'account' }, he: 'חשבון' },
      id: { col: 'id', type: { t: 'id' }, he: 'מזהה' },
    },
  },
  installments: {
    view: 'fq_installments', dateCol: 'deal_date', monthCol: null, he: 'עסקאות תשלומים',
    fields: {
      remaining: { col: 'remaining', type: money, he: 'נותר לשלם' },
      installment_amount: { col: 'installment_amount', type: money, he: 'סכום לתשלום' },
      installments_total: { col: 'installments_total', type: num, he: 'מספר תשלומים' },
      status: { col: 'status', type: { t: 'enum', values: ['open', 'done', 'cancelled'] }, he: 'סטטוס' },
      account: { col: 'account_id', type: { t: 'account' }, he: 'חשבון' },
      category: { col: 'category_id', type: { t: 'category' }, he: 'קטגוריה' },
      date: { col: 'deal_date', type: { t: 'date' }, he: 'תאריך עסקה' },
      id: { col: 'id', type: { t: 'id' }, he: 'מזהה' },
    },
  },
  budgets: {
    view: 'fq_budgets', dateCol: null, monthCol: null, he: 'תקציבים',
    fields: {
      amount: { col: 'amount', type: money, he: 'סכום תקציב' },
      period: { col: 'period', type: { t: 'enum', values: ['month', 'year', 'trip'] }, he: 'תקופה' },
      id: { col: 'id', type: { t: 'id' }, he: 'מזהה' },
    },
  },
};

export const GROUP_FIELDS: Record<string, string> = {
  category: 'category', parent_category: 'parent_category', merchant: 'merchant', account: 'account',
  month: 'month', weekday: 'weekday', date: 'date', trip: 'trip', essentiality: 'essentiality', bucket: 'bucket', is_fixed: 'is_fixed', is_savings: 'is_savings',
};
