#!/usr/bin/env bash
#
# Prepare a freshly created Herdr/git worktree for work.
#
#   bash "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/scripts/setup-worktree.sh"
#   # or, once dependencies exist: pnpm setup:worktree
#
# Copies the gitignored env files from the main worktree, installs
# dependencies, and then gives this worktree every shared resource of its own
# so two agents working in two worktrees cannot collide:
#
#   * its own test database   (mics_test_<slug>)
#   * its own dev database    (mics_dev_<slug>)  — never main's Neon dev branch
#   * its own HTTP port       (3001-3099, derived from the branch)
#   * its own webhook forward target, and no inherited relay inbox
#
# All four live inside the one shared Postgres container / the one loopback
# interface; what is per-worktree is the database and the port, not the
# container. `pnpm db:test:prune` drops both databases when the worktree is
# gone.
#
# Idempotent: re-running it on a configured worktree re-asserts the same
# values rather than allocating new ones.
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
  # Copied only when absent. Re-running this script on a live worktree must not
  # overwrite the env it already allocated: the copy in main still points at
  # the Neon dev branch and at port 3000, so re-copying would silently move a
  # worker's running app onto another worktree's database mid-task. Delete the
  # file to force a fresh copy.
  shopt -s nullglob
  copied=() kept=() found=false
  for src in "$MAIN"/.env "$MAIN"/.env.*; do
    [[ "$src" == *.example ]] && continue
    [[ -f "$src" ]] || continue
    found=true
    name="$(basename "$src")"
    if [[ -e "$HERE/$name" ]]; then
      kept+=("$name")
    else
      cp "$src" "$HERE/$name"
      copied+=("$name")
    fi
  done
  shopt -u nullglob

  if ! $found; then
    echo "!!! no env files found in $MAIN — create .env there first" >&2
    exit 1
  fi
  [[ ${#copied[@]} -gt 0 ]] && echo "==> copied: ${copied[*]}"
  [[ ${#kept[@]} -gt 0 ]] && echo "==> kept this worktree's own: ${kept[*]}"
fi

# ── 2. dependencies ─────────────────────────────────────────────────────────
echo "==> pnpm install"
pnpm install

# ── 3. this worktree's identity ─────────────────────────────────────────────
if [[ "$HERE" == "$MAIN" ]]; then
  echo "==> main worktree keeps the default databases, port 3000 and the Neon dev branch"
  exit 0
fi

# Postgres identifiers cap at 63 bytes; branch names are unbounded.
slug="$(git rev-parse --abbrev-ref HEAD | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '_' | sed 's/^_//;s/_$//' | cut -c1-40)"
[[ -n "$slug" ]] || slug="$(basename "$HERE" | tr -cs 'a-z0-9' '_')"
TEST_DB="mics_test_${slug}"
DEV_DB="mics_dev_${slug}"

# ── 4. this worktree's port ─────────────────────────────────────────────────
#
# Derived from the branch rather than allocated from a counter, so re-running
# this script keeps the port a worker has already written into a bookmark, and
# two worktrees only ever collide when their names hash together — which the
# probe below then resolves.
#
# The port is stored in one place only: PLATFORM_HOSTNAMES in .env. The app
# reads it (§8.1), `playwright.config.ts` derives its base URL and `--port`
# from it, and `scripts/dev.sh` passes it to `next dev` — because PORT in .env
# is ignored by Next, which boots the HTTP server before loading env files.
port_of() { # port already written into a worktree's .env, if any
  [[ -f "$1/.env" ]] || return 0
  grep -E '^PLATFORM_HOSTNAMES=' "$1/.env" | head -1 | sed -E 's/.*:([0-9]+).*/\1/' | grep -E '^[0-9]+$' || true
}

# 3000 is main's, and it is what every fresh copy of .env carries — so it means
# "inherited, not yet allocated" rather than "this worktree's port".
existing="$(port_of "$HERE")"
[[ "$existing" == "3000" ]] && existing=""
hashed=$(( 3001 + ($(printf '%s' "$slug" | cksum | cut -d' ' -f1) % 99) ))
PORT="${existing:-$hashed}"

taken=()
while read -r dir; do
  [[ -n "$dir" && "$dir" != "$HERE" ]] || continue
  p="$(port_of "$dir")"
  [[ -n "$p" ]] && taken+=("$p")
done < <(git worktree list --porcelain | awk '/^worktree /{print $2}')
# Main has no PLATFORM_HOSTNAMES port of its own to find if it was never set up.
taken+=(3000)

while printf '%s\n' "${taken[@]}" | grep -qx "$PORT"; do
  PORT=$(( PORT + 1 ))
  (( PORT > 3099 )) && { echo "!!! no free port in 3001-3099" >&2; exit 1; }
done

# ── 5. databases ────────────────────────────────────────────────────────────
echo "==> ensuring container is up"
"${COMPOSE[@]}" up -d --wait >/dev/null

ensure_db() {
  local db="$1"
  local exists
  exists="$(docker exec -i "$CONTAINER" psql -U mics -d postgres -tAc \
    "select 1 from pg_database where datname = '$db'")"

  if [[ "$exists" == "1" ]]; then
    echo "==> database $db already exists"
  else
    # CREATE DATABASE cannot run inside a transaction, so it goes through -c.
    docker exec -i "$CONTAINER" psql -U mics -d postgres -q -c "CREATE DATABASE \"$db\""
    echo "==> created database $db"
  fi
}

ensure_db "$TEST_DB"
ensure_db "$DEV_DB"

# ── 6. point this worktree's env files at its own resources ─────────────────
#
# .env.test first: the test database, as before.
if [[ -f "$HERE/.env.test" ]]; then
  sed -i -E "s|/mics_test[a-z0-9_]*$|/$TEST_DB|" "$HERE/.env.test"
  echo "==> .env.test targets $TEST_DB"
fi

# .env second, and this is the half that was missing. It arrives as a copy of
# main's, which points DATABASE_URL at the shared Neon `dev` branch — so every
# worktree's `pnpm dev`, `pnpm db:seed` and local `pnpm test:e2e` wrote to the
# same rows. A worker gets its own local database instead; `createClient`
# picks node-postgres for a non-neon.tech host on its own, so nothing in the
# application has to know which it is.
DEV_URL="postgresql://mics:mics@localhost:5434/${DEV_DB}"

set_env() { # key, value — replace in place or append
  local key="$1" value="$2"
  if grep -qE "^${key}=" "$HERE/.env"; then
    # `|` as the delimiter: the values are URLs.
    sed -i -E "s|^${key}=.*|${key}=${value}|" "$HERE/.env"
  else
    printf '%s=%s\n' "$key" "$value" >> "$HERE/.env"
  fi
}

set_env DATABASE_URL "$DEV_URL"
set_env DATABASE_URL_UNPOOLED "$DEV_URL"
set_env PLATFORM_HOSTNAMES "localhost:${PORT}"
set_env NEXT_PUBLIC_APP_URL "http://localhost:${PORT}"
set_env WEBHOOK_FORWARD_TO "http://localhost:${PORT}/api/webhooks/clerk"

# The relay inbox is a *single-consumer* stream keyed by this token, and the
# copy in main's .env is already spoken for. Two worktrees listening on one
# token split Clerk's deliveries between them silently — the same silence
# docs/runbooks/local-webhooks.md's unpinned-token trap describes, reached
# from the other direction. So the inherited token is dropped rather than
# shared: `pnpm webhooks` then refuses with the message that says how to mint
# one, which is a loud failure instead of a quiet half-mirror.
set_env CLERK_WEBHOOK_RELAY_TOKEN ""

echo "==> .env targets $DEV_DB on port $PORT"

# ── 7. schema and demo data, in both databases ──────────────────────────────
TEST_URL="$(grep -E '^TEST_DATABASE_URL=' "$HERE/.env.test" | cut -d= -f2-)"
node "$HERE/scripts/db-extensions.mjs" "$TEST_URL"
node "$HERE/scripts/db-extensions.mjs" "$DEV_URL"

echo "==> migrating and seeding $DEV_DB"
pnpm db:migrate >/dev/null
pnpm db:seed >/dev/null

# ── 8. the organization behind the seeded tenants ───────────────────────────
#
# The seed writes its municipalities with a null `clerk_org_id` — it never
# reaches out to Clerk — and `/api/webhooks/clerk` resolves a delivery's tenant
# by that column. Without this step every membership event that reaches this
# worktree is answered `404 UNCLAIMED_ORGANIZATION`: correct, and useless. It
# was one developer's one-time chore before every worktree had a database of
# its own.
#
# Not fatal, and that is the point rather than an oversight. It exits non-zero
# for things that are not this script's business — a demo tenant no organization
# is named after, a `clerk` that is not on this environment's PATH or not
# authenticated, no network — and none of them should cost a worker its port, its
# databases and its dependencies.
#
# But it is carried into the summary rather than left to scroll past. This is a
# hook's output: nobody is watching it, and the failure it produces downstream is
# a webhook answered 404 by a worktree that otherwise looks completely healthy.
# `2` in particular is worth a line of its own, because the likeliest cause is a
# hook environment whose PATH resolves `pnpm` and not `clerk`.
echo "==> linking Clerk organizations"
linked=0
pnpm db:link:org --apply || linked=$?

case "$linked" in
  0) ORGS="linked; membership webhooks resolve a tenant here" ;;
  # Partly linked is the ordinary outcome, not an alarm: a demo tenant no
  # organization is named after stays unlinked forever, and a `!!!` on every
  # single setup is a `!!!` nobody reads by the third worktree.
  1) ORGS="partly linked — a tenant named above has no organization; the rest resolve" ;;
  *) ORGS="!!! COULD NOT LINK — every membership webhook will 404 in this worktree" ;;
esac

cat <<SUMMARY

    worktree   $HERE
    dev db     $DEV_DB        (pnpm dev, pnpm db:seed, local pnpm test:e2e)
    test db    $TEST_DB       (pnpm test:integration)
    port       $PORT          (pnpm dev, pnpm test:e2e — no flag needed)
    webhooks   no relay inbox here; run \`pnpm webhooks:fanout\` in $MAIN
    orgs       $ORGS

  Clerk's dev instance is still shared and cannot be forked — see
  docs/runbooks/parallel-worktrees.md for what that does and does not allow.
SUMMARY

# Only the total failure is repeated. Its likeliest cause is a hook environment
# whose PATH resolves `pnpm` and not `clerk`, which is invisible from inside the
# worktree afterwards and reads as an application bug when a webhook 404s.
if [[ "$linked" -gt 1 ]]; then
  echo "    fix the cause above, then: pnpm db:link:org --apply" >&2
fi
