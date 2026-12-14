/**
 * Transaction kind detection (plan §7.2). Text only proposes; structural kinds such as
 * card_settlement are confirmed later by linking to a card statement, and own_transfer
 * only ever comes from a matched pair (never from text alone).
 */
import type { AccountKind, TxKind } from '@fintrack/contracts';
import type { Lexicon, Normalized } from './normalize.ts';
import { findPhrases } from './text.ts';

export interface KindResult {
  kind: TxKind;
  reason: string;
  matched?: string[];
}

/** The bank's own wording for buying securities, or nothing. A commission on the purchase is a fee, not a purchase. */
export function securitiesPurchase(t: { amount: number; accountKind: AccountKind; norm: Normalized }, lex: Lexicon): string[] {
  if (t.amount >= 0 || (t.accountKind !== 'checking' && t.accountKind !== 'savings')) return [];
  if (findPhrases(t.norm.fullText, lex.terms.fee_word ?? []).length) return [];
  return findPhrases(t.norm.fullText, lex.terms.securities_word ?? []);
}

export function detectKind(
  t: { amount: number; accountKind: AccountKind; norm: Normalized },
  lex: Lexicon,
): KindResult {
  const text = t.norm.fullText;
  const hit = (list: keyof Lexicon['terms']) => findPhrases(text, lex.terms[list] ?? []);
  const debit = t.amount < 0;

  if (t.accountKind === 'checking' || t.accountKind === 'savings') {
    const cl = hit('credit_line_word');
    if (cl.length) return { kind: 'credit_line', reason: 'מילת הגדלת מסגרת', matched: cl };
    if (debit) {
      const cs = hit('card_settlement');
      if (cs.length) return { kind: 'card_settlement', reason: 'תבנית חיוב כרטיס בחשבון עו"ש', matched: cs };
      const cash = hit('cash_word');
      if (cash.length) return { kind: 'cash_withdrawal', reason: 'משיכת מזומן', matched: cash };
      const sec = securitiesPurchase(t, lex);
      if (sec.length) return { kind: 'savings_deposit', reason: 'קניית ניירות ערך', matched: sec };
      const sav = hit('savings_word');
      if (sav.length) return { kind: 'savings_deposit', reason: 'הפקדה לחיסכון/פנסיה', matched: sav };
      const loan = hit('loan_word');
      if (loan.length) return { kind: 'loan', reason: 'החזר הלוואה', matched: loan };
      const fee = hit('fee_word');
      if (fee.length) return { kind: 'fee', reason: 'עמלה', matched: fee };
      return { kind: 'purchase', reason: 'חיוב בעו"ש' };
    }
    const loan = hit('loan_word');
    if (loan.length) return { kind: 'loan', reason: 'הלוואה שהתקבלה', matched: loan };
    const ref = hit('refund_word');
    if (ref.length) return { kind: 'refund', reason: 'מילת זיכוי/החזר', matched: ref };
    return { kind: 'income', reason: 'זיכוי בעו"ש' };
  }

  if (t.accountKind === 'credit_card') {
    if (!debit) return { kind: 'refund', reason: 'זיכוי בכרטיס אשראי' };
    const fee = hit('fee_word');
    if (fee.length) return { kind: 'fee', reason: 'עמלה בכרטיס', matched: fee };
    const cash = hit('cash_word');
    if (cash.length) return { kind: 'cash_withdrawal', reason: 'משיכת מזומן בכרטיס', matched: cash };
    return { kind: 'purchase', reason: 'חיוב בכרטיס' };
  }

  if (t.accountKind === 'prepaid') {
    return debit ? { kind: 'purchase', reason: 'קנייה בכרטיס נטען' } : { kind: 'prepaid_load', reason: 'טעינת כרטיס נטען' };
  }

  if (t.accountKind === 'wallet') {
    return debit ? { kind: 'purchase', reason: 'הוצאה מהארנק' } : { kind: 'own_transfer', reason: 'הכנסת מזומן לארנק' };
  }

  return debit ? { kind: 'purchase', reason: 'חיוב' } : { kind: 'income', reason: 'זיכוי' };
}

/** System category key for kinds that are decided structurally (no evidence needed). */
export function structuralCategoryKey(kind: TxKind, amount: number): string | null {
  switch (kind) {
    case 'card_settlement': return 'card_settlement';
    case 'own_transfer': return 'own_transfer';
    case 'prepaid_load': return 'prepaid_load';
    case 'credit_line': return 'credit_line';
    case 'adjustment': return 'adjustment';
    case 'cash_withdrawal': return 'cash';
    case 'loan': return amount > 0 ? 'loan_received' : 'loan_repayment';
    default: return null;
  }
}
