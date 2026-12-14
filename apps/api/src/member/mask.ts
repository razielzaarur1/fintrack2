/**
 * Texts from the bank can hold account, card or reference numbers. Every answer of the additional user's site goes
 * through here: six digits in a row or more, and long numbers written in groups, are covered in any text, except the
 * fields below.
 */
/** Ids and formulas the page sends back as they are, drawings, and texts people wrote themselves. */
const AS_IS = new Set(['key', 'merchantKey', 'token', 'url', 'source', 'source_text', 'custom_svg', 'userDescription', 'body', 'note', 'excludedReason']);
const PLAIN = [/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-][\d:]+)?)?$/, /^#[0-9a-f]{6}$/i, /^-?\d+\.\d+$/];

/** 12-345-67890, 1234/5678/9012. Not a part of an id, where letters come before. */
const GROUPED = /(?<![0-9A-Za-z]|[0-9A-Za-z][-/])\d+(?:[-/]\d+)+(?![0-9A-Za-z])/g;
const CARD = /(?<!\d)\d{4}(?: \d{4}){3}(?!\d)/g;
const DATES = /\b(?:19|20)\d\d[-/](?:0[1-9]|1[0-2])(?:[-/](?:0[1-9]|[12]\d|3[01]))?\b|\b(?:0?[1-9]|[12]\d|3[01])([-/])(?:0?[1-9]|1[0-2])\1(?:(?:19|20)\d\d|\d\d)\b|^(?:19|20)\d\d[-/](?:19|20)\d\d$/g;
const cover = (s: string) => s.replace(GROUPED, (n) => (n.replace(DATES, '').replace(/\D/g, '').length >= 8 ? '****' : n)).replace(CARD, '****').replace(/\d{6,}/g, '****');

export function maskNumbers(v: unknown, key = ''): unknown {
  if (typeof v === 'string') return AS_IS.has(key) || PLAIN.some((p) => p.test(v)) ? v : cover(v);
  if (Array.isArray(v)) return v.map((x) => maskNumbers(x, key));
  if (v instanceof Date) return v;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskNumbers(x, k)]));
  return v;
}
