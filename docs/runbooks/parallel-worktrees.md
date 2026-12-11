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
| Webhook relay inbox | one token, copied into every `.env` | one relay in main, fanned out to all |
| Clerk `dev` instance | shared | **still shared — see below** |

## Setting a worktree up

Create worktrees through **Herdr** (space menu or `+` menu → **New worktree**).
Herdr creates the checkout under `~/.herdr/worktrees/mics/<branch-slug>` (or
`worktrees.directory` in `~/.config/herdr-app/settings.json`) and opens a
nested space for it, but it does **not** run a setup hook.

Right after Herdr creates the worktree, run `scripts/setup-worktree.sh` inside
it before starting work:

```bash
bash "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/scripts/setup-worktree.sh"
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

`prune` finds databases whose worktree is **already gone**. Before removing a
worktree in Herdr (space menu → **Remove worktree**), run teardown so it stops
processes and drops that branch's two databases while the worktree still exists:

```bash
pnpm teardown:worktree                        # this worktree
bash scripts/teardown-worktree.sh <path>      # a named one
```

Then remove the worktree in Herdr (space menu → **Remove worktree**), which
closes the space, waits for its terminals to stop, and removes the checkout.

`teardown-worktree.sh` stops anything still running out of the worktree (a dev
server holding the port, a Playwright run), then drops that branch's two
databases. It is idempotent, it refuses to touch the main checkout, and **it
always exits 0** — a leftover database costs one `pnpm db:test:prune --yes`,
while a non-zero exit can block the removal it was meant to tidy up after.
Warnings go to stderr.

## Herdr worktrees (no automatic hooks)

Herdr's shipped `worktree` mod (`~/.config/herdr-app/mods/worktree/main.js`)
manages worktrees as spaces:

- **New worktree** (space menu or `+` menu) creates the checkout under
  `~/.herdr/worktrees/mics/<branch-slug>` and opens a space nested under `mics`.
- **Open worktree** opens or focuses an existing checkout's space.
- **Remove worktree** (space menu) closes the space, waits for its terminals to
  stop, and removes the checkout.

Herdr does **not** run setup or teardown hooks automatically:

1. After **New worktree**, run setup inside the new worktree:

   ```bash
   S=./scripts/setup-worktree.sh; [ -f "$S" ] || S="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/scripts/setup-worktree.sh"; bash "$S"
   ```

2. Before **Remove worktree**, run teardown inside that worktree:

   ```bash
   S=./scripts/teardown-worktree.sh; [ -f "$S" ] || S="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/scripts/teardown-worktree.sh"; bash "$S" "$(pwd)"
   ```

Each prefers the branch's own copy and falls back to the main checkout's, so a
worktree branched before these scripts existed still gets the current
behaviour. If a worktree was removed in Herdr without running teardown first,
run `pnpm db:test:prune --yes` from any remaining checkout to drop its orphaned
databases. Merely copying `.env` is the collision this whole runbook exists to
prevent — it hands every worker main's Neon branch and port 3000.

**CLI limitation:** `herdr-app` (0.1.21) and `hc` (0.1.23) do not expose a
headless CLI command to create or remove worktrees (`worktree` is a UI-only mod
and `herdr-app do mod.open` accepts no props). Automated agents that must
provision worktrees without UI interaction fall back to the same
`~/.herdr/worktrees/mics/<branch-slug>` layout and `herdr-app do space.new` /
`space.close` — see `docs/runbooks/agent-orchestration.md`.

## Webhooks: one relay, every worktree

**There is nothing to enable per worktree, and no decision to make per
ticket.** One process in the main checkout serves every worktree that is
running, membership work or not:

```bash
cd <main checkout> && pnpm webhooks:fanout
```

Leave it running for as long as any worktree exists. That is the whole of the
webhook setup.

It is unconditional on purpose. The alternative — deciding per ticket whether a
worker "needs" webhooks — is a judgement made before the work starts, by
somebody reading a ticket title, about a mirror whose failure mode is *silence*:
the invitation is accepted, Clerk shows the membership, the local database never
learns, and nothing anywhere reports an error. A wrong guess costs a debugging
session; being always-on costs one terminal.

### Why it is fanned out rather than one inbox each

Clerk's relay inbox is a **single-consumer** stream keyed by
`CLERK_WEBHOOK_RELAY_TOKEN`. Two `clerk webhooks listen` processes on one token
split the deliveries between them with nothing reporting an error — the same
silent half-mirror as the unpinned-token trap in `local-webhooks.md`, reached
from the other direction. So one token cannot simply be copied around, and
`setup-worktree.sh` blanks the inherited one rather than leaving a footgun in
every `.env`.

Giving each worktree its own token instead needs a Svix endpoint per worktree,
and that cannot be scripted: Clerk's Backend API has only `POST`/`DELETE
/webhooks/svix` and `POST /webhooks/svix_url`, and the portal URL it returns
carries a one-time *login* payload rather than a bearer token. Each endpoint
also carries its own signing secret, so every worktree would need a different
`CLERK_WEBHOOK_SIGNING_SECRET` too.

So the fan-out happens *after* the single consumer. `webhooks-fanout.mjs` runs
the one relay on the main checkout's token and re-POSTs each delivery to every
live worktree's `WEBHOOK_FORWARD_TO`. One inbox, one endpoint, one signing
secret, no dashboard. The body is forwarded as the exact bytes that arrived with
the three `svix-*` headers untouched, because Svix signs
`{id}.{timestamp}.{raw body}` — a proxy that re-serialized the JSON would
invalidate every signature it passed on.

### How it finds its targets

Nothing registers with it. It rediscovers them **per delivery**, from
`git worktree list --porcelain` → each worktree's `.env` → `WEBHOOK_FORWARD_TO`,
cached 5s so a burst does not fork a `git` per event. A worktree created
mid-run joins within 5s and an archived one drops out, both without a restart.

Then each target is probed (250ms TCP connect) and skipped if nothing is
listening — a worktree whose dev server is down is **not a destination**, which
is different from a failed delivery in the way that matters below.

### Where it runs, and why not in a worktree

The main checkout, which is the one nobody archives. `teardown-worktree.sh`
stops any fan-out running inside the worktree it is archiving — correct for that
worktree and catastrophic for every other one still working. The script warns
at startup when it is not in main.

### What it reports back, and why that matters

Svix disables an endpoint that fails often enough, so what the fan-out answers
the relay with is a real decision rather than bookkeeping:

| Target | Logged | Counts as |
| --- | --- | --- |
| Not listening | `skip` | not a destination — no retry |
| 2xx | `ok` | delivered |
| 4xx | `note` | delivered — the app verified and *decided* (`UNCLAIMED_ORGANIZATION` is a correct answer), so a retry cannot help |
| 5xx or transport error | `FAIL` | retryable — the response is 502 and Svix redelivers |

Retries are safe: the handler claims each delivery by its Svix message id
(`claimWebhookEvent`, §16.3) and the claim is per database, so a redelivery is
a no-op wherever it already landed.

### What a stopped relay costs, measured

An event that arrives while nothing is consuming the inbox is **dropped, not
queued**, and this is the reason the fan-out is always-on rather than started
when somebody expects an event.

Tested against the live instance: with no consumer attached, the inbox accepts
every delivery with `204`. So Svix records a success and the endpoint's health
is never at risk — but reconnecting a consumer afterwards receives *nothing*.
Two membership events fired during a gap never arrived, before or after the
reconnect; the next event, with a consumer attached, arrived immediately.

The mirror's repair for such a gap is `pnpm db:mirror:reconcile` (§16.3), which
re-reads Clerk and converges. That works, but only for somebody who knows to run
it — and the gap itself is invisible.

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

A demo tenant no organization is named after stays unlinked and says so. Setup
does not fail over it — an unlinked tenant is not worth costing a worker its
port, its databases and its dependencies — but the setup summary carries the
outcome so it cannot scroll past:

```
orgs       linked; membership webhooks resolve a tenant here
orgs       partly linked — a tenant named above has no organization; the rest resolve
orgs       !!! COULD NOT LINK — every membership webhook will 404 in this worktree
```

The third is worth acting on before any work starts. Its likeliest cause is a
hook environment whose `PATH` resolves `pnpm` and not `clerk`: the two come from
per-version node installs on this machine, so one resolving does not imply the
other. `command -v clerk` in the hook's own environment is the check, and
`pnpm db:link:org --apply` re-runs the step alone.

## What is still shared, and what that costs

**The Clerk `dev` instance cannot be forked.** Users, organizations,
memberships, roles and invitation state are instance-wide, and
`clerk:roles:apply` reconciles the whole instance. Everything below follows from
that one fact, and none of it is changed by the fan-out:

- **Every worktree sees every event.** Clerk has one set of organizations, so a
  membership created by one worker is delivered to all of them. Harmless —
  separate databases, and each claims the delivery by its Svix message id — but
  a worker asserting on "the" mirror row should assert on the fixture it
  created, not on a count.
- **Fixtures collide.** Two workers creating a user with the same email, or
  reusing one organization's membership list, will see each other. A task spec
  that needs a Clerk fixture should mint its own with a unique address.
- **Role and permission changes are instance-wide.** `clerk:roles:apply` is not
  a per-worktree operation; a ticket that changes §21.3's matrix is one agent's
  work, alone.

None of these are reasons to withhold the relay from a worker. The relay is
plumbing and is always on; this is about what the shared instance's *state*
means when several agents read it at once.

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
