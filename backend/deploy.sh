#!/usr/bin/env bash
# Deploy the GPU photo reader to Modal. Only that runs on Modal; the API runs on your own server.
#
#   ./deploy.sh
#
# Modal gets exactly one secret, "terucon-gpu", built from an ALLOWLIST of keys in .env (HF_TOKEN and the
# perception model switches). Nothing else from .env is sent: not the Vertex AI service account, not
# MONGO_URI, BFL_API_KEY, SIGNING_KEY, ADMIN_TOKEN or anything added later.
# GPU_TYPE is read from the same file (a value set in your shell wins); it is a deploy option, not a secret.
set -euo pipefail
cd "$(dirname "$0")"

command -v modal >/dev/null 2>&1 || { echo "Install the Modal CLI first:  pip install modal && modal setup"; exit 1; }

# Keep in sync with GPU_SECRET_KEYS in terucon_backend.py.
ALLOW="HF_TOKEN ENABLE_SAM ENABLE_DA3 ENABLE_MARIGOLD ONEFORMER_MODEL SAM_MODEL MOGE_MODEL DA3_MODEL MARIGOLD_MODEL"

envfile=""
for f in .env terucon.env; do
  if [ -f "$f" ]; then envfile="$f"; break; fi
done

if [ -n "$envfile" ]; then
  tmp="$(mktemp)"
  trap 'rm -f "$tmp"' EXIT
  for k in $ALLOW; do
    grep -E "^$k=.+" "$envfile" | tail -1 >> "$tmp" || true
  done
  if [ -z "${GPU_TYPE:-}" ]; then
    v="$(grep -E '^GPU_TYPE=.+' "$envfile" | tail -1 | cut -d= -f2- || true)"
    [ -z "$v" ] || export GPU_TYPE="$v"
  fi
  grep -q '^HF_TOKEN=' "$tmp" || echo "Note: HF_TOKEN is not set in $envfile: the gated SAM 3 weights will not load (the other models still do)."
  if [ -s "$tmp" ]; then
    echo "Creating Modal secret 'terucon-gpu' with: $(cut -d= -f1 "$tmp" | tr '\n' ' ')"
    modal secret create terucon-gpu --from-dotenv "$tmp" --force
  else
    # Modal needs the secret to exist even when it is empty of settings.
    echo "Creating Modal secret 'terucon-gpu' (no GPU settings in $envfile; defaults apply)"
    modal secret create terucon-gpu TERUCON_GPU=1 --force
  fi
else
  echo "No .env or terucon.env here: using the existing Modal secret 'terucon-gpu'."
fi

echo "Deploying the GPU photo reader (GPU_TYPE=${GPU_TYPE:-L40S})…"
modal deploy terucon_backend.py
echo
echo "Next:"
echo "  1. Copy the URL Modal printed for Perception.web into .env as PERCEPTION_URL."
echo "  2. If you have no proxy token yet:  modal workspace proxy-tokens create"
echo "     and put its wk-… / ws-… values in .env as MODAL_PROXY_TOKEN_ID / MODAL_PROXY_TOKEN_SECRET."
echo "  3. On your server:  cd ../server && npm start   (then open http://localhost:8000; only the GPU class runs on Modal)"
