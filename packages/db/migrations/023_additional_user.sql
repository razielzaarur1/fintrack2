-- An additional user: sees the figures and edits transactions on a separate, internet-facing site, and nothing else.
-- Their codes and devices live in their own tables: nothing issued for one site is ever accepted by the other.
CREATE TABLE members (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              text NOT NULL,
  -- One-time link that connects their Telegram account (hash only).
  invite_hash       text UNIQUE,
  invite_expires_at timestamptz,
  telegram_user_id  text,
  chat_id           text,
  telegram_name_enc text,
  linked_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  removed_at        timestamptz
);
CREATE UNIQUE INDEX members_one_active ON members(user_id) WHERE removed_at IS NULL;

CREATE TABLE member_codes (
  code_hash   text PRIMARY KEY,
  member_id   uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  created_by  text NOT NULL,                 -- telegram | owner
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE member_devices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id     uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  name          text NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  device        text NOT NULL,               -- "iPhone · Safari"
  last_ip       text,
  last_country  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz,
  revoked_at    timestamptz
);

-- What the owner is told about. Written by the additional user's site, read and sent by the API.
CREATE TABLE member_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL,                 -- code_issued | paired | visit | bad_code | new_place | logout | txn
  dedupe_key  text UNIQUE,
  lines_enc   text NOT NULL,                 -- the message lines (encrypted: they can hold business names)
  created_at  timestamptz NOT NULL DEFAULT now(),
  notified_at timestamptz
);
CREATE INDEX member_events_waiting ON member_events(created_at) WHERE notified_at IS NULL;

CREATE TABLE member_sent_txns (
  member_id  uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  txn_id     uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (member_id, txn_id)
);

-- What that site's database user sees in place of the real tables: no raw bank data, account references or bank
-- logins, only the history of transactions, only the coach's summary. Its search_path is "member, public".
CREATE SCHEMA member;
CREATE VIEW member.accounts AS
  SELECT id, user_id, NULL::uuid AS login_id, kind, institution_code, display_name, last4, currency, billing_day, funding_account_id, overdraft_limit, scraped_balance_includes_limit,
         low_balance_threshold, include_in_stats, show_balance, is_active, closed_at, opening_balance, opening_balance_date, prepaid_count_mode, prepaid_discount_pct,
         prepaid_balance_source, prepaid_load_rule, created_at
  FROM public.accounts;
CREATE VIEW member.transactions AS
  SELECT id, account_id, txn_date, posted_date, effective_date, amount, currency, original_amount, original_currency, fx_rate_applied, fx_reference_rate, fx_spread_pct, status,
         pending_since, posted_at, voided_at, void_reason, tx_kind, tx_kind_source, description_enc, merchant_enc, memo_enc, sector_enc, user_description_enc, merchant_signature,
         brand_signature, sector_signature, category_id, category_source, category_confidence, classification_trace_id, is_reviewed, is_flagged, is_excluded, excluded_reason,
         installment_plan_id, installment_number, installment_total, statement_id, recurring_id, trip_id, is_manual_amount, created_at, updated_at, signature_enc, source
  FROM public.transactions;
CREATE VIEW member.audit_log AS
  SELECT id, ts, user_id, actor, actor_ref, action, entity, entity_id, before, after, batch_id, undone_at FROM public.audit_log WHERE entity IN ('transaction', 'note')
  WITH CHECK OPTION;
CREATE VIEW member.ai_cache AS SELECT * FROM public.ai_cache WHERE key LIKE 'coach%';
-- A problem found while the statistics are rebuilt is still reported to the owner.
CREATE VIEW member.findings AS SELECT * FROM public.findings WHERE check_key = 'ledger_invariant' WITH CHECK OPTION;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fintrack_worker') THEN
    -- New tables are given to the worker by default; it has nothing to do with access.
    REVOKE ALL ON members, member_codes, member_devices, member_events, member_sent_txns FROM fintrack_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fintrack_member') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM fintrack_member;
    GRANT USAGE ON SCHEMA public, member TO fintrack_member;
    -- Reading
    GRANT SELECT (id, created_at) ON users TO fintrack_member;
    GRANT SELECT ON schema_migrations, settings, categories, term_lists, merchant_aliases, merchant_directory, card_sector_map, rules, trips, trip_exclusions, balances, card_statements,
      recurring_items, expected_income, installment_plans, budgets, budget_pins, goals, finql_definitions, fx_rates, ledger_entries, transaction_links, transaction_splits,
      amortization_schedules, classification_traces, ai_opinions, notes, receipts, review_items,
      fq_ledger, fq_transactions, fq_balances, fq_recurring, fq_installments, fq_budgets TO fintrack_member;
    GRANT SELECT ON member.accounts, member.transactions, member.audit_log, member.ai_cache, member.findings TO fintrack_member;
    GRANT EXECUTE ON FUNCTION fq_month_key(date, int) TO fintrack_member;
    -- Editing a transaction, and what follows from it
    GRANT UPDATE (category_id, category_source, category_confidence, is_reviewed, is_flagged, is_excluded, excluded_reason, effective_date, trip_id, tx_kind, tx_kind_source,
      user_description_enc, status, voided_at, void_reason, updated_at) ON member.transactions TO fintrack_member;
    GRANT INSERT, DELETE ON transaction_splits, notes, ledger_entries, trip_exclusions TO fintrack_member;
    GRANT INSERT, UPDATE, DELETE ON amortization_schedules TO fintrack_member;
    GRANT UPDATE (status, resolved_at) ON review_items TO fintrack_member;
    GRANT UPDATE (category_id) ON installment_plans TO fintrack_member;
    GRANT INSERT, SELECT (id) ON change_batches TO fintrack_member;
    GRANT INSERT ON member.audit_log TO fintrack_member;
    GRANT INSERT ON member.findings TO fintrack_member;
    GRANT USAGE ON SEQUENCE audit_log_id_seq, ledger_entries_id_seq TO fintrack_member;
    -- Their own access
    GRANT SELECT (id, user_id, name, removed_at) ON members TO fintrack_member;
    GRANT SELECT, UPDATE (used_at) ON member_codes TO fintrack_member;
    GRANT SELECT, INSERT, UPDATE (last_ip, last_country, last_seen_at, revoked_at) ON member_devices TO fintrack_member;
    GRANT INSERT ON member_events TO fintrack_member;
  END IF;
END $$;
