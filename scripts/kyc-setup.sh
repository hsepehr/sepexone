#!/usr/bin/env bash
# One-time setup for identity documents (KYC). Run in Google Cloud Shell (project sepex-one):
#   bash <(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/kyc-setup.sh)
#
# 1. A private bucket for the encrypted documents. It refuses public access, whatever anyone sets on a file.
# 2. The encryption key, in Secret Manager. Made once and never replaced: without it no document can be opened again.
# 3. Tells the website the bucket and the key (sepex-server-env, read by App Hosting).
# Safe to run again. It never prints a secret value and touches no database.
set -euo pipefail

PROJECT=sepex-one
REGION=us-central1
KEY_SECRET=sepex-kyc-file-key
ENV_SECRET=sepex-server-env
SA="firebase-app-hosting-compute@${PROJECT}.iam.gserviceaccount.com"

gcloud config set project "$PROJECT" >/dev/null 2>&1
WORK=$(mktemp -d); chmod 700 "$WORK"; trap 'rm -rf "$WORK"' EXIT
BUCKET="${PROJECT}-kyc-$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"

echo "1/3  Private bucket $BUCKET..."
gcloud services enable storage.googleapis.com secretmanager.googleapis.com >/dev/null
if ! gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://$BUCKET" --project="$PROJECT" --location="$REGION" \
    --uniform-bucket-level-access --public-access-prevention >/dev/null
fi
gcloud storage buckets update "gs://$BUCKET" --uniform-bucket-level-access --public-access-prevention >/dev/null
RUNTIME_SA=$(gcloud run services describe sepexone --region "$REGION" --format='value(spec.template.spec.serviceAccountName)' 2>/dev/null || true)
for account in $(printf '%s\n' "$SA" "$RUNTIME_SA" | sort -u); do
  gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member="serviceAccount:$account" --role=roles/storage.objectUser >/dev/null
done

echo "2/3  Encryption key..."
if gcloud secrets versions access latest --secret "$KEY_SECRET" > "$WORK/key" 2>/dev/null && [ -s "$WORK/key" ]; then
  echo "     The key already exists: kept."
elif gcloud secrets describe "$KEY_SECRET" >/dev/null 2>&1; then
  echo "     The secret $KEY_SECRET exists but could not be read. Nothing was changed. Please tell Claude."
  exit 1
else
  openssl rand -hex 32 | tr -d '\n' > "$WORK/key"
  gcloud secrets create "$KEY_SECRET" --replication-policy=automatic --data-file="$WORK/key" >/dev/null
fi

echo "3/3  Telling the website..."
gcloud secrets versions access latest --secret "$ENV_SECRET" > "$WORK/env.json"
RC=0
python3 -I - "$WORK/env.json" "$WORK/key" "$BUCKET" <<'PY' || RC=$?
import json, os, sys
path, key_file, bucket = sys.argv[1:4]
key = open(key_file).read().strip()
if len(key) != 64:
    print("     The key has an unexpected form. Nothing was changed. Please tell Claude.")
    sys.exit(2)
try:
    env = json.load(open(path))
    assert isinstance(env, dict)
except Exception:
    print("     sepex-server-env is not one JSON object. Run scripts/hot-wallet-setup.sh first (it repairs it), then this again.")
    sys.exit(2)
if env.get("KYC_FILE_KEY") == key and env.get("KYC_BUCKET") == bucket:
    sys.exit(1)
env["KYC_FILE_KEY"], env["KYC_BUCKET"] = key, bucket
json.dump(env, open(path, "w"))
PY
case $RC in
  0) gcloud secrets versions add "$ENV_SECRET" --data-file="$WORK/env.json" >/dev/null; echo "     Saved." ;;
  1) echo "     Already set." ;;
  *) exit 1 ;;
esac

echo
echo "Done. The website uses it from its next rollout: merging the KYC pull request starts one."
echo "If it is already merged: Firebase console -> App Hosting -> sepexone -> Create rollout (branch main)."
