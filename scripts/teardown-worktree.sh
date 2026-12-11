#!/usr/bin/env bash
#
# Release everything scripts/setup-worktree.sh allocated to this worktree.
#
#   pnpm teardown:worktree                 # this worktree
#   bash scripts/teardown-worktree.sh DIR  # a named one
#
# Written to run *before* the worktree is removed, which is the case
# `pnpm db:test:prune` cannot serve: prune finds databases whose worktree is
# already gone, and before removal this one is still here. So the target is
# named rather than inferred — the two databases this branch's slug owns, and
# nothing else. Herdr's worktree removal runs `git worktree remove` directly
# without a teardown hook, so run this script first (or run
# `pnpm db:test:prune --yes` afterwards).
#
# It never fails removal. A container that is down, a database that is
# already dropped, a worktree that was never set up: each is reported and then
# forgiven, because a leftover database costs one `pnpm db:test:prune --yes`
# while a non-zero exit can block the removal it was meant to tidy up after.
set -uo pipefail

HERE="${1:-$(pwd)}"
CONTAINER="mics-postgres-test"

warn() { echo "!!! $*" >&2; }

if [[ ! -d "$HERE" ]]; then
  warn "no such worktree: $HERE — nothing torn down"
  exit 0
fi

MAIN="$(dirname "$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" 2>/dev/null || true)"
TOP="$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || true)"

if [[ -z "$TOP" ]]; then
  warn "$HERE is not a git worktree — nothing torn down"
  exit 0
fi

# The main checkout owns `mics_test`, the Neon dev branch and port 3000. It has
# nothing this script allocated, and dropping anything for it would take the
# shared database out from under every other worktree.
if [[ "$TOP" == "$MAIN" ]]; then
  echo "==> $TOP is the main checkout; nothing per-worktree to release"
  exit 0
fi

# The same derivation as setup-worktree.sh, so the names cannot drift: branch
# first, directory name only when HEAD is detached.
slug="$(git -C "$TOP" rev-parse --abbrev-ref HEAD 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '_' | sed 's/^_//;s/_$//' | cut -c1-40)"
[[ -n "$slug" && "$slug" != "head" ]] || slug="$(basename "$TOP" | tr -cs 'a-z0-9' '_')"

# ── 1. anything still running out of this worktree ──────────────────────────
#
# A dev server or a browser run left behind would keep querying a database this
# script is about to drop, and would hold the port its successor wants. Matched
# by working directory rather than by port, so it cannot reach a process that
# merely happens to be on a similar one — and narrowed to the commands this
# repo starts, so an editor or a shell sitting in the directory is left alone.
#
# `clerk webhooks listen` is in that list for a different reason: it holds a
# relay inbox open. Left running after the worktree is gone it keeps consuming
# that token's deliveries and forwarding them to a port nothing answers on —
# so Clerk's events are neither handled here nor available to the worktree that
# mints the token next (docs/runbooks/parallel-worktrees.md).
#
# `webhooks-fanout` is named as well as its relay child. Killing the child is
# usually enough — the parent exits when its relay dies — but a fan-out started
# with no token has no child to kill, and would outlive the worktree holding
# port 9200 against a checkout that no longer exists.
killed=0
for pid_dir in /proc/[0-9]*; do
  pid="${pid_dir#/proc/}"
  [[ "$pid" == "$$" || "$pid" == "$PPID" ]] && continue
  cwd="$(readlink "$pid_dir/cwd" 2>/dev/null)" || continue
  [[ "$cwd" == "$TOP" || "$cwd" == "$TOP"/* ]] || continue
  cmd="$(tr '\0' ' ' < "$pid_dir/cmdline" 2>/dev/null)" || continue
  [[ "$cmd" =~ (next-server|next\ dev|next\ start|playwright|vitest|clerk\ webhooks\ listen|webhooks-fanout) ]] || continue
  kill "$pid" 2>/dev/null && killed=$(( killed + 1 ))
done
(( killed > 0 )) && echo "==> stopped $killed process(es) still running in this worktree"

# ── 2. the databases ────────────────────────────────────────────────────────
if ! docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"; then
  warn "$CONTAINER is not running — mics_test_${slug} and mics_dev_${slug} are still there"
  warn "    start it and run: pnpm db:test:prune --yes"
  exit 0
fi

for db in "mics_test_${slug}" "mics_dev_${slug}"; do
  exists="$(docker exec -i "$CONTAINER" psql -U mics -d postgres -tAc \
    "select 1 from pg_database where datname = '$db'" 2>/dev/null)"

  if [[ "$exists" != "1" ]]; then
    echo "==> $db does not exist"
    continue
  fi

  # FORCE, because a connection left open by something this script could not
  # match above would otherwise keep the database alive.
  if docker exec -i "$CONTAINER" psql -U mics -d postgres -q \
      -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" 2>/dev/null; then
    echo "==> dropped $db"
  else
    warn "could not drop $db — run: pnpm db:test:prune --yes"
  fi
done

# ── 3. the one thing no script can release ──────────────────────────────────
#
# A worktree that minted its own relay token also has a Svix endpoint pointing
# at that inbox, and the endpoint outlives the worktree. `clerk webhooks`
# offers `listen`, `token` and `verify` and nothing else — an endpoint is made
# and removed in the Svix dashboard, which is why the setup runbook says so
# too. Left behind it posts to an inbox nobody consumes until Svix disables it
# after enough consecutive failures, which is noise in a shared instance rather
# than damage. So this is a reminder, not a repair.
#
# The token is not printed: it is the inbox's address.
token="$(grep -E '^CLERK_WEBHOOK_RELAY_TOKEN=' "$TOP/.env" 2>/dev/null | cut -d= -f2- | tr -d '"'"'"' \r' || true)"

if [[ -n "$token" ]]; then
  warn "this worktree had its own relay inbox (token ending ${token: -4})"
  warn "    delete its endpoint in the Svix dashboard — no CLI can:"
  warn "    clerk api /webhooks/svix_url -X POST -d '{}' --yes --instance dev"
fi

echo "==> released $(basename "$TOP")"
exit 0
