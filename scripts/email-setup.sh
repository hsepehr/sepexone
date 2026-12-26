#!/usr/bin/env bash
# One-time setup for security alerts by email. Run in Google Cloud Shell (project sepex-one):
#   bash <(curl -fsSL https://raw.githubusercontent.com/hsepehr/sepexone/main/scripts/email-setup.sh)
#
# 1. Asks for a Gmail address and its app password (made at https://myaccount.google.com/apppasswords).
# 2. Sends one test email from that address to itself. Nothing is saved if Gmail refuses.
# 3. Tells the website (sepex-server-env, read by App Hosting).
# Safe to run again, for example to change the mailbox. It never prints the password.
set -euo pipefail

PROJECT=sepex-one
ENV_SECRET=sepex-server-env

gcloud config set project "$PROJECT" >/dev/null 2>&1
WORK=$(mktemp -d); chmod 700 "$WORK"; trap 'rm -rf "$WORK"' EXIT

read -rp "Gmail address that sends the alerts: " MAIL_USER </dev/tty
read -rsp "App password (16 letters, stays hidden): " MAIL_PASS </dev/tty
echo
printf '%s' "$MAIL_USER" | tr -d '[:space:]' > "$WORK/user"
printf '%s' "$MAIL_PASS" | tr -d '[:space:]' > "$WORK/pass"
unset MAIL_PASS

echo "1/2  Sending a test email..."
python3 -I - "$WORK/user" "$WORK/pass" <<'PY'
import smtplib, ssl, sys
from email.message import EmailMessage
user, password = (open(p).read() for p in sys.argv[1:3])
if "@" not in user or not password:
    sys.exit("     The address or the password is empty or wrong. Nothing was changed.")
m = EmailMessage()
m["From"], m["To"], m["Subject"] = f"Sepex One <{user}>", user, "Sepex One: test"
m.set_content("ایمیل هشدارهای امنیتی Sepex One کار می‌کند.\n\nSecurity alerts by email work.")
try:
    with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=20, context=ssl.create_default_context()) as s:
        s.login(user, password)
        s.send_message(m)
except smtplib.SMTPAuthenticationError:
    sys.exit("     Gmail refused the address or the app password. Nothing was changed. Use an app password, not the normal password.")
except (OSError, smtplib.SMTPException) as e:
    sys.exit(f"     Could not send ({type(e).__name__}). Nothing was changed. Please tell Claude.")
print(f"     Sent to {user}. Look in the inbox.")
PY

echo "2/2  Telling the website..."
gcloud secrets versions access latest --secret "$ENV_SECRET" > "$WORK/env.json"
RC=0
python3 -I - "$WORK/env.json" "$WORK/user" "$WORK/pass" <<'PY' || RC=$?
import json, sys
path = sys.argv[1]
user, password = (open(p).read() for p in sys.argv[2:4])
try:
    env = json.load(open(path))
    assert isinstance(env, dict)
except Exception:
    print("     sepex-server-env is not one JSON object. Run scripts/hot-wallet-setup.sh first (it repairs it), then this again.")
    sys.exit(2)
new = {"SMTP_USER": user, "SMTP_PASS": password}
if all(env.get(k) == v for k, v in new.items()):
    sys.exit(3)
env.update(new)
json.dump(env, open(path, "w"))
PY
case $RC in
  0) gcloud secrets versions add "$ENV_SECRET" --data-file="$WORK/env.json" >/dev/null; echo "     Saved." ;;
  3) echo "     Already set." ;;
  *) exit 1 ;;
esac

echo
echo "Done. The website uses it from its next rollout:"
echo "Firebase console -> App Hosting -> sepexone -> Create rollout (branch main)."
