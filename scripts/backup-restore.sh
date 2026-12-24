#!/usr/bin/env bash
# Brings the database back from a backup. Run in Google Cloud Shell (project sepex-one):
#   bash <(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/backup-restore.sh)
# Options:  --download          only saves the newest copy to your own computer
#           FILE.sql.gz         uses a copy you uploaded to Cloud Shell, instead of one from the bucket
#
# It restores into a NEW, EMPTY database whose address you paste; the present database is never changed.
# The website uses the restored database only after you type SWITCH at the end. Guide: docs/BACKUP.md
set -euo pipefail

PROJECT=sepex-one
REGION=us-central1
BUCKET=sepex-backup-603972953698 # in the Google project of the same name
REPO=https://github.com/hsepehr/sepexone.git

gcloud config set project "$PROJECT" >/dev/null 2>&1
WORK=$(mktemp -d); chmod 700 "$WORK"; trap 'rm -rf "$WORK"' EXIT
copies() { gcloud storage ls "gs://$BUCKET/**" | grep '\.sql\.gz$' | awk -F/ '{print $NF " " $0}' | sort -r | cut -d' ' -f2; }

if [ "${1:-}" = --download ]; then
  NEWEST=$(copies | grep -v -- -UNTESTED | sed -n 1p || true)
  [ -n "$NEWEST" ] || { echo "There is no copy in the bucket yet."; exit 1; }
  gcloud storage cp "$NEWEST" "$HOME/" >/dev/null
  echo "Saving $(basename "$NEWEST") to your computer: press Download in the window that opens."
  echo "It has all users' data in it: keep it in a private place."
  cloudshell download "$HOME/$(basename "$NEWEST")"
  exit 0
fi

if [ -n "${1:-}" ]; then
  [ -f "$1" ] || { echo "File not found: $1"; exit 1; }
  cp "$1" "$WORK/copy.sql.gz"; NAME=$(basename "$1")
else
  mapfile -t LIST < <(copies)
  [ "${#LIST[@]}" -gt 0 ] || { echo "There is no copy in the bucket."; exit 1; }
  echo "Copies, newest first (the time in the name is UTC; Kabul is 4:30 ahead):"
  for i in "${!LIST[@]}"; do printf '%4d) %s\n' "$((i + 1))" "$(basename "${LIST[$i]}")"; done
  read -rp "Number of the copy to restore (the last one from BEFORE the problem): " N
  [[ "$N" =~ ^[1-9][0-9]*$ ]] && [ "$N" -le "${#LIST[@]}" ] || { echo "Not a number from the list. Nothing was changed."; exit 1; }
  NAME=$(basename "${LIST[$((N - 1))]}")
  gcloud storage cp "${LIST[$((N - 1))]}" "$WORK/copy.sql.gz" >/dev/null
fi

echo
echo "Paste the connection string of the NEW, EMPTY Neon database and press Enter (it is not shown):"
read -rs TARGET_URL; echo
[[ "$TARGET_URL" =~ ^postgres(ql)?://[^[:space:]]+$ ]] || { echo "That is not a postgresql:// address. Nothing was changed."; exit 1; }
export TARGET_URL

echo "Preparing (about a minute)..."
git clone -q --depth 1 "$REPO" "$WORK/src"
docker build -q -f "$WORK/src/Dockerfile.backup" -t sepex-backup "$WORK/src" >/dev/null
echo "Restoring $NAME..."
docker run --rm -i -e TARGET_URL --entrypoint bash sepex-backup /opt/sepex-backup/restore.sh < "$WORK/copy.sql.gz"

echo
echo "The restored database is ready. The website still uses the old one."
read -rp "Type SWITCH to use the restored database, or press Enter to stop here: " ANSWER
[ "$ANSWER" = SWITCH ] || { echo "Stopped. The website was not changed."; exit 0; }
printf '%s' "$TARGET_URL" | gcloud secrets versions add sepex-database-url --data-file=- >/dev/null
# A new revision, so that the signer reads the new address now.
if ! gcloud run services describe sepex-signer --region="$REGION" >/dev/null 2>&1; then
  echo "The payout service sepex-signer does not exist now; scripts/hot-wallet-setup.sh makes it again."
elif ! gcloud run services update sepex-signer --region="$REGION" --quiet \
  --update-secrets=DATABASE_URL=sepex-database-url:latest --update-labels="restored=$(date +%Y%m%d%H%M%S)" >/dev/null; then
  echo "WARNING: sepex-signer could not be updated and may still use the OLD database. Tell Claude before you go on."
fi
echo
echo "Almost done. The website changes over with a new rollout:"
echo "  Firebase console -> App Hosting -> sepexone -> Create rollout (branch main)"
echo "Then follow \"after the restore\" in docs/BACKUP.md BEFORE you turn payouts on again."
