#!/usr/bin/env bash
# Hot wallet for automatic withdrawals. Run in Google Cloud Shell (project sepex-one):
#   bash <(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/hot-wallet-setup.sh) [ADMIN_TELEGRAM_CHAT_ID]
#
# 1. Creates a NEW TON wallet (V5R1, 24 words) right here and stores the 24 words directly in
#    Secret Manager (secret hot-wallet-mnemonic). The words are never printed or saved anywhere else.
#    If that secret already exists, it is reused and nothing new is created.
# 2. Creates a service account that is the ONLY reader of that secret.
# 3. Deploys the signer as its own Cloud Run service (sepex-signer, exactly one instance).
# 4. Adds the wallet ADDRESS (not the key) to sepex-server-env so the website knows it.
# Safe to run again. Payouts stay OFF until the admin presses "Turn on payouts" in the admin panel.
set -euo pipefail

PROJECT=sepex-one
REGION=us-west2
SERVICE=sepex-signer
SECRET=hot-wallet-mnemonic
SA_NAME=sepex-signer
SA="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
REPO=https://github.com/hsepehr/sepexone.git
CHAT_ID="${1:-}"

gcloud config set project "$PROJECT" >/dev/null 2>&1
WORK=$(mktemp -d); chmod 700 "$WORK"; trap 'rm -rf "$WORK"' EXIT

echo "1/5  Getting the code..."
git clone -q --depth 1 "$REPO" "$WORK/src"
# Only the three TON libraries, in a folder of their own, to make the wallet locally.
mkdir "$WORK/w"
(cd "$WORK/w" && npm init -y >/dev/null && npm install --no-audit --no-fund --silent --ignore-scripts \
  @ton/crypto@^3.3.0 @ton/ton@^16.3.0 @ton/core@^0.63.1 >/dev/null)

# Prints only the ADDRESS for the 24 words given on stdin (or creates new words into $1).
cat > "$WORK/w/wallet.mjs" <<'JS'
import fs from 'node:fs';
import { mnemonicNew, mnemonicToPrivateKey } from '@ton/crypto';
import { WalletContractV5R1 } from '@ton/ton';
const out = process.argv[2];
let words;
if (out) {
  words = await mnemonicNew(24);
  fs.writeFileSync(out, words.join(' '), { mode: 0o600 });
} else {
  words = fs.readFileSync(0, 'utf8').trim().split(/\s+/);
}
const kp = await mnemonicToPrivateKey(words);
const w = WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey });
console.log(w.address.toString({ bounceable: false }));
JS

echo "2/5  Hot wallet key in Secret Manager ($SECRET)..."
if gcloud secrets describe "$SECRET" >/dev/null 2>&1; then
  echo "     secret already exists: reusing it (no new wallet)."
  ADDRESS=$(gcloud secrets versions access latest --secret "$SECRET" | (cd "$WORK/w" && node wallet.mjs))
else
  ADDRESS=$(cd "$WORK/w" && node wallet.mjs "$WORK/m.txt")
  gcloud secrets create "$SECRET" --replication-policy=automatic --data-file="$WORK/m.txt" >/dev/null
  shred -u "$WORK/m.txt" 2>/dev/null || rm -f "$WORK/m.txt"
  echo "     new wallet created; the 24 words are only in Secret Manager."
fi

echo "3/5  Service account $SA_NAME (the only reader of the key)..."
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 \
  || gcloud iam service-accounts create "$SA_NAME" --display-name="Sepex withdrawal signer" >/dev/null
SECRETS="DATABASE_URL=sepex-database-url:latest,HOT_WALLET_MNEMONIC=${SECRET}:latest"
for s in "$SECRET" sepex-database-url telegram-bot-token toncenter-key; do
  gcloud secrets describe "$s" >/dev/null 2>&1 || continue
  gcloud secrets add-iam-policy-binding "$s" --member="serviceAccount:$SA" \
    --role=roles/secretmanager.secretAccessor --condition=None >/dev/null
  case "$s" in
    telegram-bot-token) SECRETS="$SECRETS,TELEGRAM_BOT_TOKEN=telegram-bot-token:latest" ;;
    toncenter-key) SECRETS="$SECRETS,TONCENTER_API_KEY=toncenter-key:latest" ;;
  esac
done

echo "4/5  Deploying $SERVICE on Cloud Run (a few minutes)..."
ENVS="HOT_WALLET_ADDRESS=$ADDRESS"
[ -n "$CHAT_ID" ] && ENVS="$ENVS,ADMIN_TELEGRAM_CHAT_ID=$CHAT_ID"
gcloud run deploy "$SERVICE" --source "$WORK/src" --region="$REGION" --quiet \
  --service-account="$SA" --no-allow-unauthenticated \
  --min-instances=1 --max-instances=1 --no-cpu-throttling --memory=512Mi \
  --command=node --args=server/payments/signerMain.ts \
  --set-build-env-vars=GOOGLE_NODE_RUN_SCRIPTS= \
  --update-env-vars="$ENVS" \
  --update-secrets="$SECRETS" >/dev/null

echo "5/5  Telling the website the hot wallet ADDRESS (sepex-server-env)..."
if gcloud secrets describe sepex-server-env >/dev/null 2>&1; then
  gcloud secrets versions access latest --secret sepex-server-env > "$WORK/env.json"
  python3 - "$WORK/env.json" "$ADDRESS" <<'PY'
import json, sys
p, addr = sys.argv[1], sys.argv[2]
env = json.load(open(p))
env["HOT_WALLET_ADDRESS"] = addr
env.pop("HOT_WALLET_MNEMONIC", None)
json.dump(env, open(p, "w"))
PY
  gcloud secrets versions add sepex-server-env --data-file="$WORK/env.json" >/dev/null
fi

echo
echo "Done. Hot wallet address:"
echo "  $ADDRESS"
echo
echo "Next: Firebase console -> App Hosting -> sepexone -> Create rollout (branch main),"
echo "then send a small amount of TON (and jettons) to this address from your COLD wallet,"
echo "and press \"Turn on payouts\" in the admin panel."
