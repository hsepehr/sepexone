#!/usr/bin/env bash
# One-time setup for virtual cards. Run in Google Cloud Shell (project sepex-one):
#   bash <(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/ferro-setup.sh)
#
# Asks for the live key of Ferro (nothing shows while you paste it) and saves it in sepex-server-env, which
# App Hosting reads. Safe to run again, also to change the key. It never prints a secret and touches no database.
set -euo pipefail

PROJECT=sepex-one
ENV_SECRET=sepex-server-env

gcloud config set project "$PROJECT" >/dev/null 2>&1
WORK=$(mktemp -d); chmod 700 "$WORK"; trap 'rm -rf "$WORK"' EXIT

read -rsp "Paste the live Ferro key (ferro_live_...) and press Enter: " KEY; echo
KEY=$(printf '%s' "$KEY" | tr -d '[:space:]')
case "$KEY" in
  ferro_live_nwr01fd0s9vc1vrqka9dnk5cq) echo "This is the public example key from Ferro's website. Use your own key. Nothing was changed."; exit 1 ;;
  ferro_live_?*) ;;
  *) echo "A live key starts with ferro_live_. Nothing was changed."; exit 1 ;;
esac
printf '%s' "$KEY" > "$WORK/key"

gcloud secrets versions access latest --secret "$ENV_SECRET" > "$WORK/env.json"
RC=0
python3 -I - "$WORK/env.json" "$WORK/key" <<'PY' || RC=$?
import json, sys
path, key_file = sys.argv[1:3]
key = open(key_file).read()
try:
    env = json.load(open(path))
    assert isinstance(env, dict)
except Exception:
    print("sepex-server-env is not one JSON object. Nothing was changed. Please tell Claude.")
    sys.exit(2)
if env.get("FERRO_API_KEY") == key:
    sys.exit(1)
env["FERRO_API_KEY"] = key
json.dump(env, open(path, "w"))
PY
case $RC in
  0) gcloud secrets versions add "$ENV_SECRET" --data-file="$WORK/env.json" >/dev/null; echo "Saved." ;;
  1) echo "Already set." ;;
  *) exit 1 ;;
esac

echo
echo "The website uses the key from its next rollout: Firebase console -> App Hosting -> sepexone -> Create rollout (branch main)."
echo "Then: Sepex admin -> Virtual cards. Enter the account that receives the money, check the fees, and turn it on."
