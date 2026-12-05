#!/usr/bin/env bash
# Start, stop or inspect the isolated local release stack (http://localhost:55173).
#
# Every private Compose override in deploy/runtime/compose.*.yml (gitignored) is applied
# automatically, so a local SMTP account cannot be forgotten on restart. When the API runs
# with a real SMTP host, the same account is written into the Keycloak realm so signup
# verification and password-reset emails use it too. Without an override the stack keeps
# the checked-in Mailpit test inbox.
#
# Usage: scripts/release_stack.sh up|down|status|sync-keycloak-smtp
# "down" never removes volumes; Keycloak users and realm settings live there.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export FOODBRIDGE_BACKEND_IMAGE="${FOODBRIDGE_BACKEND_IMAGE:-foodbridge-backend:release-local}"

files=(-f compose.yaml -f compose.release-local.yml)
shopt -s nullglob
overrides=(deploy/runtime/compose.*.yml)
shopt -u nullglob
for file in "${overrides[@]}"; do
  files+=(-f "$file")
done

dc() {
  docker compose -p foodbridge-release "${files[@]}" "$@"
}

describe_overrides() {
  if ((${#overrides[@]})); then
    echo "Private overrides: ${overrides[*]}"
  else
    echo "Private overrides: none (email goes to the Mailpit test inbox)"
  fi
}

api_env() {
  dc exec -T api printenv "$1" 2>/dev/null || true
}

sync_keycloak_smtp() {
  local host port security user sender
  host="$(api_env FOODBRIDGE_SMTP_HOST)"
  if [[ -z "$host" || "$host" == "mailpit" ]]; then
    echo "Keycloak email: Mailpit test inbox (no private SMTP override)."
    return
  fi
  port="$(api_env FOODBRIDGE_SMTP_PORT)"
  security="$(api_env FOODBRIDGE_SMTP_SECURITY)"
  user="$(api_env FOODBRIDGE_SMTP_USERNAME)"
  sender="$(api_env FOODBRIDGE_SMTP_SENDER)"
  local starttls=false ssl=false
  [[ "$security" == "starttls" ]] && starttls=true
  [[ "$security" == "tls" || "$security" == "ssl" ]] && ssl=true

  echo "Waiting for Keycloak..."
  local ready=false
  for _ in $(seq 1 60); do
    if dc exec -T keycloak /opt/keycloak/bin/kcadm.sh config credentials \
      --server http://localhost:8080/identity --realm master \
      --user local-admin --password foodbridge-local-only >/dev/null 2>&1; then
      ready=true
      break
    fi
    sleep 2
  done
  if [[ "$ready" != true ]]; then
    echo "ERROR: Keycloak did not become ready; verification emails are NOT configured." >&2
    exit 1
  fi

  # The password moves from the API container to Keycloak through the environment only;
  # it is never printed or written to disk.
  dc exec -T api printenv FOODBRIDGE_SMTP_PASSWORD |
    dc exec -T keycloak sh -c '
      read -r SMTP_PASSWORD
      /opt/keycloak/bin/kcadm.sh update realms/foodbridge \
        -s "smtpServer.host=$0" -s "smtpServer.port=$1" -s "smtpServer.from=$2" \
        -s "smtpServer.fromDisplayName=FoodBridge" -s "smtpServer.auth=true" \
        -s "smtpServer.user=$3" -s "smtpServer.password=$SMTP_PASSWORD" \
        -s "smtpServer.starttls=$4" -s "smtpServer.ssl=$5"
    ' "$host" "${port:-587}" "${sender:-$user}" "$user" "$starttls" "$ssl"
  echo "Keycloak email: $host as ${sender:-$user}."
}

case "${1:-}" in
  up)
    describe_overrides
    dc up --build -d
    echo "App email: $(api_env FOODBRIDGE_SMTP_HOST) as $(api_env FOODBRIDGE_SMTP_SENDER)."
    sync_keycloak_smtp
    echo "Open http://localhost:55173"
    ;;
  down)
    dc down
    ;;
  status)
    describe_overrides
    dc ps
    echo "App email: $(api_env FOODBRIDGE_SMTP_HOST) as $(api_env FOODBRIDGE_SMTP_SENDER)."
    ;;
  sync-keycloak-smtp)
    sync_keycloak_smtp
    ;;
  *)
    echo "Usage: $0 up|down|status|sync-keycloak-smtp" >&2
    exit 2
    ;;
esac
