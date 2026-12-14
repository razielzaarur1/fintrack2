#!/bin/sh
# One-shot: create the database and the four least-privilege roles with passwords from key files.
# Runs as the postgres superuser (password from the dbinit key subset). Idempotent.
set -eu
K=/run/fintrack-keys
export PGPASSWORD="$(cat "$K/db_superuser_password")"
export PGHOST="${DB_HOST:-postgres}" PGUSER=postgres

until pg_isready -q; do sleep 1; done

app_pw="$(cat "$K/db_app_password")"
worker_pw="$(cat "$K/db_worker_password")"
ro_pw="$(cat "$K/db_readonly_password")"
member_pw="$(cat "$K/db_member_password")"

psql -v ON_ERROR_STOP=1 -d postgres \
  -v app_pw="$app_pw" -v worker_pw="$worker_pw" -v ro_pw="$ro_pw" -v member_pw="$member_pw" <<'SQL'
SELECT 'CREATE DATABASE fintrack' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'fintrack')\gexec
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='fintrack_app') THEN CREATE ROLE fintrack_app LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='fintrack_worker') THEN CREATE ROLE fintrack_worker LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='fintrack_readonly') THEN CREATE ROLE fintrack_readonly LOGIN; END IF;
  -- The additional user's site. Migration 023 says what it may touch, so the role has to exist before the API migrates.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='fintrack_member') THEN CREATE ROLE fintrack_member LOGIN CONNECTION LIMIT 20; END IF;
END $$;
ALTER ROLE fintrack_member PASSWORD :'member_pw';
ALTER ROLE fintrack_app PASSWORD :'app_pw';
ALTER ROLE fintrack_worker PASSWORD :'worker_pw';
ALTER ROLE fintrack_readonly PASSWORD :'ro_pw';
ALTER ROLE fintrack_readonly SET default_transaction_read_only = on;
ALTER ROLE fintrack_readonly SET statement_timeout = '3s';
SQL

psql -v ON_ERROR_STOP=1 -d fintrack <<'SQL'
ALTER DATABASE fintrack OWNER TO fintrack_app;
ALTER SCHEMA public OWNER TO fintrack_app;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO fintrack_worker, fintrack_readonly;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
ALTER DEFAULT PRIVILEGES FOR ROLE fintrack_app IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fintrack_worker;
ALTER DEFAULT PRIVILEGES FOR ROLE fintrack_app IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO fintrack_worker;
SQL
echo "dbinit: roles ready"
