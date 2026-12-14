/**
 * Linking engine (plan §8). Every proposal carries a full explanation: score parts, the
 * structural conditions that were checked, and the alternatives that were considered.
 *
 * Decision rule (§8.3): link automatically only when exactly ONE candidate passes the
 * structural checks and the score threshold AND it is clearly ahead of the runner-up.
 * Two or more plausible candidates → "ambiguous": nothing is linked, the user is asked.
 */
import type { AccountKind, LinkType, TxKind } from '@fintrack/contracts';
import { businessDaysBetween, diffDays } from './dates.ts';

export interface LinkTxn {
  id: string;
  accountId: string;
  accountKind: AccountKind;
  institution: string | null;
  txnDate: string;
  postedDate: string | null;
  amount: number;              // agorot, signed
  currency: string;
  originalCurrency: string | null;
  kind: TxKind;
  status: 'pending' | 'posted' | 'voided';
  signature: string | null;
  brand: string | null;
  text: string;                // comparison form (merchant + memo), for mentions
  categoryId?: string | null;
  installmentTotal?: number | null;
}

export interface ScorePart {
  name: string;
  value: number;               // 0..1 contribution
  detail: string;
}

export interface Candidate {
  bId?: string;
  statementKeys?: string[];
  score: number;
  parts: ScorePart[];
  label: string;
}

export interface LinkProposal {
  type: LinkType;
  aId: string;
  decision: 'auto' | 'suggest' | 'ambiguous' | 'none';
  chosen: Candidate | null;
  alternatives: Candidate[];
  checks: string[];            // structural conditions verified
  explanation: string;
}

export interface LinkPolicy {
  minScore: number;
  minRunnerUpGap: number;
  mode: 'auto' | 'suggest' | 'off';
}

function decide(type: LinkType, aId: string, cands: Candidate[], policy: LinkPolicy, checks: string[], what: string): LinkProposal {
  const sorted = [...cands].sort((x, y) => y.score - x.score);
  const passing = sorted.filter((c) => c.score >= policy.minScore);
  const top = passing[0];
  if (!top || policy.mode === 'off') {
    return { type, aId, decision: 'none', chosen: null, alternatives: sorted.slice(0, 5), checks, explanation: sorted.length ? `לא נמצא ${what} מעל הסף (${policy.minScore})` : `לא נמצא ${what}` };
  }
  const second = passing[1];
  if (second && top.score - second.score < policy.minRunnerUpGap) {
    return {
      type, aId, decision: 'ambiguous', chosen: null, alternatives: passing.slice(0, 5), checks,
      explanation: `נמצאו ${passing.length} מועמדים מתאימים ל${what} – לא קושר אוטומטית, נדרשת בחירה`,
    };
  }
  return {
    type, aId, decision: policy.mode === 'auto' ? 'auto' : 'suggest', chosen: top, alternatives: sorted.filter((c) => c !== top).slice(0, 4), checks,
    explanation: `${what}: "${top.label}" (ציון ${top.score.toFixed(2)}${second ? `, המועמד הבא ${second.score.toFixed(2)}` : ''})`,
  };
}

function amountScore(a: number, b: number, tolAbs = 100, tolPct = 0.005): { value: number; detail: string } {
  const diff = Math.abs(Math.abs(a) - Math.abs(b));
  const tol = Math.max(tolAbs, Math.abs(b) * tolPct);
  if (diff === 0) return { value: 1, detail: 'סכום זהה' };
  if (diff <= tol) return { value: 0.9, detail: `הפרש ₪${(diff / 100).toFixed(2)}` };
  return { value: 0, detail: `הפרש ₪${(diff / 100).toFixed(2)} – מחוץ לטווח` };
}

// ── Card statements ─────────────────────────────────────────────────────────────────────

export interface Statement {
  key: string;                 // `${cardAccountId}|${chargeDate}`
  cardAccountId: string;
  institution: string | null;
  fundingAccountId: string | null;
  chargeDate: string;
  itemsTotal: number;          // signed sum (normally negative)
  txnIds: string[];
}

/**
 * Group card transactions by the ACTUAL charge date (posted_date) – not by a fixed cycle.
 * A mid-month immediate charge or a deferred charge simply forms its own group, so nothing
 * is "missing" from the regular statement.
 */
export function buildStatements(cardTxns: LinkTxn[], funding: Map<string, string | null>): Statement[] {
  const groups = new Map<string, Statement>();
  for (const t of cardTxns) {
    if (t.accountKind !== 'credit_card' || t.status === 'voided') continue;
    const chargeDate = t.postedDate ?? null;
    if (!chargeDate) continue;
    const key = `${t.accountId}|${chargeDate}`;
    const g = groups.get(key) ?? { key, cardAccountId: t.accountId, institution: t.institution, fundingAccountId: funding.get(t.accountId) ?? null, chargeDate, itemsTotal: 0, txnIds: [] };
    g.itemsTotal += t.amount;
    g.txnIds.push(t.id);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => a.chargeDate.localeCompare(b.chargeDate));
}

/** Match a bank-side card charge to one statement or to several statements of the same issuer and date. */
export function matchSettlement(
  bank: LinkTxn,
  statements: Statement[],
  opts: { policy: LinkPolicy; businessDays: number; institutionNames: Map<string, string[]> },
): LinkProposal {
  const checks: string[] = [];
  if (bank.accountKind !== 'checking') {
    return { type: 'settles_statement', aId: bank.id, decision: 'none', chosen: null, alternatives: [], checks: ['צד הבנק חייב להיות עו"ש – לא מתקיים'], explanation: 'לא חשבון עו"ש' };
  }
  checks.push('צד הבנק הוא חשבון עו"ש', 'הצד השני הוא כרטיס אשראי (חשבון אחר)');
  const bankDate = bank.postedDate ?? bank.txnDate;
  // A debit pays a bill; a credit from the card company returns one – the signs have to agree.
  const near = statements.filter((s) => Math.abs(businessDaysBetween(s.chargeDate, bankDate)) <= opts.businessDays && s.itemsTotal !== 0 && Math.sign(s.itemsTotal) === Math.sign(bank.amount));
  // Single statements + combinations of statements of the same issuer and charge date (one debit for several cards).
  const options: Statement[][] = near.map((s) => [s]);
  const byIssuerDate = new Map<string, Statement[]>();
  for (const s of near) {
    const k = `${s.institution}|${s.chargeDate}`;
    (byIssuerDate.get(k) ?? byIssuerDate.set(k, []).get(k)!).push(s);
  }
  for (const group of byIssuerDate.values()) if (group.length > 1) options.push(group);

  const cands: Candidate[] = [];
  for (const opt of options) {
    const total = opt.reduce((a, s) => a + s.itemsTotal, 0);
    const amt = amountScore(bank.amount, total);
    if (amt.value === 0) continue;
    const parts: ScorePart[] = [{ name: 'סכום', value: amt.value, detail: amt.detail }];
    const bd = Math.abs(businessDaysBetween(opt[0]!.chargeDate, bankDate));
    parts.push({ name: 'תאריך', value: bd === 0 ? 1 : bd === 1 ? 0.85 : 0.6, detail: bd === 0 ? 'אותו יום חיוב' : `${bd} ימי עסקים מתאריך החיוב` });
    const fundingIds = new Set(opt.map((s) => s.fundingAccountId).filter(Boolean));
    if (fundingIds.size && !fundingIds.has(bank.accountId)) continue; // explicit funding account mismatch → impossible
    parts.push({ name: 'חשבון חיוב', value: fundingIds.size ? 1 : 0.7, detail: fundingIds.size ? 'הכרטיס מוגדר לחיוב מהחשבון הזה' : 'לכרטיס לא הוגדר חשבון חיוב' });
    const names = opts.institutionNames.get(opt[0]!.institution ?? '') ?? [];
    const mentions = names.some((n) => bank.text.includes(n));
    parts.push({ name: 'אזכור חברת האשראי', value: mentions ? 1 : 0.6, detail: mentions ? 'שם חברת האשראי מופיע בתיאור החיוב' : 'שם חברת האשראי לא מופיע' });
    const score = parts.reduce((a, p) => a * (0.5 + p.value / 2), 1) ** 0.5; // geometric blend, 1 = perfect
    cands.push({ statementKeys: opt.map((s) => s.key), score: Number(score.toFixed(4)), parts, label: `${opt.length > 1 ? `${opt.length} כרטיסים, ` : ''}חיוב ${opt[0]!.chargeDate}, ₪${(-total / 100).toFixed(2)}` });
  }
  return decide('settles_statement', bank.id, cands, opts.policy, checks, 'דף חיוב תואם');
}

/**
 * One card transaction that the bank charged or returned on its own line (an immediate charge, or a refund paid
 * out separately) – no statement total equals it. Needs the exact amount, the same direction, the charge date
 * close to the bank line, and the card company named in it.
 */
export function matchCardRow(
  bank: LinkTxn,
  cardRows: LinkTxn[],
  opts: { policy: LinkPolicy; businessDays: number; institutionNames: Map<string, string[]>; funding: Map<string, string | null> },
): LinkProposal {
  const checks = ['צד הבנק הוא חשבון עו"ש', 'סכום זהה בדיוק ובאותו כיוון', 'שם חברת האשראי מופיע בשורת הבנק', `מועד החיוב בטווח של ${opts.businessDays} ימי עסקים`];
  const bankDate = bank.postedDate ?? bank.txnDate;
  const found: { row: LinkTxn; gap: number }[] = [];
  for (const r of cardRows) {
    if (r.accountKind !== 'credit_card' || r.status === 'voided' || r.amount !== bank.amount) continue;
    if (!(opts.institutionNames.get(r.institution ?? '') ?? []).some((n) => bank.text.includes(n))) continue;
    const funds = opts.funding.get(r.accountId);
    if (funds && funds !== bank.accountId) continue;
    const gap = Math.min(...[r.postedDate, r.txnDate].filter((d): d is string => !!d).map((d) => Math.abs(businessDaysBetween(d, bankDate))));
    if (gap <= opts.businessDays) found.push({ row: r, gap });
  }
  found.sort((a, b) => a.gap - b.gap || a.row.txnDate.localeCompare(b.row.txnDate));
  // Identical rows on one card are interchangeable (one is taken per bank line). Different cards are a real question.
  const oneCard = new Set(found.map((f) => f.row.accountId)).size === 1;
  const cands: Candidate[] = found.slice(0, oneCard ? 1 : 5).map(({ row, gap }) => ({
    bId: row.id, score: gap === 0 ? 1 : 0.92,
    parts: [{ name: 'סכום', value: 1, detail: 'סכום זהה בדיוק' }, { name: 'תאריך', value: gap === 0 ? 1 : 0.85, detail: gap === 0 ? 'אותו יום' : `${gap} ימי עסקים` }, { name: 'אזכור חברת האשראי', value: 1, detail: 'שם חברת האשראי מופיע בשורת הבנק' }],
    label: `עסקת כרטיס ${row.txnDate}, ₪${(Math.abs(row.amount) / 100).toFixed(2)}`,
  }));
  return decide('settles_statement', bank.id, cands, opts.policy, checks, bank.amount < 0 ? 'עסקת כרטיס שחויבה בשורה נפרדת' : 'זיכוי בכרטיס שהוחזר בשורה נפרדת');
}

// ── Own transfers ───────────────────────────────────────────────────────────────────────

const TRANSFER_KINDS: AccountKind[] = ['checking', 'savings', 'wallet'];

export function matchTransfer(a: LinkTxn, pool: LinkTxn[], opts: { policy: LinkPolicy; days: number; transferWords: (t: LinkTxn) => boolean }): LinkProposal {
  const checks = ['שני חשבונות שונים שלי (עו"ש/חיסכון/ארנק)', 'סימן הפוך וסכום זהה', `עד ${opts.days} ימים`];
  if (!TRANSFER_KINDS.includes(a.accountKind)) return { type: 'transfer_pair', aId: a.id, decision: 'none', chosen: null, alternatives: [], checks, explanation: 'סוג חשבון לא מתאים להעברה' };
  const cands: Candidate[] = [];
  for (const b of pool) {
    if (b.id === a.id || b.accountId === a.accountId || !TRANSFER_KINDS.includes(b.accountKind)) continue;
    if (Math.sign(b.amount) === Math.sign(a.amount) || Math.abs(b.amount) !== Math.abs(a.amount)) continue;
    const d = Math.abs(diffDays(a.txnDate, b.txnDate));
    if (d > opts.days) continue;
    const words = (opts.transferWords(a) ? 1 : 0) + (opts.transferWords(b) ? 1 : 0);
    const parts: ScorePart[] = [
      { name: 'סכום', value: 1, detail: 'סכום זהה בסימן הפוך' },
      { name: 'תאריך', value: d === 0 ? 1 : 0.8, detail: d === 0 ? 'אותו יום' : `${d} ימים הפרש` },
      { name: 'מילת העברה', value: words === 2 ? 1 : words === 1 ? 0.8 : 0.3, detail: `${words} מתוך 2 הצדדים מכילים מילת העברה` },
    ];
    const score = Math.min(...parts.map((p) => p.value)) * 0.4 + (parts.reduce((s, p) => s + p.value, 0) / parts.length) * 0.6;
    cands.push({ bId: b.id, score: Number(score.toFixed(4)), parts, label: `${b.txnDate} ₪${(Math.abs(b.amount) / 100).toFixed(2)} בחשבון אחר` });
  }
  return decide('transfer_pair', a.id, cands, opts.policy, checks, 'העברה עצמית');
}

// ── Refunds ─────────────────────────────────────────────────────────────────────────────

export function matchRefund(refund: LinkTxn, purchases: LinkTxn[], opts: { policy: LinkPolicy; lookbackDays: number }): LinkProposal {
  const checks = ['קנייה קודמת באותו עסק', 'סכום הקנייה ≥ סכום הזיכוי', `עד ${opts.lookbackDays} ימים אחורה`];
  const cands: Candidate[] = [];
  const key = refund.brand ?? refund.signature;
  if (!key) return { type: 'refund_of', aId: refund.id, decision: 'none', chosen: null, alternatives: [], checks, explanation: 'אין חתימת עסק לזיכוי' };
  for (const p of purchases) {
    if (p.id === refund.id || p.amount >= 0 || (p.brand ?? p.signature) !== key) continue;
    const back = diffDays(refund.txnDate, p.txnDate);
    if (back < 0 || back > opts.lookbackDays) continue;
    if (Math.abs(p.amount) < refund.amount) continue;
    const exact = Math.abs(p.amount) === refund.amount;
    const parts: ScorePart[] = [
      { name: 'עסק', value: 1, detail: 'אותו עסק' },
      { name: 'סכום', value: exact ? 1 : 0.7, detail: exact ? 'סכום זהה (זיכוי מלא)' : `זיכוי חלקי: ₪${(refund.amount / 100).toFixed(2)} מתוך ₪${(Math.abs(p.amount) / 100).toFixed(2)}` },
      { name: 'חשבון', value: p.accountId === refund.accountId ? 1 : 0.7, detail: p.accountId === refund.accountId ? 'אותו כרטיס/חשבון' : 'חשבון אחר' },
      { name: 'זמן', value: back <= 30 ? 1 : back <= 90 ? 0.85 : 0.7, detail: `${back} ימים אחרי הקנייה` },
    ];
    const score = parts.reduce((s, x) => s + x.value, 0) / parts.length;
    cands.push({ bId: p.id, score: Number(score.toFixed(4)), parts, label: `קנייה ${p.txnDate} ₪${(Math.abs(p.amount) / 100).toFixed(2)}` });
  }
  // A full refund on the same card at the same business is not a guess. It is linked by itself (unless refund
  // linking is off), to the closest such purchase – several identical ones are interchangeable.
  const exact = cands.filter((c) => c.parts[1]!.value === 1 && c.parts[2]!.value === 1).sort((a, b) => b.score - a.score || b.label.localeCompare(a.label));
  const top = exact[0];
  if (top && opts.policy.mode !== 'off') {
    return { type: 'refund_of', aId: refund.id, decision: 'auto', chosen: top, alternatives: cands.filter((c) => c !== top).slice(0, 4), checks: [...checks, 'זיכוי מלא באותו כרטיס'], explanation: `זיכוי מלא של "${top.label}" – אותו עסק, אותו סכום ואותו כרטיס` };
  }
  return decide('refund_of', refund.id, cands, opts.policy, checks, 'קנייה מקורית לזיכוי');
}

// ── Prepaid loads ───────────────────────────────────────────────────────────────────────

export interface PrepaidLoadRule {
  textContains?: string[];     // comparison-form phrases the funding charge contains
  fundingAccountIds?: string[];
  days?: number;
}

export function matchPrepaidLoad(load: LinkTxn, pool: LinkTxn[], opts: { policy: LinkPolicy; rule: PrepaidLoadRule | null; discountPct: number }): LinkProposal {
  const days = opts.rule?.days ?? 3;
  const checks = ['טעינה בכרטיס נטען', 'חיוב בחשבון אחר', `עד ${days} ימים`, opts.discountPct ? `סכום אחרי הנחה ${opts.discountPct}%` : 'סכום זהה'];
  const expected = Math.round(load.amount * (1 - opts.discountPct / 100));
  const cands: Candidate[] = [];
  for (const b of pool) {
    if (b.id === load.id || b.accountId === load.accountId || b.amount >= 0) continue;
    if (opts.rule?.fundingAccountIds?.length && !opts.rule.fundingAccountIds.includes(b.accountId)) continue;
    const d = Math.abs(diffDays(b.txnDate, load.txnDate));
    if (d > days) continue;
    const amt = amountScore(b.amount, expected);
    if (amt.value === 0 && Math.abs(b.amount) !== load.amount) continue;
    const textHit = opts.rule?.textContains?.some((p) => b.text.includes(p)) ?? false;
    const parts: ScorePart[] = [
      { name: 'סכום', value: amt.value || 0.8, detail: amt.value ? amt.detail : 'סכום מלא (ללא הנחה)' },
      { name: 'תאריך', value: d === 0 ? 1 : 0.8, detail: `${d} ימים הפרש` },
      { name: 'כלל זיהוי', value: textHit ? 1 : opts.rule?.textContains?.length ? 0.3 : 0.7, detail: textHit ? 'תואם את כלל הזיהוי שהגדרת' : 'לא תואם טקסט מוגדר' },
    ];
    const score = parts.reduce((s, x) => s + x.value, 0) / parts.length;
    cands.push({ bId: b.id, score: Number(score.toFixed(4)), parts, label: `חיוב ${b.txnDate} ₪${(Math.abs(b.amount) / 100).toFixed(2)}` });
  }
  return decide('prepaid_load_pair', load.id, cands, opts.policy, checks, 'חיוב מימון לטעינה');
}

// ── Fees ────────────────────────────────────────────────────────────────────────────────

export function matchFee(fee: LinkTxn, pool: LinkTxn[], opts: { policy: LinkPolicy; days?: number }): LinkProposal {
  const days = opts.days ?? 2;
  const checks = ['שורת עמלה נפרדת', 'עסקה באותו חשבון', `עד ${days} ימים`];
  const cands: Candidate[] = [];
  for (const p of pool) {
    if (p.id === fee.id || p.accountId !== fee.accountId || p.amount >= 0 || p.kind === 'fee') continue;
    const d = Math.abs(diffDays(p.txnDate, fee.txnDate));
    if (d > days) continue;
    const foreign = !!p.originalCurrency && p.originalCurrency !== p.currency;
    const ratio = Math.abs(fee.amount) / Math.abs(p.amount);
    const parts: ScorePart[] = [
      { name: 'מט"ח', value: foreign ? 1 : 0.4, detail: foreign ? `עסקה ב-${p.originalCurrency}` : 'עסקה בשקלים' },
      { name: 'תאריך', value: d === 0 ? 1 : 0.8, detail: `${d} ימים הפרש` },
      { name: 'יחס', value: ratio <= 0.05 ? 1 : ratio <= 0.1 ? 0.6 : 0.2, detail: `העמלה ${(ratio * 100).toFixed(1)}% מהעסקה` },
    ];
    const score = parts.reduce((s, x) => s + x.value, 0) / parts.length;
    cands.push({ bId: p.id, score: Number(score.toFixed(4)), parts, label: `עסקה ${p.txnDate} ₪${(Math.abs(p.amount) / 100).toFixed(2)}` });
  }
  return decide('fee_of', fee.id, cands, opts.policy, checks, 'עסקה לעמלה');
}

// ── Installments ────────────────────────────────────────────────────────────────────────

export interface InstallmentInfo {
  number: number;
  total: number;
}

/** Parse installment info from scraper raw data ({number,total} or "3 מתוך 12" / "3/12"). */
export function parseInstallments(raw: unknown): InstallmentInfo | null {
  if (!raw) return null;
  if (typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    const number = Number(r.number ?? r.current);
    const total = Number(r.total ?? r.count);
    if (Number.isInteger(number) && Number.isInteger(total) && total > 1 && number >= 1 && number <= total) return { number, total };
    return null;
  }
  const m = /(\d+)\s*(?:מתוך|\/|of)\s*(\d+)/.exec(String(raw));
  if (!m) return null;
  const number = Number(m[1]);
  const total = Number(m[2]);
  return total > 1 && number >= 1 && number <= total ? { number, total } : null;
}

/** Stable key of an installment deal: same card, merchant, deal date, count and payment size. */
export function installmentPlanKey(t: { accountId: string; signature: string | null; txnDate: string; amount: number }, info: InstallmentInfo): string {
  return [t.accountId, t.signature ?? '?', t.txnDate, info.total, Math.abs(t.amount)].join('|');
}

/** Remaining known future payments of a plan, used by the cash-flow forecast. */
export function remainingInstallments(lastPaid: { postedDate: string; number: number }, info: { total: number; amount: number }): { date: string; amount: number; number: number }[] {
  const out: { date: string; amount: number; number: number }[] = [];
  const [y, m, d] = lastPaid.postedDate.split('-').map(Number) as [number, number, number];
  for (let n = lastPaid.number + 1, i = 1; n <= info.total; n++, i++) {
    const idx = y * 12 + (m - 1) + i;
    const yy = Math.floor(idx / 12);
    const mm = (idx % 12) + 1;
    const dim = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    out.push({ date: `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, dim)).padStart(2, '0')}`, amount: info.amount, number: n });
  }
  return out;
}

