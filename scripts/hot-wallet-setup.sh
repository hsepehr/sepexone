#!/usr/bin/env bash
# Hot wallet for automatic withdrawals. Run in Google Cloud Shell (project sepex-one):
#   bash <(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/hot-wallet-setup.sh) [ADMIN_TELEGRAM_CHAT_ID]
#
# 1. Creates a NEW TON wallet (V5R1, 24 words) right here and stores the 24 words directly in
#    Secret Manager (secret hot-wallet-mnemonic). The words are never printed or saved anywhere else.
#    If that secret already exists, it is reused and nothing new is created.
#    The same for BNB Smart Chain (BSC/BEP20): a NEW EVM key in secret bsc-hot-wallet-key (reused if it exists).
# 2. Creates a service account that is the ONLY reader of those secrets.
# 3. Builds the signer from Dockerfile.signer and deploys it as its own Cloud Run service (sepex-signer, in
#    us-central1 like the website). It SLEEPS at zero cost (min-instances 0, CPU only during a request) and
#    runs one pass each time the website wakes it: after an approval, from the admin "Run now" button, and from
#    /api/cron/payments-tick (cron-job.org, hourly) only when a payout is waiting. An older always-on
#    sepex-signer in us-west2 is deleted. It never touches the website services.
# 4. Gives the wallet ADDRESS (not the key) and the signer URL to the website (sepex-server-env, read by App Hosting),
#    and lets the website account wake the signer (roles/run.invoker; a wake only makes it look sooner).
# Safe to run again. Payouts stay OFF until the admin presses "Turn on payouts" in the admin panel.
set -euo pipefail

PROJECT=sepex-one
REGION=us-central1
OLD_REGION=us-west2 # the always-on signer used to run here
SERVICE=sepex-signer
SECRET=hot-wallet-mnemonic
BSC_SECRET=bsc-hot-wallet-key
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
  @ton/crypto@^3.3.0 @ton/ton@^16.3.0 @ton/core@^0.63.1 viem@2.58.8 >/dev/null)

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

# Same for the BSC key: prints only the ADDRESS (lowercase) for the key on stdin, or creates a new key into $1.
cat > "$WORK/w/bsc.mjs" <<'JS'
import fs from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
const out = process.argv[2];
let key;
if (out) {
  key = generatePrivateKey();
  fs.writeFileSync(out, key, { mode: 0o600 });
} else {
  key = fs.readFileSync(0, 'utf8').trim();
  if (!key.startsWith('0x')) key = `0x${key}`;
}
console.log(privateKeyToAccount(key).address.toLowerCase());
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
echo "     BSC (BEP20) hot wallet key in Secret Manager ($BSC_SECRET)..."
if gcloud secrets describe "$BSC_SECRET" >/dev/null 2>&1; then
  echo "     secret already exists: reusing it (no new BSC wallet)."
  BSC_ADDRESS=$(gcloud secrets versions access latest --secret "$BSC_SECRET" | (cd "$WORK/w" && node bsc.mjs))
else
  BSC_ADDRESS=$(cd "$WORK/w" && node bsc.mjs "$WORK/k.txt")
  gcloud secrets create "$BSC_SECRET" --replication-policy=automatic --data-file="$WORK/k.txt" >/dev/null
  shred -u "$WORK/k.txt" 2>/dev/null || rm -f "$WORK/k.txt"
  echo "     new BSC wallet created; its key is only in Secret Manager."
fi

echo "3/5  Service account $SA_NAME (the only reader of the key)..."
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 \
  || gcloud iam service-accounts create "$SA_NAME" --display-name="Sepex withdrawal signer" >/dev/null
SECRETS="DATABASE_URL=sepex-database-url:latest,HOT_WALLET_MNEMONIC=${SECRET}:latest,BSC_HOT_WALLET_KEY=${BSC_SECRET}:latest"
for s in "$SECRET" "$BSC_SECRET" sepex-database-url telegram-bot-token toncenter-key; do
  gcloud secrets describe "$s" >/dev/null 2>&1 || continue
  gcloud secrets add-iam-policy-binding "$s" --member="serviceAccount:$SA" \
    --role=roles/secretmanager.secretAccessor --condition=None >/dev/null
  case "$s" in
    telegram-bot-token) SECRETS="$SECRETS,TELEGRAM_BOT_TOKEN=telegram-bot-token:latest" ;;
    toncenter-key) SECRETS="$SECRETS,TONCENTER_API_KEY=toncenter-key:latest" ;;
  esac
done

echo "4/5  Building and deploying $SERVICE on Cloud Run (a few minutes)..."
# Dockerfile.signer from the repository (Node 22, runs server/payments/signerMain.ts).
# gcloud builds submit --tag only reads a file named "Dockerfile", so it is copied in the temp clone.
VERSION=$(git -C "$WORK/src" rev-parse --short HEAD)
cp "$WORK/src/Dockerfile.signer" "$WORK/src/Dockerfile"
printf 'node_modules\ndist\n.git\n' > "$WORK/src/.dockerignore"
AR_REPO=cloud-run-source-deploy
gcloud services enable artifactregistry.googleapis.com cloudbuild.googleapis.com run.googleapis.com >/dev/null
gcloud artifacts repositories describe "$AR_REPO" --location="$REGION" >/dev/null 2>&1 \
  || gcloud artifacts repositories create "$AR_REPO" --repository-format=docker --location="$REGION" >/dev/null
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/${AR_REPO}/${SERVICE}:${VERSION}-$(date +%Y%m%d%H%M%S)"
gcloud builds submit "$WORK/src" --tag "$IMAGE" --quiet >/dev/null

# On demand: no loop, no market-maker bot; SIGNER_INTERVAL_MS only tells the admin panel how often cron wakes it.
# The signer's own address (Cloud Run's fixed https://SERVICE-PROJECT_NUMBER.REGION.run.app form). The signer writes it
# into its heartbeat, and the website wakes it there, so a stale SIGNER_URL in the website settings cannot break waking.
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
SELF_URL="https://${SERVICE}-${PROJECT_NUMBER}.${REGION}.run.app"
ENVS="HOT_WALLET_ADDRESS=$ADDRESS,BSC_HOT_WALLET_ADDRESS=$BSC_ADDRESS,SIGNER_VERSION=$VERSION,SIGNER_ON_DEMAND=1,MARKET_MAKER=off,SIGNER_INTERVAL_MS=3600000,SIGNER_SELF_URL=$SELF_URL"
# The signer also scans the deposit address (so no frequent payments-tick cron is needed and the database can
# sleep between passes). The address is public; it is read from the website settings (sepex-server-env).
DEPOSIT=""
if gcloud secrets describe sepex-server-env >/dev/null 2>&1; then
  DEPOSIT=$(gcloud secrets versions access latest --secret sepex-server-env 2>/dev/null | python3 -c '
import re, sys
m = re.search(r"""["\x27]?DEPOSIT_TON_ADDRESS["\x27]?\s*[:=]\s*["\x27]?([A-Za-z0-9_:+/=-]{40,80})""", sys.stdin.read())
print(m.group(1) if m else "")' || true)
fi
if [ -n "$DEPOSIT" ]; then
  ENVS="$ENVS,DEPOSIT_TON_ADDRESS=$DEPOSIT"
  echo "     deposit address found: the signer scans deposits every pass."
else
  echo "     DEPOSIT_TON_ADDRESS not found in sepex-server-env: keep the payments-tick cron for deposits."
fi
[ -n "$CHAT_ID" ] && ENVS="$ENVS,ADMIN_TELEGRAM_CHAT_ID=$CHAT_ID"
# --command= / --args= clear any start command set by an earlier manual deploy, so the image's CMD runs.
gcloud run deploy "$SERVICE" --image "$IMAGE" --region="$REGION" --quiet \
  --command= --args= \
  --service-account="$SA" --no-allow-unauthenticated \
  --min-instances=0 --max-instances=1 --cpu-throttling --cpu-boost --memory=512Mi --timeout=300 --concurrency=10 \
  --update-env-vars="$ENVS" \
  --update-secrets="$SECRETS" \
  --revision-suffix="v${VERSION}-$(date +%H%M%S)"
# Send all traffic to the revision just built (an earlier manual deploy may have pinned an old one).
gcloud run services update-traffic "$SERVICE" --region="$REGION" --to-latest --quiet >/dev/null
# The old always-on signer (us-west2) billed around the clock: remove it. The keys stay in Secret Manager.
if gcloud run services describe "$SERVICE" --region="$OLD_REGION" >/dev/null 2>&1; then
  gcloud run services delete "$SERVICE" --region="$OLD_REGION" --quiet >/dev/null
  echo "     deleted the old always-on $SERVICE in $OLD_REGION."
fi
echo "     now serving: $(gcloud run services describe "$SERVICE" --region="$REGION" \
  --format='value(status.traffic[0].revisionName)') (version $VERSION)"

# The website may only WAKE the signer (POST /wake: "run your pass now", e.g. right after a withdrawal is
# approved); it can never make the signer pay anything that is not approved in the ledger.
SIGNER_URL=$(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')
WEB_SA=firebase-app-hosting-compute@${PROJECT}.iam.gserviceaccount.com
if gcloud iam service-accounts describe "$WEB_SA" >/dev/null 2>&1; then
  gcloud run services add-iam-policy-binding "$SERVICE" --region="$REGION" \
    --member="serviceAccount:$WEB_SA" --role=roles/run.invoker --quiet >/dev/null
  echo "     the website may wake the signer ($SIGNER_URL)."
else
  SIGNER_URL=""
  echo "     App Hosting account not found: the website cannot wake the signer."
fi

echo "5/5  Telling the website the hot wallet ADDRESSES (not the keys) and the signer URL..."
# App Hosting reads both from sepex-server-env.
if gcloud secrets describe sepex-server-env >/dev/null 2>&1; then
  gcloud secrets versions access latest --secret sepex-server-env > "$WORK/env.json"
  # Adds the address and repairs the secret into ONE JSON object (the website ignores anything else).
  # Accepts JSON objects and KEY=VALUE lines mixed together; never prints a value.
  # Exit: 0 = written, 1 = already correct, 2 = unreadable content (left untouched).
  RC=0
  python3 - "$WORK/env.json" "$ADDRESS" "$SIGNER_URL" "$BSC_ADDRESS" <<'PY' || RC=$?
import json, re, sys
p, addr, signer_url, bsc_addr = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
text = open(p).read()
dec, env, i, json_parts, kv_lines, bad = json.JSONDecoder(), {}, 0, 0, 0, []
while i < len(text):
    if text[i] in " \t\r\n,":
        i += 1
        continue
    if text[i] == "{":
        try:
            obj, i = dec.raw_decode(text, i)
            if isinstance(obj, dict):
                env.update(obj)
                json_parts += 1
            continue
        except ValueError:
            pass
    end = text.find("\n", i)
    end = len(text) if end < 0 else end
    line = text[i:end].strip()
    m = re.match(r"^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$", line)
    if m:
        v = m.group(2).strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        env[m.group(1)] = v
        kv_lines += 1
    elif line:
        bad.append(len(line))
    i = end
if bad and not env:
    print(f"     sepex-server-env could not be read ({len(bad)} unknown line(s)); left as is.")
    sys.exit(2)
clean = json_parts == 1 and kv_lines == 0 and not bad
if clean and env.get("HOT_WALLET_ADDRESS") == addr and "HOT_WALLET_MNEMONIC" not in env \
        and "BSC_HOT_WALLET_KEY" not in env and env.get("BSC_HOT_WALLET_ADDRESS") == bsc_addr \
        and (not signer_url or env.get("SIGNER_URL") == signer_url):
    sys.exit(1)
env["HOT_WALLET_ADDRESS"] = addr
env["BSC_HOT_WALLET_ADDRESS"] = bsc_addr
env.pop("BSC_HOT_WALLET_KEY", None)
if signer_url:
    env["SIGNER_URL"] = signer_url
env.pop("HOT_WALLET_MNEMONIC", None)
json.dump(env, open(p, "w"))
if not clean:
    print(f"     repaired sepex-server-env: {json_parts} JSON object(s) + {kv_lines} NAME=value line(s)"
          f"{f', {len(bad)} unreadable line(s) dropped' if bad else ''} -> one JSON object with {len(env)} settings.")
PY
  if [ "$RC" = 0 ]; then
    gcloud secrets versions add sepex-server-env --data-file="$WORK/env.json" >/dev/null
    echo "     saved; start a new App Hosting rollout so the website reads it."
  elif [ "$RC" = 1 ]; then
    echo "     already up to date."
  fi
fi

echo
echo "Test: waking the signer once (it sleeps otherwise)..."
SIGNER_SELF_URL=$(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')
# Right after a deploy, or with an old Cloud Shell login, Google can refuse the first calls (401/403): this is only
# this test call, the website wakes the signer with its own account. So try again before worrying anyone.
for TRY in 1 2 3 4; do
  CODE=$(curl -s -m 280 -o "$WORK/wake.txt" -w '%{http_code}' -X POST \
    -H "Authorization: Bearer $(gcloud auth print-identity-token 2>/dev/null || true)" "$SIGNER_SELF_URL/wake" || true)
  case "$CODE" in 401|403) [ "$TRY" = 4 ] || sleep 15 ;; *) break ;; esac
done
case "$CODE" in
  200) cat "$WORK/wake.txt" ;;
  401|403) echo "     Google refused this test call ($CODE). The signer is deployed; check it in the admin panel (Refresh)." ;;
  *) echo "     no good answer (HTTP $CODE):"; head -c 500 "$WORK/wake.txt" 2>/dev/null || true ;;
esac
echo

echo
echo "Done. Hot wallet addresses:"
echo "  TON: $ADDRESS"
echo "  BSC: $BSC_ADDRESS"
echo
echo "Next: Firebase console -> App Hosting -> sepexone -> Create rollout (branch main),"
echo "and set up the free hourly cron (docs/SIGNER_ON_DEMAND.md): cron-job.org -> /api/cron/payments-tick."
echo "then send a small amount of TON (and jettons) to the TON address, and BNB (for gas) plus BEP20 tokens"
echo "to the BSC address, from your COLD wallets. Then press \"Turn on payouts\" in the admin panel (TON and BSC separately)."
