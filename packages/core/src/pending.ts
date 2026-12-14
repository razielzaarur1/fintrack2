/** Pending → posted matching (plan §9.4): one row for the whole life of a transaction. */
import { diffDays } from './dates.ts';
import { isNamePrefix, trigramSimilarity } from './text.ts';

export interface PendingRow {
  id: string;
  accountId: string;
  txnDate: string;
  amount: number;
  signature: string | null;
  text: string;
  originalCurrency: string | null;
  /** Currency of `amount`; ILS when not given. */
  currency?: string;
  originalAmount?: number | null;
}

export interface PendingMatch {
  decision: 'same' | 'ambiguous' | 'none';
  pendingId: string | null;
  candidates: { id: string; score: number; detail: string }[];
}

export function matchPending(
  incoming: Omit<PendingRow, 'id'>,
  pending: PendingRow[],
  opts: { days: number; amountPct: number },
): PendingMatch {
  const cands: { id: string; score: number; detail: string }[] = [];
  for (const p of pending) {
    if (p.accountId !== incoming.accountId || Math.sign(p.amount) !== Math.sign(incoming.amount)) continue;
    const d = Math.abs(diffDays(p.txnDate, incoming.txnDate));
    if (d > opts.days) continue;
    const foreign = !!(p.originalCurrency && p.originalCurrency !== 'ILS');
    const tolPct = foreign ? Math.max(opts.amountPct, 8) : opts.amountPct; // FX pending is an estimate
    // A pending foreign charge is listed in its own currency, the posted one in shekels with the original beside it.
    const sameCurrency = (p.currency ?? 'ILS') === (incoming.currency ?? 'ILS');
    if (!sameCurrency && (incoming.originalCurrency !== p.currency || incoming.originalAmount == null)) continue;
    const amount = Math.abs(sameCurrency ? incoming.amount : incoming.originalAmount!);
    const diff = Math.abs(Math.abs(p.amount) - amount);
    if (diff > amount * tolPct / 100 + 100) continue;
    let textSim = p.signature && incoming.signature ? (p.signature === incoming.signature ? 1 : trigramSimilarity(p.signature, incoming.signature)) : trigramSimilarity(p.text, incoming.text);
    if (diff === 0 && d <= 1 && isNamePrefix(p.text, incoming.text)) textSim = Math.max(textSim, 0.8);
    if (textSim < 0.5) continue;
    const score = textSim * 0.5 + (diff === 0 ? 0.3 : 0.2) + (d === 0 ? 0.2 : 0.1);
    cands.push({ id: p.id, score: Number(score.toFixed(3)), detail: `טקסט ${textSim.toFixed(2)}, הפרש ₪${(diff / 100).toFixed(2)}, ${d} ימים` });
  }
  cands.sort((a, b) => b.score - a.score);
  if (!cands.length) return { decision: 'none', pendingId: null, candidates: [] };
  if (cands.length > 1 && cands[0]!.score - cands[1]!.score < 0.15) return { decision: 'ambiguous', pendingId: null, candidates: cands };
  return { decision: 'same', pendingId: cands[0]!.id, candidates: cands };
}
