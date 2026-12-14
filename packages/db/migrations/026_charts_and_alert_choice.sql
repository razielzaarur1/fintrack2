-- A refund in foreign currency: getting back LESS than the reference rate is a cost, getting back more is not.
CREATE OR REPLACE VIEW fq_transactions AS
SELECT a.user_id, t.id, t.account_id, t.txn_date, t.posted_date, t.amount, t.currency,
       t.original_amount, t.original_currency, t.fx_spread_pct,
       CASE WHEN t.original_amount IS NOT NULL AND t.fx_reference_rate IS NOT NULL AND t.original_currency IS DISTINCT FROM t.currency
            THEN round((abs(t.amount) - abs(t.original_amount) * t.fx_reference_rate) * CASE WHEN t.amount > 0 THEN -1 ELSE 1 END, 2) END AS fx_cost,
       t.tx_kind, t.status, t.category_id, t.merchant_signature, t.trip_id, t.is_excluded, t.installment_total
FROM transactions t
JOIN accounts a ON a.id = t.account_id;

-- What the owner chose not to be told about, for each additional user. Their site has no access to this column.
-- Everything is reported until it is turned off.
ALTER TABLE members ADD COLUMN muted_alerts text[] NOT NULL DEFAULT '{}';
