-- Read-only views for FinQL (plan §12.4). Only plaintext columns – nothing encrypted is exposed.
-- The fintrack_readonly role (created by dbinit) gets SELECT on these views only.

CREATE OR REPLACE FUNCTION fq_month_key(d date, sd int) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN extract(day FROM d)::int >= LEAST(sd, extract(day FROM (date_trunc('month', d) + interval '1 month - 1 day'))::int)
      THEN to_char(d, 'YYYY-MM')
    ELSE to_char((date_trunc('month', d) - interval '1 day')::date, 'YYYY-MM')
  END
$$;

CREATE VIEW fq_ledger AS
SELECT l.user_id,
       l.txn_id,
       l.amount_ils                                               AS amount,
       CASE WHEN l.bucket = 'expense' THEN -l.amount_ils ELSE 0 END AS spend,
       CASE WHEN l.bucket = 'income'  THEN  l.amount_ils ELSE 0 END AS earn,
       l.bucket,
       l.category_id,
       COALESCE(c.parent_id, c.id)                                AS parent_category_id,
       l.merchant_signature,
       l.account_id,
       l.month_key,
       l.entry_date,
       l.trip_id,
       l.essentiality,
       l.is_fixed,
       l.is_savings,
       l.is_pending,
       l.is_estimated,
       extract(dow FROM l.entry_date)::int                        AS weekday
FROM ledger_entries l
LEFT JOIN categories c ON c.id = l.category_id;

CREATE VIEW fq_transactions AS
SELECT a.user_id, t.id, t.account_id, t.txn_date, t.posted_date, t.amount, t.currency,
       t.original_amount, t.original_currency, t.fx_spread_pct,
       CASE WHEN t.original_amount IS NOT NULL AND t.fx_reference_rate IS NOT NULL AND t.original_currency IS DISTINCT FROM t.currency
            THEN round(abs(t.amount) - abs(t.original_amount) * t.fx_reference_rate, 2) END AS fx_cost,
       t.tx_kind, t.status, t.category_id, t.merchant_signature, t.trip_id, t.is_excluded, t.installment_total
FROM transactions t
JOIN accounts a ON a.id = t.account_id;

CREATE VIEW fq_balances AS
SELECT DISTINCT ON (b.account_id, (b.as_of)::date)
       a.user_id, b.account_id, (b.as_of)::date AS as_of_date, b.balance_actual
FROM balances b
JOIN accounts a ON a.id = b.account_id
ORDER BY b.account_id, (b.as_of)::date, b.as_of DESC;

CREATE VIEW fq_recurring AS
SELECT r.user_id, r.id, r.account_id, r.amount_typical, r.status, r.direction, r.kind
FROM recurring_items r;

CREATE VIEW fq_installments AS
SELECT a.user_id, p.id, p.account_id, p.category_id, p.deal_date, p.installments_total, p.installment_amount, p.status,
       abs(p.installment_amount) * GREATEST(p.installments_total - COALESCE(
         (SELECT max(t.installment_number) FROM transactions t WHERE t.installment_plan_id = p.id AND t.status <> 'voided'), 0), 0) AS remaining
FROM installment_plans p
JOIN accounts a ON a.id = p.account_id;

CREATE VIEW fq_budgets AS
SELECT b.user_id, b.id, b.amount, b.period FROM budgets b;
