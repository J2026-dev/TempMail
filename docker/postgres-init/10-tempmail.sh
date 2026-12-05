#!/bin/sh
set -eu

: "${TEMPMAIL_DB_PASSWORD:?TEMPMAIL_DB_PASSWORD is required}"
: "${POSTGRES_USER:?POSTGRES_USER is required}"
: "${POSTGRES_DB:?POSTGRES_DB is required}"

case "$TEMPMAIL_DB_PASSWORD" in
  *[!A-Za-z0-9_-]*) echo "TEMPMAIL_DB_PASSWORD contains unsupported characters" >&2; exit 1 ;;
esac

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_password="$TEMPMAIL_DB_PASSWORD" <<'SQL'
SELECT format(
  'CREATE ROLE tempmail LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  :'app_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tempmail') \gexec

SELECT 'CREATE DATABASE tempmail OWNER tempmail ENCODING ''UTF8'''
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'tempmail') \gexec
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname tempmail <<'SQL'
CREATE EXTENSION IF NOT EXISTS pgcrypto;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO tempmail;
ALTER DATABASE tempmail OWNER TO tempmail;
SQL