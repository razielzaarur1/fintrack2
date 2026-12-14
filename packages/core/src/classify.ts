/**
 * Classification engine (plan §10). Algorithm first, AI last, every decision explained.
 *
 * Stage order (stops at the first stage that decides):
 *   1 manual → 2 inherited from a link (refund→purchase, installment→plan, fee→purchase)
 *   → 3 structural kind → 4 user rule → 5 weighted evidence → (6 AI, by the caller) → 7 default.
 *
 * Pure: everything it needs is passed in, so the same code runs in the worker, in the
 * "why this category" screen, in the backtest and in the golden-set tests.
 */
import type { CategorySource, Settings, StatsBehavior, TxKind } from '@fintrack/contracts';

type ClassifySettings = Settings['classify'];
import { structuralCategoryKey } from './kind.ts';
import type { Normalized } from './normalize.ts';
import { cmpForm, containsPhrase, trigramSimilarity } from './text.ts';

export const ENGINE_VERSION = 'c2.0';

/**
 * Scoring is a split of 100 points – every number the user sees adds up.
 * Each source that has an opinion gets a weight (points it can hand out) and says how it is split between
 * categories (shares adding to at most 1). If the weights add up to more than 100 they are scaled down together;
 * whatever nobody claims stays "undecided". A category's score = the points it received.
 */
export const WEIGHTS = {
  /** Your own confirmations of this business: 1 → 55, 2 → 75, 3 or more → 90. */
  history: [55, 75, 90],
  similarFactor: 0.7,
  amountBand: 30,
  directory: 75,
  directoryAmbiguous: 35,
  sector: 40,
  sectorBroad: 20,        // a broad sector next to a source that knows more: it follows that source, with less weight
  ai: 65,                 // below the automatic threshold: Gemini alone only suggests
  purchasesConfirmed: 85, // a refund follows how the purchases at the same business were counted
  purchasesAuto: 55,
  recurring: 35,
} as const;

export interface CategoryInfo {
  id: string;
  name: string;
  parentId: string | null;
  behavior: StatsBehavior;
  systemKey: string | null;
  archived: boolean;
}

export interface RuleConditions {
  signature?: { op: 'exact' | 'contains' | 'regex'; value: string };
  direction?: 'debit' | 'credit';
  accountIds?: string[];
  amountMin?: number;      // absolute agorot
  amountMax?: number;
  memoContains?: string;
  dayFrom?: number;
  dayTo?: number;
  kinds?: TxKind[];
}

export interface Rule {
  id: string;
  name?: string | null;
  conditions: RuleConditions;
  categoryId: string | null;
  priority: number;
  updatedAt: string;
  isActive: boolean;
}

export interface DirectoryEntry {
  id: string;
  pattern: string;
  matchType: 'word' | 'exact' | 'prefix' | 'regex';
  categoryId: string;
  ambiguous: boolean;
}

export interface SectorEntry {
  sector: string;
  direction: 'debit' | 'credit' | 'any';
  categoryId: string;
  /** Set on a broad sector: the other categories it also covers ("מזון וצריכה" includes drugstores). */
  also?: string[];
}

/** A previous transaction of the same (or a similar) signature. */
export interface HistoryItem {
  date: string;
  amount: number;            // agorot, signed
  categoryId: string | null;
  source: CategorySource;
  reviewed: boolean;
}

export interface ClassifyContext {
  categories: Map<string, CategoryInfo>;
  bySystemKey: Map<string, string>;
  rules: Rule[];
  directory: DirectoryEntry[];
  sectors: SectorEntry[];
  /** signature → history (all prior txns of that signature, any source) */
  history: Map<string, HistoryItem[]>;
  settings: ClassifySettings;
  today: string;
}

export interface ClassifyInput {
  amount: number;
  accountId: string;
  accountKind: string;
  kind: TxKind;
  txnDate: string;
  norm: Normalized;
  sectorText: string | null;           // card-company category (comparison form)
  current: { categoryId: string | null; source: CategorySource } | null;
  inherited?: { categoryId: string; via: 'refund_of' | 'installment_of' | 'fee_of'; fromTxnId: string } | null;
  recurringCategoryId?: string | null;
  /** For a refund: the purchases (debits) at the same business, with how each is currently classified. */
  purchases?: HistoryItem[] | null;
  /** The words that say this is a purchase of securities (empty = it is not). */
  securities?: string[];
  /** Gemini's probability distribution for this transaction (if it was asked). */
  aiOpinion?: { candidates: { categoryId: string; p: number }[]; reason: string | null } | null;
}

export interface Evidence {
  source: 'history' | 'history_amount' | 'directory' | 'sector' | 'similar' | 'recurring' | 'ai' | 'refund_purchases' | 'salary';
  categoryId: string;
  score: number;
  detail: string;
  data?: Record<string, unknown>;
}

export interface Rejected {
  categoryId: string;
  source: string;
  reason: string;
}

export interface ClassifyResult {
  categoryId: string;
  source: CategorySource;
  confidence: number;
  stage: 'manual' | 'link' | 'structural' | 'rule' | 'evidence' | 'ai' | 'default';
  needsReview: boolean;
  needsAi: boolean;
  trace: {
    engine: string;
    normalized: Pick<Normalized, 'source' | 'clean' | 'signature' | 'brand' | 'intermediary' | 'isGeneric' | 'removed'>;
    kind: TxKind;
    stage: string;
    decidedBy: string;
    evidence: Evidence[];
    combined: { categoryId: string; score: number }[];
    runnerUp: { categoryId: string; score: number; whyLost: string } | null;
    rejected: Rejected[];
    /** Points (of 100) that no source gave to any category. */
    undecided?: number;
    /** The bar the points had to pass, as it was when decided (points of 100). */
    thresholds?: { auto: number; suggest: number; margin: number };
    rule?: { id: string; name?: string | null; tier: string };
    salary?: SalaryCheck;
    notes: string[];
  };
}

export interface SalaryCheck {
  isSalary: boolean;
  reason: string;
  months: number;
  hasWord: boolean;
}

const DAY = 86400000;

function ageDays(date: string, today: string): number {
  return Math.max(0, (Date.parse(today) - Date.parse(date)) / DAY);
}

function sourceWeight(h: HistoryItem): number {
  if (h.source === 'manual') return 1.0;
  if (h.reviewed) return 0.8;
  if (h.source === 'legacy') return 0.15;
  return 0.3;
}

/** Category may be used for this direction/kind? Returns a rejection reason or null. */
export function behaviorGuard(cat: CategoryInfo | undefined, amount: number, kind: TxKind, accountKind: string): string | null {
  if (!cat) return 'קטגוריה לא קיימת';
  if (cat.archived) return 'קטגוריה בארכיון';
  if (cat.behavior === 'exclude') return null;
  const credit = amount > 0;
  if (cat.behavior === 'income' && !credit) return 'קטגוריית הכנסה על חיוב';
  if (cat.behavior === 'income' && (accountKind === 'credit_card' || accountKind === 'prepaid')) return 'זיכוי בכרטיס הוא החזר על קנייה – מקטין את ההוצאה, לא נספר כהכנסה';
  if (cat.behavior === 'expense' && credit) {
    // A credit may reduce an expense only if it is a refund (card credit / refund words).
    if (kind === 'refund') return null;
    if (accountKind === 'checking') return 'קטגוריית הוצאה על זיכוי בעו"ש שאינו החזר';
  }
  return null;
}

export function salaryCheck(input: ClassifyInput, ctx: ClassifyContext, salaryWords: string[]): SalaryCheck {
  const hasWord = salaryWords.some((w) => containsPhrase(input.norm.fullText, w));
  if (input.amount <= 0) return { isSalary: false, reason: 'לא זיכוי', months: 0, hasWord };
  const sig = input.norm.signature;
  const months = new Set<string>();
  for (const h of (sig && ctx.history.get(sig)) || []) {
    if (h.amount >= ctx.settings.salaryMinAmount * 100) months.add(h.date.slice(0, 7));
  }
  if (input.amount >= ctx.settings.salaryMinAmount * 100) months.add(input.txnDate.slice(0, 7));
  if (hasWord) return { isSalary: true, reason: 'מילה מפורשת (משכורת/שכר)', months: months.size, hasWord };
  if (months.size >= ctx.settings.salaryMinMonths) {
    return { isSalary: true, reason: `זיכוי חוזר מאותו משלם ב-${months.size} חודשים מעל ₪${ctx.settings.salaryMinAmount}`, months: months.size, hasWord };
  }
  return { isSalary: false, reason: `נמצא רק ב-${months.size} חודשים (נדרש ${ctx.settings.salaryMinMonths})`, months: months.size, hasWord };
}

function ruleMatches(r: Rule, input: ClassifyInput): boolean {
  const c = r.conditions;
  const sig = input.norm.text;
  if (c.signature) {
    const v = cmpForm(c.signature.value);
    if (c.signature.op === 'exact' && sig !== v && input.norm.signature !== v) return false;
    if (c.signature.op === 'contains' && !containsPhrase(sig, v)) return false;
    if (c.signature.op === 'regex') {
      try {
        if (!new RegExp(c.signature.value, 'iu').test(sig)) return false;
      } catch {
        return false;
      }
    }
  }
  if (c.direction === 'debit' && input.amount >= 0) return false;
  if (c.direction === 'credit' && input.amount <= 0) return false;
  if (c.accountIds?.length && !c.accountIds.includes(input.accountId)) return false;
  const abs = Math.abs(input.amount);
  if (c.amountMin !== undefined && abs < c.amountMin) return false;
  if (c.amountMax !== undefined && abs > c.amountMax) return false;
  if (c.memoContains && !containsPhrase(input.norm.memoText, c.memoContains) && !containsPhrase(input.norm.fullText, c.memoContains)) return false;
  const day = Number(input.txnDate.slice(8, 10));
  if (c.dayFrom !== undefined && day < c.dayFrom) return false;
  if (c.dayTo !== undefined && day > c.dayTo) return false;
  if (c.kinds?.length && !c.kinds.includes(input.kind)) return false;
  return true;
}

function ruleTier(r: Rule): [number, number] {
  const op = r.conditions.signature?.op;
  const tier = op === 'exact' ? 3 : op === 'contains' ? 2 : op === 'regex' ? 1 : 0;
  return [tier, r.conditions.signature?.value.length ?? 0];
}

function directoryMatches(e: DirectoryEntry, text: string): boolean {
  const p = cmpForm(e.pattern);
  switch (e.matchType) {
    case 'exact': return text === p;
    case 'prefix': return text.startsWith(p);
    case 'regex':
      try {
        return new RegExp(e.pattern, 'iu').test(text);
      } catch {
        return false;
      }
    default: return containsPhrase(text, p);
  }
}

function name(ctx: ClassifyContext, id: string | null | undefined): string {
  return (id && ctx.categories.get(id)?.name) || '?';
}

/** One voice in the score: how many points it may hand out and how it splits them. */
interface Voter {
  source: Evidence['source'];
  weight: number;
  opinions: { categoryId: string; p: number; detail: string; data?: Record<string, unknown> }[];
}

const isConfirmed = (h: HistoryItem) => !!h.categoryId && (h.source === 'manual' || h.reviewed);

/**
 * Your history of one business. ONLY classifications you made or approved count: counting automatic ones made
 * the engine confirm itself (one wrong guess from the card sector repeated 18 times looked like certainty).
 */
function historyVoter(items: HistoryItem[], input: ClassifyInput, ctx: ClassifyContext, source: 'history' | 'similar'): Voter | null {
  const mine = items.filter((h) => isConfirmed(h) && Math.sign(h.amount) === Math.sign(input.amount));
  if (!mine.length) return null;
  const halfLife = ctx.settings.historyHalfLifeDays;
  const votes = new Map<string, { w: number; n: number }>();
  let total = 0;
  for (const h of mine) {
    const w = sourceWeight(h) * Math.pow(0.5, ageDays(h.date, ctx.today) / halfLife);
    total += w;
    const v = votes.get(h.categoryId!) ?? { w: 0, n: 0 };
    v.w += w;
    v.n++;
    votes.set(h.categoryId!, v);
  }
  if (total <= 0) return null;
  const weight = WEIGHTS.history[Math.min(mine.length, 3) - 1]! * (source === 'similar' ? WEIGHTS.similarFactor : 1);
  return {
    source, weight,
    opinions: [...votes].map(([categoryId, v]) => ({
      categoryId, p: v.w / total,
      detail: `${v.n} מתוך ${mine.length} תנועות ${source === 'similar' ? 'של עסק דומה ' : ''}שסיווגת/אישרת הן "${name(ctx, categoryId)}"`,
      data: { samples: v.n, confirmed: mine.length },
    })),
  };
}

/** A refund belongs where the purchase was counted. */
function purchasesVoter(items: HistoryItem[], ctx: ClassifyContext): Voter | null {
  const defaults = new Set([ctx.bySystemKey.get('uncategorized'), ctx.bySystemKey.get('income_unclassified')]);
  const usable = items.filter((h) => h.amount < 0 && h.categoryId && !defaults.has(h.categoryId));
  if (!usable.length) return null;
  // Your confirmations decide alone when they exist; otherwise the automatic classifications of the purchases.
  const confirmed = usable.filter(isConfirmed);
  const pool = confirmed.length ? confirmed : usable;
  const counts = new Map<string, number>();
  for (const h of pool) counts.set(h.categoryId!, (counts.get(h.categoryId!) ?? 0) + 1);
  return {
    source: 'refund_purchases', weight: confirmed.length ? WEIGHTS.purchasesConfirmed : WEIGHTS.purchasesAuto,
    opinions: [...counts].map(([categoryId, n]) => ({
      categoryId, p: n / pool.length,
      detail: `${n} מתוך ${pool.length} קניות באותו עסק ${confirmed.length ? '(שאישרת)' : '(סווגו אוטומטית)'} הן "${name(ctx, categoryId)}"`,
    })),
  };
}

/** Ambiguous merchants (e.g. a pharmacy chain that also sells cosmetics) split by amount band. */
function amountBandEvidence(items: HistoryItem[], input: ClassifyInput, ctx: ClassifyContext): Evidence[] {
  const confirmed = items.filter((h) => h.categoryId && (h.source === 'manual' || h.reviewed) && Math.sign(h.amount) === Math.sign(input.amount));
  const byCat = new Map<string, number[]>();
  for (const h of confirmed) (byCat.get(h.categoryId!) ?? byCat.set(h.categoryId!, []).get(h.categoryId!)!).push(Math.abs(h.amount));
  if (byCat.size < 2) return [];
  const ranges = [...byCat.entries()].filter(([, a]) => a.length >= 2).map(([cat, a]) => ({ cat, min: Math.min(...a), max: Math.max(...a) }));
  if (ranges.length < 2) return [];
  const abs = Math.abs(input.amount);
  const inside = ranges.filter((r) => abs >= r.min && abs <= r.max);
  if (inside.length !== 1) return [];
  const overlap = ranges.some((r) => r !== inside[0] && r.max >= inside[0]!.min && r.min <= inside[0]!.max);
  if (overlap) return [];
  const r = inside[0]!;
  return [{
    source: 'history_amount', categoryId: r.cat, score: 0.6,
    detail: `בעסק הזה סכומים בין ₪${r.min / 100}–₪${r.max / 100} סווגו ל"${name(ctx, r.cat)}"`,
  }];
}

export function classify(input: ClassifyInput, ctx: ClassifyContext, salaryWords: string[] = []): ClassifyResult {
  const notes: string[] = [];
  const rejected: Rejected[] = [];
  const evidence: Evidence[] = [];
  const sys = (k: string) => ctx.bySystemKey.get(k);
  const n = input.norm;
  const baseTrace = {
    engine: ENGINE_VERSION,
    normalized: { source: n.source, clean: n.clean, signature: n.signature, brand: n.brand, intermediary: n.intermediary, isGeneric: n.isGeneric, removed: n.removed },
    kind: input.kind,
  };
  const done = (
    categoryId: string, source: CategorySource, confidence: number, stage: ClassifyResult['stage'], decidedBy: string,
    extra: Partial<ClassifyResult['trace']> = {}, flags: { review?: boolean; ai?: boolean } = {},
  ): ClassifyResult => ({
    categoryId, source, confidence, stage,
    needsReview: flags.review ?? false,
    needsAi: flags.ai ?? false,
    trace: { ...baseTrace, stage, decidedBy, evidence, combined: [], runnerUp: null, rejected, notes, ...extra },
  });

  // 1 – manual is final.
  if (input.current?.source === 'manual' && input.current.categoryId) {
    return done(input.current.categoryId, 'manual', 1, 'manual', 'סווג ידנית – המנוע לעולם לא דורס סיווג ידני');
  }

  // 2 – inherited through a link.
  if (input.inherited) {
    const cat = ctx.categories.get(input.inherited.categoryId);
    const guard = cat && cat.behavior === 'income' && input.amount < 0 ? 'הכנסה על חיוב' : cat?.archived ? 'בארכיון' : null;
    if (cat && !guard) {
      const via = { refund_of: 'זיכוי מקבל את קטגוריית הקנייה המקורית', installment_of: 'תשלום מקבל את קטגוריית עסקת התשלומים', fee_of: 'עמלה מקושרת נכנסת לקטגוריית הקנייה (לפי ההגדרה)' }[input.inherited.via];
      return done(cat.id, 'link', 0.95, 'link', via, {}, {});
    }
    rejected.push({ categoryId: input.inherited.categoryId, source: 'link', reason: guard ?? 'לא קיימת' });
  }

  // 3 – structural kinds.
  const sKey = structuralCategoryKey(input.kind, input.amount);
  if (sKey && sys(sKey)) {
    return done(sys(sKey)!, 'structural', 1, 'structural', `סוג תנועה "${input.kind}" → קטגוריה מערכתית`);
  }

  const salary = salaryCheck(input, ctx, salaryWords);

  // 4 – user rules.
  const matching = ctx.rules.filter((r) => r.isActive && r.categoryId && ruleMatches(r, input));
  if (matching.length) {
    const ranked = matching
      .map((r) => ({ r, t: ruleTier(r) }))
      .sort((a, b) => b.t[0] - a.t[0] || b.t[1] - a.t[1] || b.r.priority - a.r.priority || b.r.updatedAt.localeCompare(a.r.updatedAt));
    const usable = ranked.filter(({ r }) => {
      const g = behaviorGuard(ctx.categories.get(r.categoryId!), input.amount, input.kind, input.accountKind);
      if (g && !(r.conditions.direction)) {
        rejected.push({ categoryId: r.categoryId!, source: `rule:${r.id}`, reason: g });
        return false;
      }
      return true;
    });
    const top = usable[0];
    if (top) {
      const second = usable[1];
      const conflict = second && second.t[0] === top.t[0] && second.t[1] === top.t[1] && second.r.priority === top.r.priority && second.r.categoryId !== top.r.categoryId;
      if (conflict) {
        notes.push(`כללים מתנגשים: #${top.r.id} ("${name(ctx, top.r.categoryId)}") מול #${second.r.id} ("${name(ctx, second.r.categoryId)}") – לא הוחלט לפי כלל`);
      } else {
        const tierName = ['כללי', 'regex', 'מכיל', 'מדויק'][top.t[0]]!;
        return done(top.r.categoryId!, 'rule', 1, 'rule', `כלל משתמש${top.r.name ? ` "${top.r.name}"` : ''} (${tierName})`, {
          rule: { id: top.r.id, name: top.r.name, tier: tierName },
          salary,
        });
      }
    }
  }

  // The bank's own wording for buying securities is a fact, not an opinion. Your rules, and what you confirmed for this name, come first.
  if (input.securities?.length && sys('savings') && !(n.signature && (ctx.history.get(n.signature) ?? []).some(isConfirmed))) {
    return done(sys('savings')!, 'structural', 1, 'structural', `קניית ניירות ערך (לפי "${input.securities[0]}") → "${name(ctx, sys('savings')!)}"`, { salary });
  }

  // 5 – evidence: every source is a voter; see WEIGHTS.
  const voters: Voter[] = [];
  const notMine = n.signature ? (ctx.history.get(n.signature) ?? []).filter((h) => h.categoryId && !isConfirmed(h)).length : 0;
  if (n.signature) {
    const hist = ctx.history.get(n.signature) ?? [];
    const own = historyVoter(hist, input, ctx, 'history');
    if (own) voters.push(own);
    for (const e of amountBandEvidence(hist, input, ctx)) voters.push({ source: 'history_amount', weight: WEIGHTS.amountBand, opinions: [{ categoryId: e.categoryId, p: 1, detail: e.detail }] });
    if (!hist.some(isConfirmed)) {
      let best: { sig: string; sim: number } | null = null;
      for (const sig of ctx.history.keys()) {
        if (sig === n.signature || !ctx.history.get(sig)!.some(isConfirmed)) continue;
        const sim = trigramSimilarity(sig, n.signature);
        if (sim >= 0.8 && (!best || sim > best.sim)) best = { sig, sim };
      }
      const sv = best ? historyVoter(ctx.history.get(best.sig)!, input, ctx, 'similar') : null;
      if (sv && best) {
        for (const o of sv.opinions) o.data = { ...o.data, similarTo: best.sig, similarity: Number(best.sim.toFixed(2)) };
        voters.push(sv);
      }
    }
  }
  if (notMine) notes.push(`${notMine} תנועות קודמות של העסק סווגו אוטומטית – הן לא ראיה (אחרת המנוע מחזק את הניחוש של עצמו). רק סיווג או אישור שלך נחשבים היסטוריה.`);
  if (input.kind === 'refund' && input.amount > 0 && input.purchases?.length) {
    const pv = purchasesVoter(input.purchases, ctx);
    if (pv) voters.push(pv);
  }
  // The user's own confirmed history outweighs generic knowledge (directory / card sector).
  const confirmedOwn = n.signature ? (ctx.history.get(n.signature) ?? []).filter((h) => isConfirmed(h) && Math.sign(h.amount) === Math.sign(input.amount)).length : 0;
  const genericFactor = confirmedOwn >= 2 ? 0.3 : 1;
  if (genericFactor < 1) notes.push(`יש ${confirmedOwn} סיווגים שלך לעסק הזה – משקל המאגר, קטגוריית הכרטיס ו-AI הופחת`);
  if (ctx.settings.useMerchantDirectory) {
    const hits = ctx.directory.filter((e) => directoryMatches(e, n.text));
    const longest = Math.max(0, ...hits.map((h) => h.pattern.length));
    const best = hits.filter((h) => h.pattern.length >= longest); // longest (most specific) wins: פזגז over פז
    if (best.length) {
      const ambiguous = best.every((h) => h.ambiguous) || new Set(best.map((h) => h.categoryId)).size > 1;
      voters.push({
        source: 'directory', weight: (ambiguous ? WEIGHTS.directoryAmbiguous : WEIGHTS.directory) * genericFactor,
        opinions: [...new Map(best.map((h) => [h.categoryId, h])).values()].map((h, _i, all) => ({
          categoryId: h.categoryId, p: 1 / all.length,
          detail: `מאגר עסקים: "${h.pattern}" → "${name(ctx, h.categoryId)}"${h.ambiguous ? ' (עסק רב-תחומי – משקל נמוך)' : ''}`, data: { entryId: h.id },
        })),
      });
    }
  }
  // A broad sector is weighed last: it needs to know what the more precise sources said.
  let broadSector: { cats: string[]; family: Set<string> } | null = null;
  if (ctx.settings.useCardSector && input.sectorText) {
    const dir = input.amount < 0 ? 'debit' : 'credit';
    const hits = ctx.sectors.filter((x) => (x.direction === 'any' || x.direction === dir) && containsPhrase(input.sectorText!, x.sector));
    // A hit inside a longer hit is the same words ("שכר" inside "שכר דירה"); separate hits are separate topics
    // ("רפואה ובתי מרקחת"), and then the card company has not said which one – the weight is split.
    const specific = hits.filter((h) => !hits.some((o) => o.sector !== h.sector && o.sector.length > h.sector.length && containsPhrase(o.sector, h.sector)));
    const cats = [...new Set(specific.map((h) => h.categoryId))];
    if (cats.length && specific.some((h) => h.also?.length)) {
      broadSector = { cats, family: new Set(specific.flatMap((h) => [h.categoryId, ...(h.also ?? [])])) };
    } else if (cats.length) {
      voters.push({
        source: 'sector', weight: WEIGHTS.sector * genericFactor,
        opinions: cats.map((categoryId) => ({ categoryId, p: 1 / cats.length, detail: `קטגוריית חברת האשראי "${input.sectorText}" → "${name(ctx, categoryId)}"${cats.length > 1 ? ` (כוללת ${cats.length} תחומים – מתחלק ביניהם)` : ''}` })),
      });
    }
  }
  if (input.recurringCategoryId) {
    voters.push({ source: 'recurring', weight: WEIGHTS.recurring, opinions: [{ categoryId: input.recurringCategoryId, p: 1, detail: `שייך לחיוב קבוע שמסווג "${name(ctx, input.recurringCategoryId)}"` }] });
  }
  // Gemini's distribution: one more voice, never decisive on its own.
  if (input.aiOpinion) {
    const ops = input.aiOpinion.candidates.slice(0, 4).filter((c) => c.p >= 0.05 && ctx.categories.get(c.categoryId));
    if (ops.length) {
      voters.push({
        source: 'ai', weight: WEIGHTS.ai * genericFactor,
        opinions: ops.map((c, i) => ({ categoryId: c.categoryId, p: c.p, detail: `Gemini נותן ${Math.round(c.p * 100)}% ל"${name(ctx, c.categoryId)}"${i === 0 && input.aiOpinion!.reason ? ` – ${input.aiOpinion!.reason}` : ''}`, data: { p: c.p } })),
      });
    }
  }

  if (broadSector) {
    const { cats, family } = broadSector;
    // What the more precise sources say about the categories this sector covers.
    const guide = new Map<string, number>();
    for (const v of voters) {
      for (const o of v.opinions) {
        if (family.has(o.categoryId) && !behaviorGuard(ctx.categories.get(o.categoryId), input.amount, input.kind, input.accountKind)) {
          guide.set(o.categoryId, (guide.get(o.categoryId) ?? 0) + v.weight * o.p);
        }
      }
    }
    const guided = [...guide.values()].reduce((a, b) => a + b, 0);
    const label = `קטגוריית חברת האשראי "${input.sectorText}" רחבה`;
    voters.push({
      source: 'sector', weight: (voters.length ? WEIGHTS.sectorBroad : WEIGHTS.sector) * genericFactor,
      opinions: guided > 0
        ? [...guide].map(([categoryId, g]) => ({ categoryId, p: g / guided, detail: `${label} וכוללת גם את "${name(ctx, categoryId)}" – מתחלקת לפי מה שהמקורות המדויקים יותר אומרים` }))
        : cats.map((categoryId) => ({ categoryId, p: 1 / cats.length, detail: `${label} → ברירת המחדל שלה "${name(ctx, categoryId)}"` })),
    });
  }
  // Purchases that were classified automatically got there partly BECAUSE of the card sector: the two are one
  // piece of information, not two that confirm each other. So the sector does not vote a second time.
  if (voters.some((v) => v.source === 'refund_purchases' && v.weight === WEIGHTS.purchasesAuto)) {
    const i = voters.findIndex((v) => v.source === 'sector');
    if (i >= 0) {
      voters.splice(i, 1);
      notes.push('קטגוריית הכרטיס לא נספרה בנפרד: היא כבר השפיעה על סיווג הקניות באותו עסק (אחרת אותו מידע נספר פעמיים)');
    }
  }

  // Guards: an opinion that is not allowed here is dropped (its points stay undecided); a voter left with
  // nothing is removed altogether so it does not dilute the others.
  const salaryId = sys('salary');
  for (const v of voters) {
    v.opinions = v.opinions.filter((o) => {
      const g = behaviorGuard(ctx.categories.get(o.categoryId), input.amount, input.kind, input.accountKind)
        ?? (o.categoryId === salaryId && !salary.isSalary ? `"משכורת" נדחה: ${salary.reason}` : null);
      if (g) rejected.push({ categoryId: o.categoryId, source: v.source, reason: `${g}${v.source === 'ai' ? ` (Gemini נתן ${Math.round(o.p * 100)}%)` : ''}` });
      return !g;
    });
  }
  let live = voters.filter((v) => v.opinions.length && v.weight > 0);
  // Salary detector can decide on its own when nothing else did.
  if (!live.length && salary.isSalary && salaryId && input.amount > 0 && input.accountKind === 'checking') {
    live = [{ source: 'salary', weight: salary.hasWord ? 90 : 80, opinions: [{ categoryId: salaryId, p: 1, detail: `זוהה כמשכורת: ${salary.reason}` }] }];
    notes.push(`זוהה כמשכורת: ${salary.reason}`);
  }

  const totalWeight = live.reduce((a, v) => a + v.weight, 0);
  const scale = totalWeight > 100 ? 100 / totalWeight : 1;
  const comb = new Map<string, number>();
  for (const v of live) {
    for (const o of v.opinions) {
      const score = (v.weight * scale * o.p) / 100;
      comb.set(o.categoryId, (comb.get(o.categoryId) ?? 0) + score);
      evidence.push({ source: v.source, categoryId: o.categoryId, score: Number(score.toFixed(4)), detail: o.detail, data: { ...o.data, weight: Number((v.weight * scale).toFixed(1)), p: Number(o.p.toFixed(3)) } });
    }
  }
  const combined = [...comb.entries()].map(([categoryId, score]) => ({ categoryId, score: Number(score.toFixed(4)) })).sort((a, b) => b.score - a.score);
  const undecided = Number(Math.max(0, 1 - combined.reduce((a, c) => a + c.score, 0)).toFixed(4));

  const top = combined[0];
  const second = combined[1];
  const s = ctx.settings;
  const pts = (x: number) => Math.round(x * 100);
  const thresholds = { auto: pts(s.tauAuto), suggest: pts(s.tauSuggest), margin: pts(s.minMargin) };
  const extra = { combined, undecided, thresholds, runnerUp: second ? { ...second, whyLost: top ? `${pts(second.score)} נקודות מול ${pts(top.score)}` : '' } : null, salary };
  if (top) {
    const margin = top.score - (second?.score ?? 0);
    const fromAi = evidence.filter((e) => e.categoryId === top.categoryId && e.source === 'ai').reduce((a, e) => a + e.score, 0);
    const mostlyAi = fromAi >= top.score * 0.5;
    // A hair under the threshold because of rounding still passes (75.0 is 75).
    if (top.score >= s.tauAuto - 1e-6 && margin >= s.minMargin - 1e-6) {
      return done(top.categoryId, 'evidence', top.score, 'evidence', `שקלול ראיות: "${name(ctx, top.categoryId)}" – ${pts(top.score)} מתוך 100 נקודות`, extra);
    }
    if (top.score >= s.tauSuggest - 1e-6) {
      // The text shows the gap between the two rounded numbers on screen; the decision above uses the exact ones.
      notes.push(margin < s.minMargin ? `פער של ${pts(top.score) - pts(second?.score ?? 0)} נקודות בלבד מהמקום השני – נדרשת בדיקה` : `${pts(top.score)} נקודות, פחות מ-${thresholds.auto} הנדרשות לאוטומטי – נדרשת בדיקה`);
      if (mostlyAi) return done(top.categoryId, 'ai', top.score, 'ai', `בעיקר לפי Gemini: "${name(ctx, top.categoryId)}" – ${pts(top.score)} מתוך 100 נקודות, ${pts(fromAi)} מהן מ-AI`, extra, { review: true });
      return done(top.categoryId, 'evidence', top.score, 'evidence', `הצעה לבדיקה: "${name(ctx, top.categoryId)}" – ${pts(top.score)} מתוך 100 נקודות`, extra, { review: true, ai: s.aiForLeftovers && !input.aiOpinion });
    }
  }

  // 7 – default (the caller may first try AI because needsAi = true).
  const defKey = input.amount > 0 && input.accountKind === 'checking' && input.kind !== 'refund' ? 'income_unclassified' : 'uncategorized';
  const defId = sys(defKey);
  if (!defId) throw new Error(`system category "${defKey}" missing`);
  notes.push(top ? `המועמדת המובילה קיבלה ${pts(top.score)} נקודות – פחות מ-${thresholds.suggest} הנדרשות להצעה` : 'אין ראיות');
  return done(defId, 'default', 0, 'default', defKey === 'income_unclassified' ? 'ברירת מחדל: הכנסה לא מסווגת (לעולם לא "משכורת")' : 'ברירת מחדל: ללא סיווג', extra, { review: true, ai: s.aiForLeftovers && !input.aiOpinion });
}

/** Learning: propose a rule after N consistent manual classifications of one signature. */
export function proposeRule(history: HistoryItem[], n: number): { categoryId: string; count: number } | null {
  const manual = history.filter((h) => h.source === 'manual' && h.categoryId).sort((a, b) => b.date.localeCompare(a.date));
  if (manual.length < n) return null;
  const lastN = manual.slice(0, n);
  const cat = lastN[0]!.categoryId!;
  return lastN.every((h) => h.categoryId === cat) ? { categoryId: cat, count: manual.filter((h) => h.categoryId === cat).length } : null;
}
