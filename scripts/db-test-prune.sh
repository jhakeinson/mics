#!/usr/bin/env bash
#
# Drop per-worktree test databases whose worktree is gone.
#
#   pnpm db:test:prune          # report what would be dropped
#   pnpm db:test:prune --yes    # actually drop them
#
# `git worktree remove` has no hook, so these databases outlive their worktree
# and accumulate. Dropping is irreversible, hence the explicit flag.
set -euo pipefail

MAIN="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
CONTAINER="mics-postgres-test"
CONFIRMED="${1:-}"

if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  echo "!!! $CONTAINER is not running — start it with pnpm db:test:up" >&2
  exit 1
fi

# The database name a worktree would claim, for every live worktree.
live=()
while read -r dir; do
  [[ -n "$dir" ]] || continue
  [[ "$dir" == "$MAIN" ]] && continue
  branch="$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  slug="$(printf '%s' "$branch" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '_' | sed 's/^_//;s/_$//' | cut -c1-40)"
  [[ -n "$slug" ]] && live+=("mics_test_${slug}")
done < <(git worktree list --porcelain | awk '/^worktree /{print $2}')

mapfile -t all < <(docker exec -i "$CONTAINER" psql -U mics -d postgres -tAc \
  "select datname from pg_database where datname like 'mics\_test\_%' order by datname")

orphans=()
for db in "${all[@]}"; do
  [[ -n "$db" ]] || continue
  keep=false
  for l in "${live[@]:-}"; do
    [[ "$db" == "$l" ]] && keep=true && break
  done
  $keep || orphans+=("$db")
done

if [[ ${#orphans[@]} -eq 0 ]]; then
  echo "Nothing to prune. ${#all[@]} per-worktree database(s), all in use."
  exit 0
fi

echo "Orphaned per-worktree databases:"
printf '  %s\n' "${orphans[@]}"

if [[ "$CONFIRMED" != "--yes" ]]; then
  echo
  echo "Nothing dropped. Re-run with --yes to drop them."
  exit 0
fi

for db in "${orphans[@]}"; do
  docker exec -i "$CONTAINER" psql -U mics -d postgres -q \
    -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)"
  echo "dropped $db"
done
