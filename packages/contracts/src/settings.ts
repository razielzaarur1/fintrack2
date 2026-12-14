/**
 * The settings catalog (plan §18). One Zod schema = validation + defaults + typing.
 * Stored as key/value rows (one row per top-level group) and edited with PATCH-merge.
 * Secrets (bot token, Gemini key) are NOT here – they live in the encrypted `secrets` table.
 */
import { z } from 'zod';
import { NOTIFICATION_TYPES, NOTIFY_CHANNELS } from './enums.ts';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const GeneralSettings = z.object({
  timezone: z.string().default('Asia/Jerusalem'),
  monthStartDay: z.number().int().min(1).max(31).default(1),
  monthStartMode: z.enum(['fixed_day', 'salary_arrival']).default('fixed_day'),
  baseCurrency: z.string().length(3).default('ILS'),
  theme: z.enum(['system', 'light', 'dark']).default('system'),
  lockAfterMinutes: z.number().int().min(1).max(1440).default(30),
  /** Public HTTPS base of the Telegram Mini App (external port), e.g. https://host:8443 */
  tmaBaseUrl: z.string().default(''),
});

const window = (from: string, to: string) => z.object({ from: hhmm.default(from), to: hhmm.default(to) }).prefault({});

export const ScrapeSettings = z.object({
  enabled: z.boolean().default(true),
  /** twice_daily: one scan in the morning and one in the evening, each at a random time inside its window. */
  schedule: z.enum(['twice_daily', 'interval']).default('twice_daily'),
  morning: window('08:00', '10:30'),
  evening: window('19:00', '22:30'),
  intervalHours: z.object({
    bank: z.number().min(1).max(168).default(6),
    credit_card: z.number().min(1).max(168).default(4),
    prepaid: z.number().min(1).max(168).default(24),
  }).prefault({}),
  allowedHours: z.object({ from: hhmm.default('08:00'), to: hhmm.default('00:00') }).prefault({}),
  jitterMinutes: z.number().int().min(0).max(120).default(15),
  firstScrapeMonthsBack: z.number().int().min(1).max(120).default(12),
  overlapDays: z.number().int().min(0).max(60).default(7),
  timeoutMinutes: z.number().int().min(2).max(60).default(10),
  concurrency: z.number().int().min(1).max(4).default(1),
  failuresBeforeStop: z.number().int().min(1).max(10).default(2),
  otpBehavior: z.enum(['skip_and_retry', 'notify_once']).default('notify_once'),
  maxOtpRetries: z.number().int().min(0).max(20).default(3),
});

export const IngestSettings = z.object({
  pendingMatchDays: z.number().int().min(0).max(30).default(5),
  pendingMatchAmountPct: z.number().min(0).max(50).default(5),
  pendingMaybeCancelledDays: z.number().int().min(1).max(120).default(14),
  pendingFindingDays: z.number().int().min(1).max(365).default(30),
  pendingAutoVoidDays: z.number().int().min(0).max(365).default(60),
  updateChangedAmounts: z.boolean().default(true),
  memoAmountParsing: z.boolean().default(false),
});

export const StatsSettings = z.object({
  installmentMode: z.enum(['by_charge', 'by_deal']).default('by_charge'),
  includePending: z.boolean().default(true),
  includeClosedAccounts: z.boolean().default(true),
  cashWithdrawal: z.enum(['expense', 'transfer_to_wallet']).default('expense'),
  refundMonth: z.enum(['refund_month', 'purchase_month']).default('refund_month'),
  separateFeesTo: z.enum(['purchase_category', 'fees_category']).default('purchase_category'),
  averageMonths: z.number().int().min(1).max(36).default(6),
  averageIncludeCurrent: z.boolean().default(false),
  averageType: z.enum(['mean', 'median']).default('median'),
  excludeOutliers: z.boolean().default(false),
  employerBenefit: z.enum(['income', 'ignore']).default('ignore'),
});

export const ClassifySettings = z.object({
  tauAuto: z.number().min(0).max(1).default(0.75),
  tauSuggest: z.number().min(0).max(1).default(0.35),
  minMargin: z.number().min(0).max(1).default(0.2),
  historyHalfLifeDays: z.number().int().min(7).max(3650).default(180),
  learningMode: z.enum(['off', 'after_n', 'immediate']).default('after_n'),
  learningN: z.number().int().min(1).max(10).default(2),
  useMerchantDirectory: z.boolean().default(true),
  useCardSector: z.boolean().default(true),
  aiForLeftovers: z.boolean().default(true),
  aiMinConfidence: z.number().min(0).max(1).default(0.8),
  salaryMinAmount: z.number().min(0).default(3000),
  salaryMinMonths: z.number().int().min(1).max(12).default(2),
  refundLookbackDays: z.number().int().min(1).max(730).default(120),
});

export const LinkSettings = z.object({
  auto: z.object({
    settles_statement: z.enum(['auto', 'suggest', 'off']).default('auto'),
    transfer_pair: z.enum(['auto', 'suggest', 'off']).default('suggest'),
    prepaid_load_pair: z.enum(['auto', 'suggest', 'off']).default('suggest'),
    refund_of: z.enum(['auto', 'suggest', 'off']).default('suggest'),
    installment_of: z.enum(['auto', 'suggest', 'off']).default('auto'),
    fee_of: z.enum(['auto', 'suggest', 'off']).default('suggest'),
  }).prefault({}),
  minScore: z.number().min(0).max(1).default(0.8),
  minRunnerUpGap: z.number().min(0).max(1).default(0.15),
  settlementBusinessDays: z.number().int().min(0).max(10).default(3),
  transferDays: z.number().int().min(0).max(10).default(2),
});

export const CheckSettings = z.object({
  fxSpreadPctWarn: z.number().min(0).max(50).default(4),
  duplicateWindowDays: z.number().int().min(0).max(7).default(0),
  disabled: z.array(z.string()).default([]),
});

export const AiAuditSettings = z.object({
  enabled: z.boolean().default(true),
  everyDays: z.number().int().min(1).max(90).default(7),
  monthsBack: z.number().int().min(1).max(6).default(3),
  webSearch: z.boolean().default(true),
});

export const RecurringSettings = z.object({
  minOccurrences: z.number().int().min(2).max(12).default(3),
  windowMonths: z.number().int().min(2).max(24).default(4),
  dayTolerance: z.number().int().min(0).max(10).default(3),
  amountTolerancePct: z.number().min(0).max(100).default(15),
  detectIncome: z.boolean().default(true),
  requireApproval: z.boolean().default(true),
  maybeEndedMonths: z.number().int().min(1).max(12).default(2),
});

export const ForecastSettings = z.object({
  horizonDays: z.number().int().min(7).max(90).default(30),
  includeExpectedIncome: z.boolean().default(true),
  estimateCardSpendUntilClose: z.boolean().default(true),
  alertDaysBeforeCharge: z.number().int().min(0).max(30).default(5),
});

export const BudgetSettings = z.object({
  autoSuggest: z.boolean().default(true),
  rollover: z.boolean().default(false),
  alertAtPct: z.array(z.number().min(1).max(500)).default([80, 100]),
  monthlyCoach: z.boolean().default(true),
  planChecker: z.boolean().default(true),
});

const NotifyRule = z.object({
  enabled: z.boolean().default(true),
  channel: z.enum(NOTIFY_CHANNELS).default('telegram'),
  daysBefore: z.number().int().min(0).max(30).optional(),
  minAmount: z.number().min(0).optional(),
});

export const NotificationSettings = z.object({
  rules: z.partialRecord(z.enum(NOTIFICATION_TYPES), NotifyRule).default({}),
  quietHours: z.object({ enabled: z.boolean().default(true), from: hhmm.default('21:00'), to: hhmm.default('08:00') }).prefault({}),
  dailyDigest: z.boolean().default(false),
  maxPerHour: z.number().int().min(1).max(100).default(10),
});

export const AiSettings = z.object({
  enabled: z.boolean().default(false),
  models: z.object({
    classify: z.string().default(''),
    audit: z.string().default(''),
    receipts: z.string().default(''),
    finql: z.string().default(''),
    coach: z.string().default(''),
  }).prefault({}),
  dailyCostCapUsd: z.number().min(0).default(1),
  monthlyCostCapUsd: z.number().min(0).default(10),
  send: z.object({
    rawData: z.boolean().default(true),
    classificationTrace: z.boolean().default(true),
    notes: z.boolean().default(true),
    balances: z.boolean().default(false),
  }).prefault({}),
});

export const McpSettings = z.object({
  enabled: z.boolean().default(false),
  readOnly: z.boolean().default(true),
  groups: z.object({
    readTransactions: z.boolean().default(true),
    editTransactions: z.boolean().default(false),
    bulkEdit: z.boolean().default(false),
    categoriesRules: z.boolean().default(false),
    settings: z.boolean().default(false),
    finql: z.boolean().default(true),
    recurring: z.boolean().default(false),
  }).prefault({}),
  maxBulkRecords: z.number().int().min(1).max(5000).default(200),
  showBalances: z.boolean().default(false),
  ratePerMinute: z.number().int().min(1).max(600).default(60),
  restrictToTailscaleLogins: z.array(z.string()).default([]),
  logRetentionDays: z.number().int().min(0).default(0),
});

export const SecuritySettings = z.object({
  telegramConfirmFor: z.array(z.enum(['hard_delete', 'danger_zone', 'full_export', 'bank_credentials', 'mcp_token', 'pair_device'])).default(
    ['hard_delete', 'danger_zone', 'full_export', 'bank_credentials', 'mcp_token', 'pair_device'],
  ),
  watchdogAlerts: z.boolean().default(true),
});

export const BackupSettings = z.object({
  everyHours: z.number().int().min(1).max(168).default(24),
  keepDays: z.number().int().min(1).max(3650).default(30),
  restoreTestEveryDays: z.number().int().min(0).max(90).default(30),
});

export const Settings = z.object({
  general: GeneralSettings.prefault({}),
  scrape: ScrapeSettings.prefault({}),
  ingest: IngestSettings.prefault({}),
  stats: StatsSettings.prefault({}),
  classify: ClassifySettings.prefault({}),
  links: LinkSettings.prefault({}),
  checks: CheckSettings.prefault({}),
  aiAudit: AiAuditSettings.prefault({}),
  recurring: RecurringSettings.prefault({}),
  forecast: ForecastSettings.prefault({}),
  budgets: BudgetSettings.prefault({}),
  notifications: NotificationSettings.prefault({}),
  ai: AiSettings.prefault({}),
  mcp: McpSettings.prefault({}),
  security: SecuritySettings.prefault({}),
  backup: BackupSettings.prefault({}),
});
export type Settings = z.infer<typeof Settings>;
export type SettingsGroup = keyof Settings;
export const SETTINGS_GROUPS = Object.keys(Settings.shape) as SettingsGroup[];

export function defaultSettings(): Settings {
  return Settings.parse({});
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };
export type SettingsPatch = DeepPartial<Settings>;

/** Deep merge for PATCH: objects merge, arrays/scalars replace, `null` resets to the default. */
export function mergeSettings(current: Settings, patch: SettingsPatch): Settings {
  const defaults = defaultSettings() as Record<string, unknown>;
  const merge = (cur: unknown, p: unknown, def: unknown): unknown => {
    if (p === null) return def;
    if (p === undefined) return cur;
    if (typeof p === 'object' && !Array.isArray(p) && cur && typeof cur === 'object' && !Array.isArray(cur)) {
      const out: Record<string, unknown> = { ...(cur as Record<string, unknown>) };
      for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
        out[k] = merge((cur as Record<string, unknown>)[k], v, (def as Record<string, unknown> | undefined)?.[k]);
      }
      return out;
    }
    return p;
  };
  return Settings.parse(merge(current, patch, defaults));
}
