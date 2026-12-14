-- Least-privilege roles (created by dbinit). This migration only grants, and only if the roles exist,
-- so it is a no-op in tests. fintrack_readonly may read the FinQL views and nothing else.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fintrack_readonly') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM fintrack_readonly;
    GRANT SELECT ON fq_ledger, fq_transactions, fq_balances, fq_recurring, fq_installments, fq_budgets TO fintrack_readonly;
    GRANT EXECUTE ON FUNCTION fq_month_key(date, int) TO fintrack_readonly;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fintrack_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO fintrack_worker;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO fintrack_worker;
    -- the worker never manages access: no devices, tokens, codes or MCP log
    REVOKE ALL ON devices, pairing_codes, confirm_codes, mcp_tokens, mcp_audit_log, push_subscriptions FROM fintrack_worker;
    GRANT SELECT ON push_subscriptions TO fintrack_worker;
    GRANT DELETE ON push_subscriptions TO fintrack_worker;
  END IF;
END $$;
