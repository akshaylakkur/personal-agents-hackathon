#!/usr/bin/env bash
# Run the agent inside a smol machine (microVM).
#   ./smol/run.sh loop 3                 # three one-minute search cycles
#   ./smol/run.sh chore <chore-id>       # one browser chore (apply flow)
#   ./smol/run.sh shell                  # look around inside the machine
#   ./smol/run.sh rm                     # delete the machine
#
# What the machine gets, and what it doesn't:
# - API keys never enter it. smol hands the guest a placeholder and swaps in the real value only on
#   HTTPS requests to the matching host (--credential). A prompt-injected agent can't leak a key it never had.
# - Egress is allowlisted (--allow-host) to Notte, the model, traceroot and npm. Everything else is refused,
#   including linkedin.com: the agent reaches the web only through its Notte browser.
# - The repo is mounted read-only and copied in. .env stays on the host.
# - .data is shared with the host, so the dashboard on your laptop shows the run live and your approvals reach it.
# The machine is created once and reused, so later runs start in a couple of seconds.
set -euo pipefail
cd "$(dirname "$0")/.."
SMOL="${SMOL:-$(command -v smol || echo "$HOME/.local/bin/smol")}"
NAME="${SMOL_MACHINE:-groundwork-agent}"
CMD="${1:-loop}"; shift || true
[ -f .env ] && { set -a; . ./.env; set +a; }
mkdir -p .data

if [ "$CMD" = "rm" ]; then exec "$SMOL" machine rm --local -n "$NAME" -y; fi

host_of() { echo "$1" | sed -E 's#^[a-z]+://([^/:]+).*#\1#'; }

if ! "$SMOL" machine ls --local 2>/dev/null | grep -q "$NAME"; then
  creds=(--credential "NOTTE=NOTTE_API_KEY@api.notte.cc")
  hosts=(registry.npmjs.org api.notte.cc)
  [ -n "${OPENAI_API_KEY:-}" ] && { creds+=(--credential "OPENAI=OPENAI_API_KEY@api.openai.com"); hosts+=(api.openai.com); }
  [ -n "${ANTHROPIC_API_KEY:-}" ] && { creds+=(--credential "ANTHROPIC=ANTHROPIC_API_KEY@api.anthropic.com"); hosts+=(api.anthropic.com); }
  if [ -n "${TRACEROOT_API_KEY:-}" ]; then
    h=$(host_of "${TRACEROOT_HOST_URL:-https://app.traceroot.ai}"); hosts+=("$h")
    creds+=(--credential "TRACEROOT=TRACEROOT_API_KEY@$h")
  fi
  [ -n "${PHOTON_API_KEY:-}" ] && { creds+=(--credential "PHOTON=PHOTON_API_KEY@api.photon.codes"); hosts+=(api.photon.codes); }
  allow=(); for h in "${hosts[@]}"; do allow+=(--allow-host "$h"); done
  echo ">> creating smol machine $NAME (egress: ${hosts[*]})"
  "$SMOL" machine create --local -n "$NAME" -I node:24-alpine --net "${allow[@]}" "${creds[@]}" \
    -v "$PWD:/src:ro" -v "$PWD/.data:/data" >/dev/null
fi
"$SMOL" machine start --local -n "$NAME" >/dev/null 2>&1 || true

# Non-secret settings pass through as plain env vars.
envs=(-e DATA_DIR=/data -e NOTTE_SDK_DISABLE_VERSION_CHECK=1 -e RUN_WHERE="a smol machine")
for v in LLM_PROVIDER LLM_MODEL DRAFT_MODEL JUDGE_MODEL PROFILE_DIR LIVE_SUBMIT SANDBOX_URL SEARCH_BUDGET_MS APPROVAL_TIMEOUT_SEC RESUME_MODE \
         APP_URL TRACEROOT_HOST_URL TRACEROOT_GIT_REPO TRACEROOT_GIT_REF PHOTON_PROJECT_ID PHOTON_SPACE_ID \
         NOTTE_VIEWPORT_WIDTH NOTTE_VIEWPORT_HEIGHT; do
  [ -n "${!v:-}" ] && envs+=(-e "$v=${!v}")
done

case "$CMD" in
  loop)  RUN="npx tsx scripts/loop.ts $*" ;;
  chore) RUN="npx tsx scripts/chore.ts $*" ;;
  shell) RUN="sh" ;;
  *)     RUN="$CMD $*" ;;
esac
tty=(); [ -t 0 ] && tty=(-it)

# The placeholder keys and smol's CA bundle live in the machine's init environment; bring them into this shell.
exec "$SMOL" machine exec --local -n "$NAME" ${tty[@]+"${tty[@]}"} "${envs[@]}" -- sh -c "
  eval \"\$(tr '\\0' '\\n' </proc/1/environ | grep -E '^([A-Z_]*API_KEY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE)=' | sed 's/^/export /')\"
  mkdir -p /app && cd /src && tar --exclude=./node_modules --exclude=./.next --exclude=./.data --exclude='./.env*' --exclude=./reference --exclude=./.git --exclude=./imessage-agent -cf - . | tar -xf - -C /app
  cd /app
  if ! cmp -s package-lock.json /app/.installed-lock 2>/dev/null; then npm ci --no-audit --no-fund --loglevel=error && cp package-lock.json /app/.installed-lock; fi
  $RUN"
