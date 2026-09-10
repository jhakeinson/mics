#!/usr/bin/env bash
#
# Forward Clerk's webhook deliveries to the local dev server.
#
#   pnpm webhooks
#
# The users mirror's only writer is /api/webhooks/clerk, and Clerk cannot reach
# localhost, so without this the mirror silently stops updating while everything
# appears to work. See docs/runbooks/local-webhooks.md.
set -euo pipefail

HERE="$(git rev-parse --show-toplevel)"
FORWARD_TO="${WEBHOOK_FORWARD_TO:-http://localhost:3000/api/webhooks/clerk}"

if [[ ! -f "$HERE/.env" ]]; then
  echo "!!! no .env in $HERE — run 'pnpm setup:worktree' first" >&2
  exit 1
fi

# Read from .env rather than the environment: this is dev tooling, not something
# `serverEnv()` validates, and the token belongs beside the signing secret.
TOKEN="$(grep -E '^CLERK_WEBHOOK_RELAY_TOKEN=' "$HERE/.env" | cut -d= -f2- | tr -d '"'"'"' \r' || true)"

if [[ -z "$TOKEN" ]]; then
  cat >&2 <<'MSG'
!!! CLERK_WEBHOOK_RELAY_TOKEN is not set in .env

Without a pinned token `clerk webhooks listen` mints a throwaway inbox, the Svix
endpoint keeps posting to the old one, and deliveries stop arriving with nothing
reporting an error. Generate one and add it to .env:

    clerk webhooks token

Then point the Svix endpoint at https://webhooks.clerk.com/in/<token>/ —
see docs/runbooks/local-webhooks.md.
MSG
  exit 1
fi

if ! grep -qE '^CLERK_WEBHOOK_SIGNING_SECRET=.+' "$HERE/.env"; then
  echo "!!! CLERK_WEBHOOK_SIGNING_SECRET is empty in .env — every delivery will be refused" >&2
  echo "    (the handler reports that as a misconfiguration, not a bad signature)" >&2
  exit 1
fi

echo "==> forwarding https://webhooks.clerk.com/in/$TOKEN/ -> $FORWARD_TO"
exec clerk webhooks listen --token "$TOKEN" --forward-to "$FORWARD_TO" "$@"
