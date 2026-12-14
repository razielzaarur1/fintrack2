-- FinTrack 2 – initial schema (plan §5).
-- Rules: text that identifies merchants/people/notes is stored encrypted by the app (*_enc columns).
-- Amounts, dates, ids and flags stay plaintext so SQL statistics work. Soft delete for transactions.

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ── Access ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE devices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz,
  revoked_at    timestamptz
);

CREATE TABLE pairing_codes (
  code_hash     text PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by    text NOT NULL,              -- 'setup' | 'telegram' | 'device' | 'cli'
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  attempts      int NOT NULL DEFAULT 0
);

CREATE TABLE confirm_codes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action        text NOT NULL,
  payload_hash  text NOT NULL,              -- binds the code to the exact request
  code_hash     text NOT NULL,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  attempts      int NOT NULL DEFAULT 0
);

CREATE TABLE telegram_identity (
  user_id           uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  telegram_user_id  text NOT NULL,
  chat_id           text NOT NULL,
  verified_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mcp_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz,
  revoked_at    timestamptz,
  last_used_at  timestamptz
);

-- Encrypted secrets (bot token, Gemini key). Never returned by any API.
CREATE TABLE secrets (
  name          text PRIMARY KEY,
  value_enc     text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ── Settings ────────────────────────────────────────────────────────────────────────────
CREATE TABLE settings (
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grp           text NOT NULL,
  value         jsonb NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, grp)
);

CREATE TABLE settings_history (
  id            bigserial PRIMARY KEY,
  user_id       uuid NOT NULL,
  grp           text NOT NULL,
  before        jsonb,
  after         jsonb NOT NULL,
  actor         text NOT NULL,
  changed_at    timestamptz NOT NULL DEFAULT now()
);

-- ── Editable business lists (nothing hard-coded, plan §23.3) ─────────────────────────────
CREATE TABLE term_lists (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  list          text NOT NULL,              -- generic_name | card_settlement | noise_token | intermediary | refund_word | salary_word | savings_word | transfer_word | cash_word | fee_word | loan_word | credit_line_word | city
  term          text NOT NULL,
  is_active     boolean NOT NULL DEFAULT true,
  source        text NOT NULL DEFAULT 'seed',
  UNIQUE (list, term)
);

-- ── Institutions, logins, accounts ──────────────────────────────────────────────────────
CREATE TABLE institutions (
  code          text PRIMARY KEY,           -- israeli-bank-scrapers companyId
  name_he       text NOT NULL,
  kind          text NOT NULL,              -- bank | credit_card | other
  login_fields  jsonb NOT NULL DEFAULT '[]',
  notes_he      text
);

CREATE TABLE account_logins (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  institution_code      text NOT NULL REFERENCES institutions(code),
  display_name          text NOT NULL,
  credentials_enc       text NOT NULL,      -- RSA envelope; only the worker can open it
  long_term_token_enc   text,
  browser_profile_ref   text,
  is_active             boolean NOT NULL DEFAULT true,
  interval_hours        numeric(6,2),       -- null = by kind from settings
  otp_status            text NOT NULL DEFAULT 'unknown',  -- unknown | never | sometimes | always
  otp_requests          int NOT NULL DEFAULT 0,
  otp_pending_since     timestamptz,
  consecutive_failures  int NOT NULL DEFAULT 0,
  stopped_reason        text,               -- circuit breaker
  last_attempt_at       timestamptz,
  last_success_at       timestamptz,
  last_error_class      text,
  next_run_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE accounts (
  id                              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login_id                        uuid REFERENCES account_logins(id) ON DELETE SET NULL,
  external_ref                    text,     -- account number / card last4 as reported by the scraper (blind index)
  kind                            text NOT NULL CHECK (kind IN ('checking','credit_card','prepaid','wallet','savings','manual')),
  institution_code                text REFERENCES institutions(code),
  display_name                    text NOT NULL,
  last4                           text,
  currency                        char(3) NOT NULL DEFAULT 'ILS',
  billing_day                     int CHECK (billing_day BETWEEN 1 AND 31),
  funding_account_id              uuid REFERENCES accounts(id) ON DELETE SET NULL,
  overdraft_limit                 numeric(14,2) NOT NULL DEFAULT 0,
  scraped_balance_includes_limit  boolean,  -- null = unknown (auto-detect proposes)
  low_balance_threshold           numeric(14,2),
  include_in_stats                boolean NOT NULL DEFAULT true,
  show_balance                    boolean NOT NULL DEFAULT true,
  is_active                       boolean NOT NULL DEFAULT true,
  closed_at                       date,
  opening_balance                 numeric(14,2) NOT NULL DEFAULT 0,
  opening_balance_date            date,
  prepaid_count_mode              text CHECK (prepaid_count_mode IN ('purchase','load')),
  prepaid_discount_pct            numeric(6,3) NOT NULL DEFAULT 0,
  prepaid_balance_source          text CHECK (prepaid_balance_source IN ('scraped','computed')),
  prepaid_load_rule               jsonb,    -- user-defined matcher for the funding charge
  created_at                      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (login_id, external_ref)
);

CREATE TABLE balances (
  id                bigserial PRIMARY KEY,
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  as_of             timestamptz NOT NULL,
  balance_raw       numeric(14,2) NOT NULL,
  balance_actual    numeric(14,2) NOT NULL, -- after removing the overdraft limit if the bank included it
  available_credit  numeric(14,2),
  source            text NOT NULL DEFAULT 'scrape'
);
CREATE INDEX balances_account_asof ON balances(account_id, as_of DESC);

-- ── Categories, directory, rules ────────────────────────────────────────────────────────
CREATE TABLE categories (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id       uuid REFERENCES categories(id) ON DELETE RESTRICT,
  name            text NOT NULL,
  name_en         text,
  system_key      text,                     -- stable handle for system categories
  stats_behavior  text NOT NULL DEFAULT 'expense' CHECK (stats_behavior IN ('expense','income','exclude')),
  essentiality    text NOT NULL DEFAULT 'flexible' CHECK (essentiality IN ('essential','important','flexible')),
  default_fixed   boolean NOT NULL DEFAULT false,
  is_savings      boolean NOT NULL DEFAULT false,
  color           text NOT NULL DEFAULT '#6366f1',
  icon            text NOT NULL DEFAULT 'tag',
  custom_svg      text,
  sort_order      int NOT NULL DEFAULT 0,
  archived_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (parent_id IS NULL OR parent_id <> id),
  UNIQUE (user_id, system_key)
);
CREATE UNIQUE INDEX categories_unique_name ON categories(user_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), name);

CREATE TABLE merchant_directory (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pattern       text NOT NULL,              -- normalized form
  match_type    text NOT NULL DEFAULT 'word' CHECK (match_type IN ('word','exact','prefix','regex')),
  category_id   uuid NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  ambiguous     boolean NOT NULL DEFAULT false,
  is_active     boolean NOT NULL DEFAULT true,
  source        text NOT NULL DEFAULT 'seed',
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pattern, match_type)
);

CREATE TABLE merchant_aliases (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alias         text NOT NULL UNIQUE,       -- normalized
  canonical     text NOT NULL,              -- normalized brand
  source        text NOT NULL DEFAULT 'seed'
);

CREATE TABLE card_sector_map (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sector        text NOT NULL,              -- normalized card-company category text
  direction     text NOT NULL DEFAULT 'any' CHECK (direction IN ('debit','credit','any')),
  category_id   uuid NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  is_active     boolean NOT NULL DEFAULT true,
  UNIQUE (sector, direction)
);

CREATE TABLE rules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text,
  conditions    jsonb NOT NULL,             -- typed in @fintrack/core RuleConditions
  category_id   uuid REFERENCES categories(id) ON DELETE CASCADE,
  tx_kind       text,                       -- optional kind override (e.g. mark as own_transfer)
  priority      int NOT NULL DEFAULT 0,
  is_active     boolean NOT NULL DEFAULT true,
  source        text NOT NULL DEFAULT 'manual',
  hits_count    int NOT NULL DEFAULT 0,
  last_hit_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ── Grouping entities ───────────────────────────────────────────────────────────────────
CREATE TABLE trips (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              text NOT NULL,
  destination       text,
  start_date        date NOT NULL,
  end_date          date NOT NULL,
  auto_tag_foreign  boolean NOT NULL DEFAULT true,
  CHECK (end_date >= start_date)
);

CREATE TABLE tags (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name      text NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE installment_plans (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  merchant_signature  text,
  deal_date           date NOT NULL,
  original_amount     numeric(14,2),
  currency            char(3) NOT NULL DEFAULT 'ILS',
  installments_total  int NOT NULL CHECK (installments_total > 1),
  installment_amount  numeric(14,2) NOT NULL,
  category_id         uuid REFERENCES categories(id) ON DELETE SET NULL,
  status              text NOT NULL DEFAULT 'open',   -- open | done | cancelled
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, merchant_signature, deal_date, installments_total, installment_amount)
);

CREATE TABLE recurring_items (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id            uuid REFERENCES accounts(id) ON DELETE CASCADE,
  merchant_signature    text,
  display_name_enc      text,
  kind                  text NOT NULL DEFAULT 'standing_order', -- standing_order | check | loan | subscription | insurance | card | salary | allowance | other
  direction             text NOT NULL CHECK (direction IN ('debit','credit')),
  frequency             text NOT NULL DEFAULT 'monthly',        -- weekly | monthly | bimonthly | yearly
  day_of_month          int,
  amount_typical        numeric(14,2) NOT NULL,
  amount_min            numeric(14,2),
  amount_max            numeric(14,2),
  end_date              date,
  remaining_count       int,
  source                text NOT NULL DEFAULT 'detected',       -- detected | manual
  status                text NOT NULL DEFAULT 'pending',        -- pending | active | ended | muted | ignored
  alert_days_before     int,
  via_card_account_id   uuid REFERENCES accounts(id) ON DELETE SET NULL,
  last_seen_date        date,
  last_seen_amount      numeric(14,2),
  next_expected_date    date,
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE card_statements (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  card_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  charge_date     date NOT NULL,            -- actual charge date (posted_date), not a fixed cycle
  items_total     numeric(14,2) NOT NULL DEFAULT 0,
  items_count     int NOT NULL DEFAULT 0,
  bank_txn_id     uuid,
  bank_amount     numeric(14,2),
  difference      numeric(14,2),
  status          text NOT NULL DEFAULT 'open',  -- open | matched | mismatch | ambiguous
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (card_account_id, charge_date)
);

-- ── Transactions ────────────────────────────────────────────────────────────────────────
CREATE TABLE transactions (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id              uuid NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  external_id             text NOT NULL,
  match_key               text,
  txn_date                date NOT NULL,
  posted_date             date,
  effective_date          date,
  amount                  numeric(14,2) NOT NULL,   -- in account currency, signed (debit < 0)
  currency                char(3) NOT NULL DEFAULT 'ILS',
  original_amount         numeric(14,2),
  original_currency       char(3),
  fx_rate_applied         numeric(14,6),
  fx_reference_rate       numeric(14,6),
  fx_spread_pct           numeric(8,3),
  status                  text NOT NULL DEFAULT 'posted' CHECK (status IN ('pending','posted','voided')),
  pending_since           timestamptz,
  posted_at               timestamptz,
  voided_at               timestamptz,
  void_reason             text,
  tx_kind                 text NOT NULL DEFAULT 'purchase',
  tx_kind_source          text NOT NULL DEFAULT 'auto',     -- auto | rule | manual
  description_enc         text,
  merchant_enc            text,
  memo_enc                text,
  sector_enc              text,             -- card-company category text
  user_description_enc    text,
  merchant_signature      text,             -- blind index of the normalized signature
  brand_signature         text,             -- blind index of the canonical brand
  sector_signature        text,             -- blind index of the normalized sector
  category_id             uuid REFERENCES categories(id) ON DELETE SET NULL,
  category_source         text NOT NULL DEFAULT 'default',
  category_confidence     numeric(5,4),
  classification_trace_id uuid,
  is_reviewed             boolean NOT NULL DEFAULT false,
  is_flagged              boolean NOT NULL DEFAULT false,
  is_excluded             boolean NOT NULL DEFAULT false,
  excluded_reason         text,
  installment_plan_id     uuid REFERENCES installment_plans(id) ON DELETE SET NULL,
  installment_number      int,
  installment_total       int,
  statement_id            uuid REFERENCES card_statements(id) ON DELETE SET NULL,
  recurring_id            uuid REFERENCES recurring_items(id) ON DELETE SET NULL,
  trip_id                 uuid REFERENCES trips(id) ON DELETE SET NULL,
  is_manual_amount        boolean NOT NULL DEFAULT false,
  raw_enc                 text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, external_id)
);
CREATE INDEX tx_account_date ON transactions(account_id, txn_date);
CREATE INDEX tx_signature ON transactions(merchant_signature);
CREATE INDEX tx_category ON transactions(category_id);
CREATE INDEX tx_status_pending ON transactions(status) WHERE status = 'pending';
CREATE INDEX tx_posted ON transactions(account_id, posted_date);

CREATE TABLE transaction_tags (
  txn_id  uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  tag_id  uuid NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (txn_id, tag_id)
);

CREATE TABLE transaction_splits (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  txn_id       uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  amount       numeric(14,2) NOT NULL,
  category_id  uuid REFERENCES categories(id) ON DELETE SET NULL,
  note_enc     text,
  sort         int NOT NULL DEFAULT 0
);

CREATE TABLE amortization_schedules (
  txn_id       uuid PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
  entries      jsonb NOT NULL,              -- [{ "month": "YYYY-MM", "amount": -123.45 }], sums to the txn amount
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE transaction_links (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type          text NOT NULL,
  a_id          uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  b_id          uuid REFERENCES transactions(id) ON DELETE CASCADE,
  statement_id  uuid REFERENCES card_statements(id) ON DELETE CASCADE,
  amount_applied numeric(14,2),
  source        text NOT NULL DEFAULT 'auto',   -- auto | manual | ai
  confidence    numeric(5,4),
  status        text NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested','confirmed','rejected')),
  reason        jsonb NOT NULL DEFAULT '{}',    -- full explanation (score parts, rule, alternatives)
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz,
  CHECK (b_id IS NOT NULL OR statement_id IS NOT NULL)
);
CREATE UNIQUE INDEX links_unique ON transaction_links(type, a_id, COALESCE(b_id, statement_id));
CREATE INDEX links_b ON transaction_links(b_id);

CREATE TABLE classification_traces (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  txn_id          uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  engine_version  text NOT NULL,
  decided_stage   text NOT NULL,
  category_id     uuid,
  confidence      numeric(5,4),
  trace_enc       text NOT NULL,            -- normalized text + evidence (contains merchant text → encrypted)
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX traces_txn ON classification_traces(txn_id, created_at DESC);

CREATE TABLE notes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  txn_id      uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  body_enc    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE receipts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  txn_id         uuid REFERENCES transactions(id) ON DELETE SET NULL,
  file_name      text NOT NULL,
  mime           text NOT NULL,
  size_bytes     int NOT NULL,
  sha256         text NOT NULL,
  source         text NOT NULL DEFAULT 'web',   -- web | telegram | url | tma
  url_enc        text,
  extracted_enc  text,
  status         text NOT NULL DEFAULT 'new',   -- new | analyzed | matched | failed
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- ── Planning ────────────────────────────────────────────────────────────────────────────
CREATE TABLE expected_income (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id          uuid REFERENCES accounts(id) ON DELETE CASCADE,
  merchant_signature  text,
  display_name_enc    text,
  day_from            int NOT NULL,
  day_to              int NOT NULL,
  amount_typical      numeric(14,2) NOT NULL,
  confidence          numeric(5,4) NOT NULL DEFAULT 0,
  status              text NOT NULL DEFAULT 'pending',   -- pending | active | ignored
  last_seen_date      date,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE budgets (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  category_ids  uuid[] NOT NULL,
  period        text NOT NULL DEFAULT 'month' CHECK (period IN ('month','year','trip')),
  amount        numeric(14,2) NOT NULL,
  rollover      boolean NOT NULL DEFAULT false,
  trip_id       uuid REFERENCES trips(id) ON DELETE CASCADE,
  active_from   date,
  active_to     date,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE goals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title              text NOT NULL,
  target_amount      numeric(14,2) NOT NULL,
  target_date        date,
  linked_account_id  uuid REFERENCES accounts(id) ON DELETE SET NULL,
  manual_saved       numeric(14,2) NOT NULL DEFAULT 0,
  icon               text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- ── Ledger (single source for every statistic) ──────────────────────────────────────────
CREATE TABLE ledger_entries (
  id                  bigserial PRIMARY KEY,
  user_id             uuid NOT NULL,
  txn_id              uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  split_id            uuid,
  entry_date          date NOT NULL,
  month_key           text NOT NULL,        -- financial month 'YYYY-MM' (by start day)
  amount_ils          numeric(14,2) NOT NULL, -- signed: expense < 0, income > 0
  bucket              text NOT NULL CHECK (bucket IN ('expense','income','none')),
  is_fixed            boolean NOT NULL DEFAULT false,
  is_savings          boolean NOT NULL DEFAULT false,
  essentiality        text,
  category_id         uuid,
  account_id          uuid NOT NULL,
  merchant_signature  text,
  trip_id             uuid,
  is_pending          boolean NOT NULL DEFAULT false,
  is_estimated        boolean NOT NULL DEFAULT false,
  reason              text NOT NULL,
  built_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_month ON ledger_entries(user_id, month_key);
CREATE INDEX ledger_txn ON ledger_entries(txn_id);
CREATE INDEX ledger_cat ON ledger_entries(user_id, category_id, month_key);

-- ── Review, findings, FinQL ─────────────────────────────────────────────────────────────
CREATE TABLE review_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL,                -- uncategorized | low_confidence | link_choice | pending_old | duplicate | income_unclassified
  dedupe_key  text NOT NULL UNIQUE,
  txn_id      uuid REFERENCES transactions(id) ON DELETE CASCADE,
  data        jsonb NOT NULL DEFAULT '{}',  -- candidates etc.
  status      text NOT NULL DEFAULT 'open', -- open | resolved | dismissed
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE TABLE findings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  check_key   text NOT NULL,
  dedupe_key  text NOT NULL UNIQUE,
  severity    text NOT NULL DEFAULT 'warning',
  title       text NOT NULL,
  body_enc    text,
  txn_ids     uuid[] NOT NULL DEFAULT '{}',
  data        jsonb NOT NULL DEFAULT '{}',
  suggestion  jsonb,
  source      text NOT NULL DEFAULT 'check', -- check | ai
  status      text NOT NULL DEFAULT 'open',  -- open | accepted | rejected | muted | resolved
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz
);

CREATE TABLE finql_definitions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         text NOT NULL,
  source_text  text NOT NULL,
  version      int NOT NULL DEFAULT 1,
  author       text NOT NULL DEFAULT 'user',  -- user | ai | system
  placement    jsonb,                         -- dashboard position/size/visibility
  created_at   timestamptz NOT NULL DEFAULT now(),
  archived_at  timestamptz
);

-- ── Audit & undo ────────────────────────────────────────────────────────────────────────
CREATE TABLE change_batches (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  kind         text NOT NULL,
  description  text,
  stats        jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  undone_at    timestamptz
);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  ts          timestamptz NOT NULL DEFAULT now(),
  user_id     uuid,
  actor       text NOT NULL,                -- web | tma | bot | mcp | system | worker
  actor_ref   text,
  action      text NOT NULL,
  entity      text NOT NULL,
  entity_id   text,
  before      jsonb,
  after       jsonb,
  batch_id    uuid REFERENCES change_batches(id) ON DELETE SET NULL,
  undone_at   timestamptz
);
CREATE INDEX audit_entity ON audit_log(entity, entity_id);
CREATE INDEX audit_ts ON audit_log(ts DESC);

CREATE TABLE mcp_audit_log (
  id             bigserial PRIMARY KEY,
  ts             timestamptz NOT NULL DEFAULT now(),
  token_id       uuid,
  session_id     text,
  tool           text NOT NULL,
  kind           text NOT NULL,              -- read | write
  params         jsonb NOT NULL,
  scope_summary  text,
  viewed_ids     text[] NOT NULL DEFAULT '{}',
  viewed_fields  text[] NOT NULL DEFAULT '{}',
  affected_ids   text[] NOT NULL DEFAULT '{}',
  before         jsonb,
  after          jsonb,
  result_summary jsonb,
  status         text NOT NULL,
  error          text,
  duration_ms    int
);

-- ── Operations ──────────────────────────────────────────────────────────────────────────
CREATE TABLE notifications_outbox (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type          text NOT NULL,
  channel       text NOT NULL,
  dedupe_key    text NOT NULL UNIQUE,
  severity_val  numeric,                    -- magnitude used to decide re-alerting (>10% worse)
  payload       jsonb NOT NULL,
  scheduled_for timestamptz NOT NULL DEFAULT now(),
  sent_at       timestamptz,
  muted_at      timestamptz,
  attempts      int NOT NULL DEFAULT 0,
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE scrape_runs (
  id            bigserial PRIMARY KEY,
  login_id      uuid NOT NULL REFERENCES account_logins(id) ON DELETE CASCADE,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  result        text,                       -- ok | otp_needed | bad_credentials | site_changed | timeout | network | error
  new_count     int NOT NULL DEFAULT 0,
  updated_count int NOT NULL DEFAULT 0,
  error_enc     text
);

CREATE TABLE job_runs (
  id           bigserial PRIMARY KEY,
  job          text NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL DEFAULT 'running',
  details      jsonb
);

CREATE TABLE ai_usage (
  id             bigserial PRIMARY KEY,
  ts             timestamptz NOT NULL DEFAULT now(),
  purpose        text NOT NULL,
  model          text NOT NULL,
  input_tokens   int NOT NULL DEFAULT 0,
  output_tokens  int NOT NULL DEFAULT 0,
  cost_usd       numeric(12,6) NOT NULL DEFAULT 0
);

CREATE TABLE ai_cache (
  key         text PRIMARY KEY,
  purpose     text NOT NULL,
  value       jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz
);

CREATE TABLE fx_rates (
  date         date NOT NULL,
  currency     char(3) NOT NULL,
  rate_to_ils  numeric(14,6) NOT NULL,
  source       text NOT NULL,               -- boi | ecb
  PRIMARY KEY (date, currency, source)
);
