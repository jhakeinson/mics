#!/usr/bin/env bash
#
# Prepare a freshly created git worktree for work.
#
#   cd ../mics-some-feature && ../mics/scripts/setup-worktree.sh
#   # or, once dependencies exist: pnpm setup:worktree
#
# Copies the gitignored env files from the main worktree, installs
# dependencies, and gives this worktree its own test database inside the
# shared Postgres container so concurrent test runs cannot truncate each
# other's tables.
set -euo pipefail

MAIN="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
HERE="$(git rev-parse --show-toplevel)"
CONTAINER="mics-postgres-test"
# The compose project is pinned so every worktree addresses the one container.
# Without this, `docker compose` derives the project from the directory name and
# tries to bind port 5434 a second time.
COMPOSE=(docker compose -p mics -f "$MAIN/docker-compose.yml")

# ── 1. env files ────────────────────────────────────────────────────────────
if [[ "$HERE" == "$MAIN" ]]; then
  echo "==> main worktree; skipping env copy"
else
  shopt -s nullglob
  copied=()
  for src in "$MAIN"/.env "$MAIN"/.env.*; do
    [[ "$src" == *.example ]] && continue
    [[ -f "$src" ]] || continue
    cp "$src" "$HERE/"
    copied+=("$(basename "$src")")
  done
  shopt -u nullglob

  if [[ ${#copied[@]} -eq 0 ]]; then
    echo "!!! no env files found in $MAIN — create .env there first" >&2
    exit 1
  fi
  echo "==> copied: ${copied[*]}"
fi

# ── 2. dependencies ─────────────────────────────────────────────────────────
echo "==> pnpm install"
pnpm install

# ── 3. test database ────────────────────────────────────────────────────────
if [[ "$HERE" == "$MAIN" ]]; then
  echo "==> main worktree keeps the default mics_test database"
  exit 0
fi

# Postgres identifiers cap at 63 bytes; branch names are unbounded.
slug="$(git rev-parse --abbrev-ref HEAD | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '_' | sed 's/^_//;s/_$//' | cut -c1-40)"
[[ -n "$slug" ]] || slug="$(basename "$HERE" | tr -cs 'a-z0-9' '_')"
DB="mics_test_${slug}"

echo "==> ensuring container is up"
"${COMPOSE[@]}" up -d --wait >/dev/null

exists="$(docker exec -i "$CONTAINER" psql -U mics -d postgres -tAc \
  "select 1 from pg_database where datname = '$DB'")"

if [[ "$exists" == "1" ]]; then
  echo "==> database $DB already exists"
else
  # CREATE DATABASE cannot run inside a transaction, so it goes through -c.
  docker exec -i "$CONTAINER" psql -U mics -d postgres -q -c "CREATE DATABASE \"$DB\""
  echo "==> created database $DB"
fi

# ── 4. point this worktree's test config at it ──────────────────────────────
if [[ -f "$HERE/.env.test" ]]; then
  sed -i -E "s|/mics_test[a-z0-9_]*$|/$DB|" "$HERE/.env.test"
  echo "==> .env.test now targets $DB"
fi

URL="$(grep -E '^TEST_DATABASE_URL=' "$HERE/.env.test" | cut -d= -f2-)"
node "$HERE/scripts/db-extensions.mjs" "$URL"

echo
echo "Ready. Run: pnpm test:run"
