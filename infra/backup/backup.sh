#!/bin/sh
# Encrypted DB backups: pg_dump (custom format) | openssl AES-256 (key from the backup key file).
# Keeps BACKUP_KEEP_DAYS days. Restore: see SETUP_GUIDE (decrypt + pg_restore).
set -eu
umask 077
# Started as root only to hand the bind-mounted backup dir to the backup user, then drops privileges.
if [ "$(id -u)" = 0 ]; then chmod 700 /backups && chown 10006:10006 /backups; exec su-exec 10006:10006 "$0" "$@"; fi
K=/run/fintrack-keys
export PGPASSWORD="$(cat "$K/db_app_password")" PGHOST="${DB_HOST:-postgres}" PGUSER=fintrack_app PGDATABASE=fintrack
EVERY=$(( ${BACKUP_EVERY_HOURS:-24} * 3600 ))
KEEP=${BACKUP_KEEP_DAYS:-30}
until pg_isready -q; do sleep 2; done
while true; do
  f="/backups/fintrack-$(date +%Y%m%d-%H%M%S).dump.enc"
  if pg_dump -Fc | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$K/backup_key" -out "$f.tmp"; then
    mv "$f.tmp" "$f"
    echo "backup: wrote $(basename "$f") ($(du -h "$f" | cut -f1))"
  else
    echo "backup: FAILED" >&2
  fi
  find /backups -name 'fintrack-*.dump.enc' -mtime +"$KEEP" -exec rm -f {} \;
  sleep "$EVERY"
done
