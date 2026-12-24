# Shared by backup.sh (nightly job) and restore.sh.

# Neon's pooled address can't be used for pg_dump, and libpq doesn't know the Node-only "uselibpqcompat" option.
# When the URL asks for TLS, the server certificate is really checked (Neon uses a public certificate).
pg_url() {
  local url="$1"
  url=$(printf '%s' "$url" | tr -d '\r\n' \
    | sed -E 's/-pooler\./\./; s/([?&])uselibpqcompat=[^&]*&?/\1/; s/[?&]$//')
  if [[ "$url" == *sslmode=* ]]; then
    url=$(printf '%s' "$url" | sed -E 's/sslmode=[^&]*/sslmode=verify-full/; s/&?sslrootcert=[^&]*//')
    url="$url&sslrootcert=system"
  fi
  printf '%s' "$url"
}

# One line of numbers that a person can compare with the site.
REPORT_SQL="SELECT (SELECT count(DISTINCT owner_id) FROM accounts WHERE owner_type = 'user') || ' users, '
  || (SELECT count(*) FROM ledger_transactions) || ' ledger transactions, '
  || (SELECT count(*) FROM withdrawals) || ' withdrawals, last ledger entry '
  || coalesce((SELECT to_char(max(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC' FROM ledger_transactions), 'none')"

# Both must be 0: every asset sums to zero, and every balance equals the sum of its entries.
CHECK_SQL="SELECT (SELECT count(*) FROM ledger_unbalanced_assets) + (SELECT count(*) FROM ledger_balance_drift)"
