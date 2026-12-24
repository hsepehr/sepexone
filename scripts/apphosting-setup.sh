#!/usr/bin/env bash
# One-time setup for Firebase App Hosting. Run in Cloud Shell:  bash scripts/apphosting-setup.sh
# Safe to run again (it adds a new secret version and re-applies the same permissions).
# It never prints a secret value.
set -euo pipefail

PROJECT=sepex-one
RUN_SERVICE=sepex-one
RUN_REGION=us-west2
HOST=sepexone--sepex-one.us-central1.hosted.app
SA="firebase-app-hosting-compute@${PROJECT}.iam.gserviceaccount.com"
SECRET=sepex-server-env

gcloud config set project "$PROJECT" >/dev/null 2>&1
echo "1/4  Copying the Cloud Run settings into Secret Manager ($SECRET)..."
WORK=$(mktemp -d); chmod 700 "$WORK"; trap 'rm -rf "$WORK"' EXIT
gcloud run services describe "$RUN_SERVICE" --region "$RUN_REGION" --format=json > "$WORK/run.json"
# Settings that other setup scripts added to the secret (KYC, hot wallet address) must survive running this again.
gcloud secrets versions access latest --secret "$SECRET" > "$WORK/old.json" 2>/dev/null || echo '{}' > "$WORK/old.json"
python3 - "$WORK/run.json" "$WORK/env.json" "$WORK/old.json" <<'PY'
import json, subprocess, sys
svc = json.load(open(sys.argv[1]))
env = svc["spec"]["template"]["spec"]["containers"][0].get("env", [])
# Never copied: the hot-wallet key belongs only to the signer; the rest are set by App Hosting itself.
skip = {"HOT_WALLET_MNEMONIC", "PORT", "K_SERVICE", "K_REVISION", "K_CONFIGURATION", "NODE_ENV"}
out = {}
for e in env:
    name = e.get("name", "")
    if not name or name in skip:
        continue
    if "value" in e:
        out[name] = e["value"]
        continue
    ref = (e.get("valueFrom") or {}).get("secretKeyRef")
    if ref:
        secret = ref["name"].split("/")[-1]
        version = ref.get("key") or "latest"
        out[name] = subprocess.run(
            ["gcloud", "secrets", "versions", "access", version, "--secret", secret],
            check=True, capture_output=True, text=True).stdout
try:
    old = json.load(open(sys.argv[3]))
except ValueError:
    old = {}
kept = {k: v for k, v in old.items() if k not in out and k not in skip} if isinstance(old, dict) else {}
json.dump({**kept, **out}, open(sys.argv[2], "w"))
if kept:
    print("     kept: " + ", ".join(sorted(kept)))
print("     copied: " + ", ".join(sorted(out)))
PY
if gcloud secrets describe "$SECRET" >/dev/null 2>&1; then
  gcloud secrets versions add "$SECRET" --data-file="$WORK/env.json" >/dev/null
else
  gcloud secrets create "$SECRET" --replication-policy=automatic --data-file="$WORK/env.json" >/dev/null
fi

echo "2/4  Giving App Hosting access to the secrets..."
for s in "$SECRET" $(gcloud secrets list --format='value(name)' | grep -E '^(sepex-database-url|telegram-bot-token|cron-secret)$' || true); do
  for role in roles/secretmanager.secretAccessor roles/secretmanager.viewer; do
    gcloud secrets add-iam-policy-binding "$s" --member="serviceAccount:$SA" --role="$role" --condition=None >/dev/null
  done
done

echo "3/4  Firestore access and Telegram login signing for App Hosting..."
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role=roles/datastore.user --condition=None >/dev/null
gcloud iam service-accounts add-iam-policy-binding "$SA" --member="serviceAccount:$SA" --role=roles/iam.serviceAccountTokenCreator >/dev/null
# App Hosting runs on a Cloud Run service; make sure the account it REALLY runs as may sign as $SA.
RUNTIME_SA=$(gcloud run services describe sepexone --region us-central1 --format='value(spec.template.spec.serviceAccountName)' 2>/dev/null || true)
if [ -z "$RUNTIME_SA" ]; then
  RUNTIME_SA="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')-compute@developer.gserviceaccount.com"
fi
echo "     App Hosting runs as: $RUNTIME_SA"
if [ "$RUNTIME_SA" != "$SA" ]; then
  gcloud iam service-accounts add-iam-policy-binding "$SA" --member="serviceAccount:$RUNTIME_SA" --role=roles/iam.serviceAccountTokenCreator >/dev/null
  # The server falls back to signing as itself, so it also needs Token Creator on its own account.
  gcloud iam service-accounts add-iam-policy-binding "$RUNTIME_SA" --member="serviceAccount:$RUNTIME_SA" --role=roles/iam.serviceAccountTokenCreator >/dev/null
  gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$RUNTIME_SA" --role=roles/datastore.user --condition=None >/dev/null
fi
# Telegram login: token signing goes through the IAM Credentials API, and the Firebase Auth admin role
# lets the server store the Telegram name and photo on the user record.
gcloud services enable iamcredentials.googleapis.com >/dev/null
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role=roles/firebaseauth.admin --condition=None >/dev/null

echo "4/4  Allowing Google sign-in on $HOST..."
TOKEN=$(gcloud auth print-access-token)
API="https://identitytoolkit.googleapis.com/admin/v2/projects/$PROJECT/config"
curl -sf -H "Authorization: Bearer $TOKEN" -H "x-goog-user-project: $PROJECT" "$API" > "$WORK/auth.json"
python3 - "$WORK/auth.json" "$HOST" "$WORK/patch.json" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1])); host = sys.argv[2]
domains = cfg.get("authorizedDomains", [])
if host not in domains:
    domains.append(host)
json.dump({"authorizedDomains": domains}, open(sys.argv[3], "w"))
PY
curl -sf -X PATCH -H "Authorization: Bearer $TOKEN" -H "x-goog-user-project: $PROJECT" \
  -H "Content-Type: application/json" --data @"$WORK/patch.json" "$API?updateMask=authorizedDomains" >/dev/null

echo
echo "Done. Now start a new rollout: Firebase console -> App Hosting -> sepexone -> Create rollout (branch main)."
