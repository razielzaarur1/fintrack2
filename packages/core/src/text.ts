/** Text normalization + safe word matching shared by every engine. */

const NIQQUD = /[֑-ׇ]/g;
const FINALS: Record<string, string> = { 'ם': 'מ', 'ן': 'נ', 'ץ': 'צ', 'ף': 'פ', 'ך': 'כ' };

/** Lower-case, NFKC, no niqqud, unified quotes, collapsed spaces. Keeps final letters. */
export function basicNormalize(s: string | null | undefined): string {
  if (!s) return '';
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(NIQQUD, '')
    .replace(/[״“”„]/g, '"')
    .replace(/[׳‘’`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Comparison form: final letters folded (ם→מ …). Used only for matching, never for display. */
export function foldFinals(s: string): string {
  return s.replace(/[םןץףך]/g, (c) => FINALS[c] ?? c);
}

export function cmpForm(s: string | null | undefined): string {
  return foldFinals(basicNormalize(s));
}

const reCache = new Map<string, RegExp>();
const HEB = /[א-ת]/;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whole-word/phrase match on comparison forms. Hebrew phrases tolerate up to two one-letter
 * prefixes (ב ל ה מ ש ו כ), so "בשופרסל" matches "שופרסל" but "מקסים" never matches "מקס".
 */
export function containsPhrase(text: string, phrase: string): boolean {
  const p = cmpForm(phrase);
  if (!p) return false;
  let re = reCache.get(p);
  if (!re) {
    const prefix = HEB.test(p[0] ?? '') ? '(?:[בלהמשוכ]{0,2})' : '';
    re = new RegExp(`(?:^|[^\\p{L}\\p{N}])${prefix}${escapeRe(p)}(?=$|[^\\p{L}\\p{N}])`, 'u');
    reCache.set(p, re);
  }
  return re.test(text);
}

export function findPhrases(text: string, phrases: readonly string[]): string[] {
  return phrases.filter((p) => containsPhrase(text, p));
}

/** Character-trigram Jaccard similarity (0..1) for fuzzy signature matching. */
export function trigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (s: string) => {
    const t = `  ${s} `;
    const out = new Set<string>();
    for (let i = 0; i < t.length - 2; i++) out.add(t.slice(i, i + 3));
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/** The card company often lists a pending charge under the start of the full name ("כספומט" → "כספומט בינלאומי אריאל"). */
export function isNamePrefix(a: string, b: string): boolean {
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  return s.length >= 3 && (l === s || l.startsWith(`${s} `));
}
