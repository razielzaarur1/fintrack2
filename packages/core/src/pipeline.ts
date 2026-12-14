/** One-call analysis used by the worker, the explain screen and the tests. */
import type { AccountKind, TxKind } from '@fintrack/contracts';
import { classify, type ClassifyContext, type ClassifyInput, type ClassifyResult } from './classify.ts';
import { detectKind, securitiesPurchase, type KindResult } from './kind.ts';
import { normalizeMerchant, type Lexicon, type Normalized } from './normalize.ts';
import { cmpForm } from './text.ts';

export interface RawTxnText {
  merchant?: string | null;
  description?: string | null;
  memo?: string | null;
  sector?: string | null;
}

export interface AnalyzeInput extends RawTxnText {
  amount: number;
  accountId: string;
  accountKind: AccountKind;
  txnDate: string;
  kindOverride?: TxKind | null;
  current?: ClassifyInput['current'];
  inherited?: ClassifyInput['inherited'];
  recurringCategoryId?: string | null;
  aiOpinion?: ClassifyInput['aiOpinion'];
  purchases?: ClassifyInput['purchases'];
}

export interface Analysis {
  norm: Normalized;
  kind: KindResult;
  result: ClassifyResult;
}

export function analyzeTxn(t: AnalyzeInput, lex: Lexicon, ctx: ClassifyContext): Analysis {
  const norm = normalizeMerchant(t, lex);
  const kind: KindResult = t.kindOverride
    ? { kind: t.kindOverride, reason: 'סוג נקבע ידנית/בכלל' }
    : detectKind({ amount: t.amount, accountKind: t.accountKind, norm }, lex);
  const result = classify(
    {
      amount: t.amount,
      accountId: t.accountId,
      accountKind: t.accountKind,
      kind: kind.kind,
      txnDate: t.txnDate,
      norm,
      sectorText: t.sector ? cmpForm(t.sector) : null,
      current: t.current ?? null,
      inherited: t.inherited ?? null,
      recurringCategoryId: t.recurringCategoryId ?? null,
      aiOpinion: t.aiOpinion ?? null,
      purchases: t.purchases ?? null,
      securities: securitiesPurchase({ amount: t.amount, accountKind: t.accountKind, norm }, lex),
    },
    ctx,
    lex.terms.salary_word ?? [],
  );
  return { norm, kind, result };
}
