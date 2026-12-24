#!/usr/bin/env bash
# Nightly database backup. Run in Google Cloud Shell (project sepex-one):
#   bash <(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/backup-setup.sh) [ADMIN_TELEGRAM_CHAT_ID]
#
# 1. A private bucket for the copies, in a Google project of its OWN. Firebase gives the website's account wide
#    storage rights in sepex-one (roles/firebase.sdkAdminServiceAgent), enough to unlock and delete a bucket there; in
#    the backup project it has no rights at all. The bill stays on the same billing account.
#    A copy can't be changed or deleted for its first 30 days. Daily copies are removed after 35 days, the first copy
#    of each month after 400 days. The first bucket (sepex-one-db-backups, in sepex-one) is no longer used; its copies
#    are removed by its own 35-day rule.
# 2. A service account that can only ADD files to that bucket and read the database address. The website's account
#    gets nothing here, so someone who breaks into the website or the database can't reach the copies.
# 3. The Cloud Run job sepex-backup (Dockerfile.backup) and a nightly Cloud Scheduler trigger.
# 4. Daily Firestore backups (accounts and staking live there), kept 30 days by Google.
# 5. One backup right now, to prove that everything works.
# Safe to run again. It changes nothing in the website, the signer or the database. Guide: docs/BACKUP.md
set -euo pipefail

PROJECT=sepex-one
REGION=us-central1
JOB=sepex-backup
BACKUP_PROJECT=sepex-backup-603972953698 # the number of sepex-one makes the name unique
BUCKET=$BACKUP_PROJECT
SA="${JOB}@${PROJECT}.iam.gserviceaccount.com"
REPO=https://github.com/hsepehr/sepexone.git
SCHEDULE="2 22 * * *" # 22:02 UTC = 02:32 in Kabul, just after the hourly cron has already woken the database
CHAT_ID="${1:-}"

gcloud config set project "$PROJECT" >/dev/null 2>&1
WORK=$(mktemp -d); chmod 700 "$WORK"; trap 'rm -rf "$WORK"' EXIT
# A new service account takes some seconds before permissions can name it.
retry() { local i; for i in 1 2 3 4 5; do "$@" >/dev/null 2>"$WORK/err" && return 0; sleep 6; done; cat "$WORK/err" >&2; return 1; }

echo "1/5  Private bucket in its own project, $BACKUP_PROJECT..."
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  cloudscheduler.googleapis.com firestore.googleapis.com \
  cloudresourcemanager.googleapis.com cloudbilling.googleapis.com >/dev/null
gcloud projects describe "$BACKUP_PROJECT" >/dev/null 2>&1 \
  || gcloud projects create "$BACKUP_PROJECT" --name="Sepex backup" --quiet >/dev/null
if [ "$(gcloud billing projects describe "$BACKUP_PROJECT" --format='value(billingEnabled)' 2>/dev/null)" != True ]; then
  BILLING=$(gcloud billing projects describe "$PROJECT" --format='value(billingAccountName)')
  gcloud billing projects link "$BACKUP_PROJECT" --billing-account="${BILLING#billingAccounts/}" >/dev/null
fi
retry gcloud services enable storage.googleapis.com --project="$BACKUP_PROJECT"
cat > "$WORK/lifecycle.json" <<'J'
{"rule": [
  {"action": {"type": "Delete"}, "condition": {"age": 35, "matchesPrefix": ["daily/"]}},
  {"action": {"type": "Delete"}, "condition": {"age": 400, "matchesPrefix": ["monthly/"]}}
]}
J
gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 \
  || retry gcloud storage buckets create "gs://$BUCKET" --project="$BACKUP_PROJECT" --location="$REGION" --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update "gs://$BUCKET" --uniform-bucket-level-access --public-access-prevention \
  --retention-period=30d --lifecycle-file="$WORK/lifecycle.json" >/dev/null

echo "2/5  Service account that can only add copies..."
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 \
  || gcloud iam service-accounts create "$JOB" --display-name="Sepex database backup" >/dev/null
retry gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member="serviceAccount:$SA" --role=roles/storage.objectCreator
SECRETS="DATABASE_URL=sepex-database-url:latest"
retry gcloud secrets add-iam-policy-binding sepex-database-url --member="serviceAccount:$SA" \
  --role=roles/secretmanager.secretAccessor --condition=None
if gcloud secrets describe telegram-bot-token >/dev/null 2>&1; then
  retry gcloud secrets add-iam-policy-binding telegram-bot-token --member="serviceAccount:$SA" \
    --role=roles/secretmanager.secretAccessor --condition=None
  SECRETS="$SECRETS,TELEGRAM_BOT_TOKEN=telegram-bot-token:latest"
fi
if [ -z "$CHAT_ID" ]; then # the admin chat the signer or the website already uses
  CHAT_ID=$({ gcloud run services describe sepex-signer --region="$REGION" --format=json 2>/dev/null || true
              gcloud secrets versions access latest --secret sepex-server-env 2>/dev/null || true; } | python3 -c '
import re, sys
m = re.search(r"""ADMIN_TELEGRAM_CHAT_ID["\x27]?\s*(?:,\s*["\x27]value["\x27])?\s*[:=]\s*["\x27]?(-?\d{4,20})""", sys.stdin.read())
print(m.group(1) if m else "")')
fi
[ -n "$CHAT_ID" ] && echo "     Telegram messages go to the admin chat." \
  || echo "     WARNING: no admin chat id found, so there will be NO Telegram messages. Run again with your chat id at the end of the command."

echo "3/5  Building the backup job (a few minutes)..."
git clone -q --depth 1 "$REPO" "$WORK/src"
mkdir "$WORK/image"
cp -r "$WORK/src/backup" "$WORK/image/backup"
cp "$WORK/src/Dockerfile.backup" "$WORK/image/Dockerfile"
AR_REPO=cloud-run-source-deploy
gcloud artifacts repositories describe "$AR_REPO" --location="$REGION" >/dev/null 2>&1 \
  || gcloud artifacts repositories create "$AR_REPO" --repository-format=docker --location="$REGION" >/dev/null
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/${AR_REPO}/${JOB}:$(git -C "$WORK/src" rev-parse --short HEAD)-$(date +%Y%m%d%H%M%S)"
gcloud builds submit "$WORK/image" --tag "$IMAGE" --quiet >/dev/null
gcloud run jobs deploy "$JOB" --image "$IMAGE" --region="$REGION" --service-account="$SA" --quiet \
  --cpu=1 --memory=1Gi --max-retries=0 --task-timeout=30m \
  --set-env-vars="BACKUP_BUCKET=$BUCKET,ADMIN_TELEGRAM_CHAT_ID=$CHAT_ID" --set-secrets="$SECRETS" >/dev/null

echo "4/5  Every night, and Firestore every day..."
retry gcloud run jobs add-iam-policy-binding "$JOB" --region="$REGION" --member="serviceAccount:$SA" --role=roles/run.invoker
VERB=create
gcloud scheduler jobs describe "$JOB" --location="$REGION" >/dev/null 2>&1 && VERB=update
retry gcloud scheduler jobs "$VERB" http "$JOB" --location="$REGION" --schedule="$SCHEDULE" --time-zone=Etc/UTC \
  --uri="https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/jobs/${JOB}:run" \
  --http-method=POST --oauth-service-account-email="$SA"
FIRESTORE_DB=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1])).get("firestoreDatabaseId") or "(default)")' "$WORK/src/firebase-applet-config.json")
if [ -n "$(gcloud firestore backups schedules list --database="$FIRESTORE_DB" --format='value(name)' 2>/dev/null)" ]; then
  echo "     Firestore already has a backup schedule: left as it is."
elif gcloud firestore backups schedules create --database="$FIRESTORE_DB" --recurrence=daily --retention=30d >/dev/null 2>"$WORK/err"; then
  echo "     Firestore: daily backup, kept 30 days."
else
  echo "     WARNING: the Firestore backup schedule could not be made: $(tail -1 "$WORK/err")"
fi

# Proof that only the owner is in the backup project: any other name here could reach the copies.
OTHERS=$(gcloud projects get-iam-policy "$BACKUP_PROJECT" --flatten='bindings[].members' \
  --format='value(bindings.role,bindings.members)' | grep -vE '^roles/owner[[:space:]]+user:' || true)
if [ -n "$OTHERS" ]; then
  echo "     NOTE for Claude: accounts in $BACKUP_PROJECT besides its owner:"
  printf '%s\n' "$OTHERS" | sed 's/^/       /'
else
  echo "     Checked: only the owner's account is in $BACKUP_PROJECT."
fi

echo "5/5  First backup now (about a minute)..."
if gcloud run jobs execute "$JOB" --region="$REGION" --wait --quiet >/dev/null 2>"$WORK/err"; then
  echo "     OK. Copies in the bucket:"
  gcloud storage ls -l "gs://$BUCKET/**" | sed 's/^/     /'
  echo
  echo "Done. Every night at 02:32 (Kabul) a new copy is made and tested. How to restore: docs/BACKUP.md"
else
  tail -5 "$WORK/err"
  echo
  echo "The first backup FAILED. The last lines of its log:"
  gcloud logging read "resource.type=cloud_run_job AND resource.labels.job_name=$JOB" --limit=20 --freshness=1h \
    --order=desc --format='value(textPayload)' | tac
  echo "Please send these lines to Claude."
  exit 1
fi
