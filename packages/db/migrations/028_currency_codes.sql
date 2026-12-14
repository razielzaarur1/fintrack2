-- Cal gave a sign instead of a currency code ("₪", "$"), and it was stored as given. The books cannot convert a
-- sign, so every rebuild failed. Signs become codes, as the scraping now stores them. Amounts are not touched, and
-- rows without a sign are not touched at all.
CREATE OR REPLACE FUNCTION pg_temp.code(c text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE btrim(c) WHEN '₪' THEN 'ILS' WHEN 'ש"ח' THEN 'ILS' WHEN 'ש״ח' THEN 'ILS' WHEN 'NIS' THEN 'ILS'
                       WHEN '$' THEN 'USD' WHEN '€' THEN 'EUR' WHEN '£' THEN 'GBP' ELSE c END
$$;

-- A "foreign" amount given with a sign that turns out to be the same currency is no foreign amount: the scraping
-- does not store one either.
UPDATE transactions SET original_currency = NULL, original_amount = NULL
  WHERE original_currency IS NOT NULL AND pg_temp.code(original_currency) IS DISTINCT FROM original_currency
    AND pg_temp.code(original_currency) = pg_temp.code(currency);
UPDATE transactions SET original_currency = pg_temp.code(original_currency)
  WHERE original_currency IS NOT NULL AND pg_temp.code(original_currency) IS DISTINCT FROM original_currency;
UPDATE transactions SET currency = pg_temp.code(currency) WHERE pg_temp.code(currency) IS DISTINCT FROM currency;
UPDATE installment_plans SET currency = pg_temp.code(currency) WHERE pg_temp.code(currency) IS DISTINCT FROM currency;
UPDATE accounts SET currency = pg_temp.code(currency) WHERE pg_temp.code(currency) IS DISTINCT FROM currency;
DROP FUNCTION pg_temp.code(text);
