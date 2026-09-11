# Runbook: several agents, several worktrees, no collisions

Two agents working in two worktrees share more than the repository. Everything
below was a shared resource until `scripts/setup-worktree.sh` started handing
out one of each:

| Resource | Was | Now |
| --- | --- | --- |
| Dev database | main's Neon `dev` branch, in every worktree | `mics_dev_<slug>`, local |
| Test database | `mics_test` unless the script had been run | `mics_test_<slug>`, local |
| HTTP port | 3000 for everybody | 3001–3099, one per worktree |
| Webhook forward target | `localhost:3000` | the worktree's own port |
| Webhook relay inbox | one token, copied into every `.env` | dropped; mint your own |
| Clerk `dev` instance | shared | **still shared — see below** |

## Setting a worktree up

```bash
git worktree add ../mics-feature -b feat/thing
cd ../mics-feature && bash ../mics/scripts/setup-worktree.sh
```

It is idempotent: re-running it keeps the port and the databases the worktree
already has, and **does not** re-copy `.env` over them. That matters — the copy
in main still points at Neon and at port 3000, so a re-copy mid-task would
silently move a running worker onto another worktree's data. Delete the file if
you genuinely want a fresh copy.

The script must exist *in the worktree's own checkout* for `pnpm
setup:worktree` to find it. A worktree branched from a commit older than this
runbook has the old script, allocates nothing, and lands back on 3000 and
Neon — branch from a commit that has this file.

## The port

`PLATFORM_HOSTNAMES` in `.env` is the only place the port is written. Three
readers derive from it and cannot disagree:

- the application, which treats that hostname as the platform (§8.1);
- `playwright.config.ts`, for its base URL and the `--port` it starts the
  server with — and `withPlatformPort` for a tenant subdomain;
- `scripts/dev.sh`, which passes it to `next dev`.

`scripts/dev.sh` exists because **`PORT` in `.env` does not work**: Next boots
the HTTP server before it loads any env file (its CLI reference says so
outright). Without the script every worktree would race for 3000 and the loser
would quietly take 3001 while every one of the three readers above still said
3000.

`NEXT_PUBLIC_ROOT_DOMAIN` keeps whatever port it was copied with, and that is
correct rather than an oversight: `resolveHostname` normalizes the port off
both sides before comparing, so the root domain is port-independent. Only
`PLATFORM_HOSTNAMES` needs the real one.

## The databases

Both live in the one shared container (`mics-postgres-test`, compose project
pinned to `mics`) — what is per-worktree is the *database*, not the container.
One container, one port 5434, `docker compose -p mics` from any worktree.

The dev database is local rather than a Neon branch on purpose: it needs no
quota, works offline, and `createClient` picks `node-postgres` for a
non-`neon.tech` host by itself, so nothing in the application knows the
difference. The main checkout keeps the Neon `dev` branch.

```bash
pnpm db:test:prune          # report orphans — both databases, every dead worktree
pnpm db:test:prune --yes    # drop them
```

## Releasing a worktree

`prune` finds databases whose worktree is **already gone**. A hook that runs
*before* removal — Orca's archive script — needs the other shape, so it names
the target instead of inferring it:

```bash
pnpm teardown:worktree                        # this worktree
bash scripts/teardown-worktree.sh <path>      # a named one
```

It stops anything still running out of the worktree (a dev server holding the
port, a Playwright run), then drops that branch's two databases. It is
idempotent, it refuses to touch the main checkout, and **it always exits 0** —
a leftover database costs one `pnpm db:test:prune --yes`, while a hook that
fails can block the removal it was meant to tidy up after. Warnings go to
stderr.

## Orca's own hooks

Orca runs the two scripts for you if the repo's hook settings say so. They live
in Orca's app settings (Repo settings → Hooks), not in a file — `orca.yaml`
carries `environmentRecipes` for disposable remote environments and nothing
about local worktrees.

Setup script:

```bash
S=./scripts/setup-worktree.sh; [ -f "$S" ] || S="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/scripts/setup-worktree.sh"; bash "$S"
```

Archive script:

```bash
S=./scripts/teardown-worktree.sh; [ -f "$S" ] || S="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/scripts/teardown-worktree.sh"; bash "$S" "${ORCA_WORKTREE_PATH:-$(pwd)}"
```

Each prefers the branch's own copy and falls back to the main checkout's, so a
worktree branched before these scripts existed still gets the current
behaviour. A setup hook that merely copies `.env` is the collision this whole
runbook exists to prevent — it hands every worker main's Neon branch and port
3000.

## Webhooks, and what is still shared

Clerk's relay inbox is a **single-consumer** stream keyed by
`CLERK_WEBHOOK_RELAY_TOKEN`. Two relays on one token split the deliveries
between them with nothing reporting an error — the same silent half-mirror the
unpinned-token trap in `local-webhooks.md` produces, reached from the other
direction. So:

- `setup-worktree.sh` blanks the inherited token. `pnpm webhooks` then refuses
  with the message that says how to mint one — loud, rather than a mirror that
  quietly stops updating.
- `webhooks-listen.sh` refuses to start a second relay on a token another
  process is already listening on.
- A worktree that genuinely needs the relay mints its own (`clerk webhooks
  token`) and gets its own Svix endpoint pointed at it. Deliveries then fan out
  to every endpoint, so each worktree sees every event — fine for reading,
  worth remembering when two worktrees share the Clerk instance's state.

### One inbox, every worktree: `pnpm webhooks:fanout`

Minting a token per worktree needs a Svix endpoint per worktree, and that
cannot be scripted — Clerk's Backend API has only `POST`/`DELETE
/webhooks/svix` and `POST /webhooks/svix_url`, and the portal URL it returns
carries a one-time *login* payload rather than a bearer token. Each endpoint
also carries its own signing secret, so every worktree would need a different
`CLERK_WEBHOOK_SIGNING_SECRET`.

So fan out after the single consumer instead:

```bash
pnpm webhooks:fanout    # one relay -> every running worktree
```

It runs the one relay on the main checkout's token and re-POSTs each delivery
to every live worktree's `WEBHOOK_FORWARD_TO`. One inbox, one endpoint, one
signing secret, no dashboard. The body is forwarded as the exact bytes that
arrived with the three `svix-*` headers untouched, because Svix signs
`{id}.{timestamp}.{raw body}` — a proxy that re-serialized the JSON would
invalidate every signature it passed on.

How it answers the relay is the part worth knowing, because Svix disables an
endpoint that fails often enough:

| Target | Logged | Counts as |
| --- | --- | --- |
| Not listening | `skip` | not a destination — no retry |
| 2xx | `ok` | delivered |
| 4xx | `note` | delivered — the app verified and *decided* (`UNCLAIMED_ORGANIZATION` is a correct answer), so a retry cannot help |
| 5xx or transport error | `FAIL` | retryable — the response is 502 and Svix redelivers |

Retries are safe: the handler claims each delivery by its Svix message id
(`claimWebhookEvent`, §16.3) and the claim is per database, so a redelivery is
a no-op wherever it already landed.

### The organization behind the seeded tenants

A membership event resolves its tenant by `municipalities.clerk_org_id`, and
`pnpm db:seed` writes that column null — the seed never reaches out to Clerk. So
a freshly seeded database answers every delivery `404 UNCLAIMED_ORGANIZATION`:
correct, and useless. `setup-worktree.sh` fills it in:

```bash
pnpm db:link:org            # the plan, nothing written
pnpm db:link:org --apply
pnpm db:link:org --municipality <id> --org <org_id> --apply
```

The join is the **name** — the demo municipality "City of Example" takes the dev
instance's organization called "City of Example". Not the slug: a
MICS-provisioned organization's slug carries the municipality id of whichever
database provisioned it, and the seed mints a fresh `uuidV7` per row, so no two
databases agree on it. An exact match only, so a near-miss is reported rather
than guessed at, and a name two organizations answer to is refused.

Every worktree links the *same* organization to its own copy of the row, which
is what makes fan-out work: the column is unique per database, so N worktrees
claiming one organization is N separate claims, not a conflict.

A demo tenant no organization is named after stays unlinked and says so — name
the pair explicitly, or create the organization. Setup runs this with `|| true`
for that reason: an unlinked tenant is not worth costing a worker its port, its
databases and its dependencies.

**The Clerk `dev` instance itself cannot be forked.** Users, organizations,
memberships, roles and the invitation state are instance-wide, and
`clerk:roles:apply` reconciles the whole instance. Two agents doing membership
work at once *will* see each other's fixtures.

Also note the seed creates its municipalities with **no `clerk_org_id`** — it
never reaches out to Clerk. So a fresh per-worktree dev database has demo
tenants, barangays and residents, but no organization behind them: anything
that invites, changes a role or assigns a barangay needs an organization
linked by hand first, on the shared instance.

The practical rule, and it covers most work:

- Pages, styling, residents, barangays, flags, reports, the audit trail — fully
  parallel, nothing shared, no relay needed.
- Invitations, role changes, barangay assignment, deactivation — one agent at a
  time, with the relay, and say so in the task spec.

## Verifying isolation before trusting a parallel run

```bash
# every worktree's allocations, side by side
git worktree list --porcelain | awk '/^worktree /{print $2}' | while read -r w; do
  [ -f "$w/.env" ] || continue
  printf '%-45s %s  %s\n' "$(basename "$w")" \
    "$(grep -E '^PLATFORM_HOSTNAMES=' "$w/.env" | cut -d= -f2-)" \
    "$(grep -E '^DATABASE_URL=' "$w/.env" | sed -E 's#.*/##')"
done
```

Two rows sharing a port or a database name means the second worktree was never
set up — run the script there before starting work in it.
