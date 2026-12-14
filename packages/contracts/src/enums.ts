/** Shared domain vocabularies. Kept as string unions (no TS enums – erasable syntax only). */

export const ACCOUNT_KINDS = ['checking', 'credit_card', 'prepaid', 'wallet', 'savings', 'manual'] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export const TX_STATUS = ['pending', 'posted', 'voided'] as const;
export type TxStatus = (typeof TX_STATUS)[number];

export const TX_KINDS = [
  'purchase', 'refund', 'income', 'card_settlement', 'own_transfer', 'prepaid_load',
  'cash_withdrawal', 'fee', 'savings_deposit', 'loan', 'credit_line', 'adjustment',
] as const;
export type TxKind = (typeof TX_KINDS)[number];

/** Kinds that never count as economic activity (pure money movement between my own pockets). */
export const TECHNICAL_KINDS: readonly TxKind[] = ['card_settlement', 'own_transfer', 'prepaid_load', 'credit_line', 'adjustment'];

export const STATS_BEHAVIORS = ['expense', 'income', 'exclude'] as const;
export type StatsBehavior = (typeof STATS_BEHAVIORS)[number];

export const ESSENTIALITY = ['essential', 'important', 'flexible'] as const;
export type Essentiality = (typeof ESSENTIALITY)[number];

export const CATEGORY_SOURCES = ['manual', 'link', 'structural', 'rule', 'evidence', 'ai', 'default', 'legacy'] as const;
export type CategorySource = (typeof CATEGORY_SOURCES)[number];

export const LINK_TYPES = [
  'refund_of', 'statement_item', 'settles_statement', 'transfer_pair', 'prepaid_load_pair',
  'installment_of', 'fee_of', 'correction', 'related',
] as const;
export type LinkType = (typeof LINK_TYPES)[number];

export const LINK_STATUS = ['suggested', 'confirmed', 'rejected'] as const;
export type LinkStatus = (typeof LINK_STATUS)[number];

export const FINDING_SEVERITY = ['info', 'warning', 'critical'] as const;
export type FindingSeverity = (typeof FINDING_SEVERITY)[number];

export const NOTIFY_CHANNELS = ['webpush', 'telegram', 'email', 'none'] as const;
export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number];

export const NOTIFICATION_TYPES = [
  'new_transaction', 'anomaly', 'budget', 'recurring_due', 'recurring_price_up', 'recurring_missing',
  'recurring_amount_off', 'recurring_maybe_ended', 'recurring_new', 'card_over_balance', 'forecast_negative',
  'forecast_over_limit', 'salary_missing', 'salary_amount_off', 'low_balance', 'scrape_failed', 'scrape_handoff', 'otp_needed',
  'voucher_expiry', 'finding', 'ai_audit', 'coach', 'security',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
