/**
 * Merchant normalization (plan §10.1). Produces the signature used for learning, rules,
 * recurring detection and "apply to similar". A generic name (העברה, תשלום…) yields NO
 * signature, so nothing is learned from it.
 */
import { basicNormalize, cmpForm, containsPhrase, foldFinals } from './text.ts';

export type TermList =
  | 'generic_name' | 'card_settlement' | 'noise_token' | 'intermediary' | 'refund_word' | 'salary_word'
  | 'savings_word' | 'securities_word' | 'transfer_word' | 'cash_word' | 'fee_word' | 'loan_word' | 'credit_line_word' | 'city';

export interface Lexicon {
  terms: Partial<Record<TermList, string[]>>;
  /** alias (cmp form) → canonical brand (cmp form) */
  aliases: Map<string, string>;
}

export function makeLexicon(rows: { list: string; term: string }[], aliases: { alias: string; canonical: string }[]): Lexicon {
  const terms: Partial<Record<TermList, string[]>> = {};
  for (const r of rows) (terms[r.list as TermList] ??= []).push(r.term);
  return { terms, aliases: new Map(aliases.map((a) => [cmpForm(a.alias), cmpForm(a.canonical)])) };
}

export interface Normalized {
  /** Original text chosen as the source (merchant or description). */
  source: 'merchant' | 'description' | 'memo' | 'none';
  /** Cleaned display-ish text (final letters kept). */
  clean: string;
  /** Comparison form of `clean` – what rules/directory/sector match against. */
  text: string;
  /** Learning key; null when the text is generic or empty. */
  signature: string | null;
  brand: string | null;
  intermediary: string | null;
  isGeneric: boolean;
  removed: string[];     // what was stripped and why (for the explanation screen)
  memoText: string;      // comparison form of memo
  fullText: string;      // text + memo + description, for kind detection
}

const INTERMEDIARY_RE = /^(paypal|pp|google|sq|sumup|amzn mktp|amzn)\s*\*\s*(.+)$/;

function stripNoise(s: string, lex: Lexicon, removed: string[]): string {
  let out = s;
  const rm = (re: RegExp, why: string) => {
    out = out.replace(re, (m) => {
      if (m.trim()) removed.push(`${why}: "${m.trim()}"`);
      return ' ';
    });
  };
  rm(/\b\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?\b/g, 'תאריך');
  rm(/(?:סניף|מסוף|קופה|terminal|branch)\s*\d+/g, 'סניף/מסוף');
  rm(/(?<![\p{L}])\d{4,}(?![\p{L}])/gu, 'מספר ארוך');
  rm(/[*_|\\,;:!?()[\]{}#~^+=<>]/g, 'סימן');
  rm(/\s-\s|^-|-$/g, 'מקף');
  for (const t of lex.terms.noise_token ?? []) {
    const p = basicNormalize(t);
    const re = new RegExp(`(^|\\s)${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`, 'g');
    rm(re, 'מילת רעש');
  }
  out = out.replace(/\s+/g, ' ').trim();
  // City names are removed only if something meaningful remains.
  for (const c of lex.terms.city ?? []) {
    const p = basicNormalize(c);
    if (out !== p && out.endsWith(` ${p}`)) {
      removed.push(`עיר: "${p}"`);
      out = out.slice(0, -p.length - 1).trim();
    }
  }
  // Gershayim/geresh inside words vary between banks (משהב"ט / משהבט) – drop them.
  out = out.replace(/["']/g, '').replace(/(^|\s)[.-]+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
  return out;
}

function isGenericText(cmp: string, lex: Lexicon): boolean {
  if (!cmp || cmp.length < 2) return true;
  if (/^[\d\s.,'"-]+$/.test(cmp)) return true;
  const generic = (lex.terms.generic_name ?? []).map(cmpForm);
  if (generic.includes(cmp)) return true;
  // "העברה לחשבון" / "הוראת קבע" + digits only → still generic
  const stripped = cmp.replace(/\d+/g, '').replace(/\s+/g, ' ').trim();
  return generic.includes(stripped);
}

export function resolveBrand(cmp: string, lex: Lexicon): string | null {
  if (!cmp) return null;
  if (lex.aliases.has(cmp)) return lex.aliases.get(cmp)!;
  let best: [string, string] | null = null;
  for (const [alias, canonical] of lex.aliases) {
    if (containsPhrase(cmp, alias) && (!best || alias.length > best[0].length)) best = [alias, canonical];
  }
  return best ? best[1] : null;
}

export function normalizeMerchant(
  input: { merchant?: string | null; description?: string | null; memo?: string | null },
  lex: Lexicon,
): Normalized {
  const removed: string[] = [];
  const memoText = cmpForm(input.memo);
  const descCmp = cmpForm(input.description);
  const candidates: [Normalized['source'], string | null | undefined][] = [
    ['merchant', input.merchant],
    ['description', input.description],
    ['memo', input.memo],
  ];
  type Pick = { source: Normalized['source']; clean: string; intermediary: string | null };
  let chosen: Pick | null = null;
  let firstNonEmpty: Pick | null = null;
  for (const [source, raw] of candidates) {
    let b = basicNormalize(raw);
    if (!b) continue;
    let intermediary: string | null = null;
    const m = INTERMEDIARY_RE.exec(b);
    if (m) {
      intermediary = m[1]!;
      b = m[2]!;
      removed.push(`מתווך: "${intermediary}"`);
    } else if (b.startsWith('apple.com/bill')) {
      intermediary = 'apple';
    }
    const clean = stripNoise(b, lex, removed);
    const c = { source, clean, intermediary };
    firstNonEmpty ??= c;
    if (!isGenericText(foldFinals(clean), lex)) {
      chosen = c;
      break;
    }
    removed.push(`שם גנרי (${source}): "${clean}"`);
  }
  const pick = chosen ?? firstNonEmpty;
  const clean = pick?.clean ?? '';
  const text = foldFinals(clean);
  const isGeneric = !chosen;
  const signature = isGeneric ? null : text;
  return {
    source: pick?.source ?? 'none',
    clean,
    text,
    signature,
    brand: signature ? (resolveBrand(signature, lex) ?? signature) : null,
    intermediary: pick?.intermediary ?? null,
    isGeneric,
    removed,
    memoText,
    fullText: [text, memoText, descCmp].filter(Boolean).join(' | '),
  };
}
