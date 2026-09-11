#!/usr/bin/env bash
#
# Start the application on *this worktree's* port.
#
#   pnpm dev            # next dev  on the worktree's port
#   pnpm start          # next start on the same port
#
# The port cannot come from .env: Next boots the HTTP server before any env
# file is loaded, so `PORT=` there is ignored (next.js CLI reference, "Changing
# the default port"). Every worktree would therefore race for 3000, and the
# second one to start would quietly land on 3001 while PLATFORM_HOSTNAMES, the
# webhook forward target and Playwright's base URL all still said 3000.
#
# So the port is read from PLATFORM_HOSTNAMES — the one place
# `scripts/setup-worktree.sh` writes it, the same value `playwright.config.ts`
# derives its base URL from, and the hostname the application itself treats as
# the platform (PRD §8.1). One source of truth, and no flag to remember.
set -euo pipefail

HERE="$(git rev-parse --show-toplevel)"
MODE="${1:-dev}"
shift || true

PORT=3000
if [[ -f "$HERE/.env" ]]; then
  found="$(grep -E '^PLATFORM_HOSTNAMES=' "$HERE/.env" | head -1 | sed -E 's/.*:([0-9]+).*/\1/' | grep -E '^[0-9]+$' || true)"
  [[ -n "$found" ]] && PORT="$found"
fi

# An explicit --port from the caller (Playwright passes one) wins over the
# file, so the harness stays in charge of the server it started.
for arg in "$@"; do
  [[ "$arg" == "--port" || "$arg" == "-p" ]] && exec next "$MODE" "$@"
done

exec next "$MODE" --port "$PORT" "$@"
