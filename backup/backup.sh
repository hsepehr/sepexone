#!/usr/bin/env bash
# One backup: dump the database, restore the dump into a throwaway Postgres to prove it works, store it in the
# private bucket, tell the admin on Telegram. A copy that fails its test is still stored (name ends in -UNTESTED).
# Env: DATABASE_URL, BACKUP_BUCKET; optional TELEGRAM_BOT_TOKEN + ADMIN_TELEGRAM_CHAT_ID.
#      GCS_ENDPOINT, TELEGRAM_ENDPOINT and GCS_TOKEN are only for local tests.
set -Eeuo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
. "$HERE/lib.sh"

GCS_ENDPOINT="${GCS_ENDPOINT:-https://storage.googleapis.com}"
TELEGRAM_ENDPOINT="${TELEGRAM_ENDPOINT:-https://api.telegram.org}"
WORK=$(mktemp -d)
STEP="start"
DUMP="$WORK/dump.sql.gz"
export PGCONNECT_TIMEOUT=30

# $1 = text, $2 = true for a message without sound
notify() {
  echo "[backup] telegram: $1"
  [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${ADMIN_TELEGRAM_CHAT_ID:-}" ] || return 0
  # The token is in the URL, so the URL goes through stdin and never into the process list or the logs.
  printf 'url = "%s/bot%s/sendMessage"\n' "$TELEGRAM_ENDPOINT" "$TELEGRAM_BOT_TOKEN" \
    | curl -sS -m 20 -o /dev/null -K - --data-urlencode "chat_id=$ADMIN_TELEGRAM_CHAT_ID" \
        --data-urlencode "text=$1" --data-urlencode "disable_notification=$2" \
    || echo "[backup] telegram message could not be sent"
}

cleanup() {
  [ -f "$WORK/pg/postmaster.pid" ] && pg_ctl -D "$WORK/pg" -m immediate stop >/dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT
fail() {
  trap - ERR
  notify "🔴 The Sepex database backup failed (step: $STEP). The earlier backups are still in place. Please tell Claude." false
  exit 1
}
trap fail ERR

: "${DATABASE_URL:?}" "${BACKUP_BUCKET:?}"

STEP="dump"
echo "[backup] dumping..."
# transaction_timeout does not exist before Postgres 17, so that header line is dropped to keep the copy restorable there.
# Neon's own extensions exist only on Neon.
SOURCE=$(pg_url "$DATABASE_URL")
pg_dump "$SOURCE" --no-owner --no-privileges --lock-wait-timeout=60s \
  --exclude-extension='neon*' --exclude-extension=pg_stat_statements \
  | sed '1,60{/^SET transaction_timeout/d}' | gzip -9 > "$DUMP"
SIZE=$(stat -c %s "$DUMP")
echo "[backup] dump is $SIZE bytes"

# Restores the copy into an empty local Postgres, as a normal (not superuser) account: a dump taken from a hacked
# database must not be able to run commands here.
test_restore() {
  local q=(psql -X -q -v ON_ERROR_STOP=1 -h "$WORK" -d sepex_test)
  initdb -D "$WORK/pg" -U postgres --auth=trust --encoding=UTF8 --locale=C.UTF-8 >/dev/null || return 1
  pg_ctl -D "$WORK/pg" -w -l "$WORK/pg.log" \
    -o "-c listen_addresses='' -c unix_socket_directories='$WORK' -c fsync=off -c shared_buffers=64MB -c dynamic_shared_memory_type=mmap" \
    start >/dev/null || return 1
  psql -X -q -h "$WORK" -U postgres -c 'CREATE ROLE sepex LOGIN' -c 'CREATE DATABASE sepex_test OWNER sepex' || return 1
  gunzip -c "$DUMP" | "${q[@]}" -U sepex --single-transaction >/dev/null || return 1
  REPORT=$("${q[@]}" -U sepex -At -c "$REPORT_SQL") || return 1
  PROBLEMS=$("${q[@]}" -U sepex -At -c "$CHECK_SQL") || return 1
}
STEP="test"
echo "[backup] restoring it into a throwaway database..."
REPORT="" PROBLEMS="" SUFFIX=""
test_restore || SUFFIX="-UNTESTED"
echo "[backup] test: ${REPORT:-FAILED}; ledger problems: ${PROBLEMS:-unknown}"

STEP="upload"
# The copy of the first day of each month is kept for a year, the others for 35 days (bucket lifecycle rules).
FOLDER=daily
[ "$(date -u +%d)" = 01 ] && FOLDER=monthly
NAME="sepex-$(date -u +%Y%m%d-%H%M%S)$SUFFIX.sql.gz"
TOKEN="${GCS_TOKEN:-}"
if [ -z "$TOKEN" ]; then
  TOKEN=$(curl -sSf -m 20 -H 'Metadata-Flavor: Google' \
    http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token \
    | sed -E 's/.*"access_token" *: *"([^"]+)".*/\1/')
fi
MD5=$(openssl md5 -binary "$DUMP" | base64)
# ifGenerationMatch=0: only ever create a new object. Google also refuses the upload if the checksum differs.
printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" \
  | curl -sS --fail-with-body --retry 3 --retry-all-errors -m 600 -K - -X POST -T "$DUMP" -o "$WORK/upload.json" \
      -H 'Content-Type: application/gzip' -H "Content-MD5: $MD5" \
      "$GCS_ENDPOINT/upload/storage/v1/b/$BACKUP_BUCKET/o?uploadType=media&ifGenerationMatch=0&name=$FOLDER%2F$NAME"
grep -qF "$MD5" "$WORK/upload.json"
echo "[backup] stored gs://$BACKUP_BUCKET/$FOLDER/$NAME"

KB=$(( (SIZE + 1023) / 1024 ))
if [ -n "$SUFFIX" ]; then
  notify "🟠 The Sepex database backup was taken and stored, but its restore test failed. Please tell Claude. ($NAME)" false
  trap - ERR
  exit 1
elif [ "$PROBLEMS" != 0 ]; then
  notify "🟠 The Sepex database backup was stored, but the books in the database do not balance (problems: $PROBLEMS). Please tell Claude. ($NAME)" false
else
  notify "✅ Tonight's Sepex backup was taken and tested.
$REPORT
$NAME, $KB KB" true
fi
