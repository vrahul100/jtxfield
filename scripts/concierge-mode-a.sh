#!/usr/bin/env bash
# Mode A (no Twilio) shell helpers for testing the Ambient Concierge harness.
# Usage (must be sourced so variables & functions stay in your current shell):
#   source scripts/concierge-mode-a.sh

if [ -n "${BASH_SOURCE[0]:-}" ] && [ "${BASH_SOURCE[0]}" = "$0" ]; then
  echo "Run with 'source' so helpers persist in your shell:"
  echo "  source scripts/concierge-mode-a.sh"
  exit 1
fi

export HARNESS_BASE_URL="${HARNESS_BASE_URL:-http://localhost:3000}"
export CRON_SECRET="${CRON_SECRET:-test-secret}"

# Seeded Node #1 identities (from scripts/seed-test-data.ts)
export FOREMAN="+15550000100"   # Sam Foreman (foreman, en)
export ANA="+15550000120"       # Ana Worker (worker, en)
export CARLOS="+15550000121"    # Carlos Rodriguez (worker, es)
export MIKE="+15550000122"      # Mike Lead (worker, Lead Carpenter, en)

# Simulate an inbound Twilio WhatsApp webhook:
#   hook "$ANA" "3.5 hours framing on Westside" "SM-c-001"
#   hook "$FOREMAN" "status"   # auto-generates a unique MessageSid if omitted
hook() {
  local from="$1"
  local body="$2"
  local sid="${3:-SM-local-$(date +%s)-$RANDOM}"
  curl -s -X POST "${HARNESS_BASE_URL}/twhook" \
    --data-urlencode "From=whatsapp:${from}" \
    --data-urlencode "Body=${body}" \
    -d "NumMedia=0" \
    -d "AccountSid=AClocal" \
    -d "MessageSid=${sid}"
  echo
}

# Trigger one harness cron tick:
tick() {
  local resp
  resp=$(curl -s -H "Authorization: Bearer ${CRON_SECRET}" \
    "${HARNESS_BASE_URL}/api/internal/harness/tick")
  if command -v jq >/dev/null 2>&1; then
    printf '%s\n' "$resp" | jq
  else
    printf '%s\n' "$resp"
  fi
}

echo "Mode A concierge helpers loaded (${HARNESS_BASE_URL}):"
echo "  Vars:      \$FOREMAN  \$ANA  \$CARLOS  \$MIKE"
echo "  Functions: hook <from> <body> [sid], tick"
