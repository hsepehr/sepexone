#!/usr/bin/env bash
# Restores one copy (the .sql.gz on stdin) into the EMPTY database $TARGET_URL, all or nothing.
# Used by scripts/backup-restore.sh, which runs it in the postgres image. Never touches a database that has tables.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
. "$HERE/lib.sh"
export PGCONNECT_TIMEOUT=30
q=(psql -X -q -v ON_ERROR_STOP=1 "$(pg_url "${TARGET_URL:?}")")

TABLES=$("${q[@]}" -At -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND n.nspname = 'public'")
if [ "$TABLES" != 0 ]; then
  echo "STOP: this database is not empty ($TABLES tables). Nothing was changed. Make a new, empty database." >&2
  exit 3
fi
DUMP=$(mktemp); trap 'rm -f "$DUMP"' EXIT
cat > "$DUMP"
gzip -t "$DUMP" # a cut-off download must not be half restored
{ gunzip -c "$DUMP"; cat "$HERE/after-restore.sql"; } | "${q[@]}" --single-transaction >/dev/null
echo "Restored: $("${q[@]}" -At -c "$REPORT_SQL")"
PROBLEMS=$("${q[@]}" -At -c "$CHECK_SQL")
[ "$PROBLEMS" = 0 ] && echo "Ledger check: OK" || echo "WARNING: the ledger does not balance ($PROBLEMS problems)."
echo "Payouts are OFF. Withdrawals waiting for your decision: $("${q[@]}" -At -c "SELECT count(*) FROM withdrawals WHERE status = 'failed'")"
