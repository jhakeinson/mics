<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# MICS

Multi-tenant municipal information platform. Each tenant is a Philippine
municipality/city; barangays maintain resident records, municipal staff
consolidate across them.

## Read first

| File | What it holds |
| --- | --- |
| `docs/prds/MVP-PRD.md` | The specification. `§N` references throughout the codebase point here. |
| `CODING_STANDARDS.md` | MUST/PREFER rules, mostly the tenancy and authorization invariants. |

## Stack

Next.js 16 (App Router, `src/`) · React 19 · Tailwind 4 · shadcn/ui · TypeScript ·
Clerk B2B (Organizations) · Neon Postgres · Drizzle · OpenFeature · Vitest · pnpm

## Commands

```bash
pnpm dev
pnpm webhooks           # Clerk deliveries -> local /api/webhooks/clerk
pnpm webhooks:fanout    # the same relay, fanned out to every running worktree
pnpm build
pnpm lint
pnpm typecheck          # runs `next typegen` first; route types are generated
pnpm test:run           # both Vitest projects; needs the test database up
pnpm test:unit          # tests/unit; no database, no environment
pnpm test:integration   # tests/integration; needs the test database up

pnpm test:scale         # tests/scale; the registry's query plans at 10,000 residents
pnpm test:e2e           # tests/e2e in Playwright; starts the app itself
pnpm test:e2e:headed    # the same run, in a visible browser
pnpm test:e2e:ui        # Playwright's watch UI
pnpm test:e2e:report    # open the last run's HTML report

pnpm db:test:up         # local Postgres on 5434
pnpm db:test:down       # stop and wipe
pnpm db:generate        # drizzle-kit generate
pnpm db:migrate         # applies src/db/migrations over DATABASE_URL_UNPOOLED
pnpm db:test:migrate    # the same, resolved through .env.test first
pnpm db:seed            # idempotent; re-run it freely
pnpm db:link:org        # give the seeded municipalities their Clerk organizations
pnpm db:extensions      # pg_trgm + unaccent on a fresh Neon branch

pnpm db:mirror:check --municipality <id>      # report the users mirror's drift from Clerk
pnpm db:mirror:reconcile --municipality <id>  # converge it; --all for every municipality

pnpm clerk:roles:check  # report drift between the Clerk dev instance and §21.3's matrix
pnpm clerk:roles:apply  # reconcile it; idempotent
```

`db:mirror:*` is the repair for a period of webhook loss (#62, §16.3): the
users mirror's only writer is the membership webhook, so an outage or a signing
secret rotated at the wrong moment leaves it quietly behind Clerk. `check`
writes nothing; `reconcile` is the same plan, applied. Both exit `2` on a
refusal and `1` while a human still has something to do — drift a `check` did
not write, or a notice neither run can repair. It converges only on what Clerk owns — the membership and the role —
and never clears `users.barangay_id` (§22.1) or returns a MICS-deactivated user
to active (§56.2); a municipality with no `clerk_org_id` is refused rather than
guessed at. It is not reachable as a route handler, and
`tests/unit/mirror-reconciliation-boundary.test.ts` keeps it that way.

**A relay must be running beside the dev server, always — not only for work
that touches a membership.** The users mirror's only writer is
`/api/webhooks/clerk` and Clerk cannot reach `localhost`, so without one an
invitation is accepted, the membership appears in Clerk, and the mirror never
learns — silently, with nothing reporting an error. An event that arrives while
nothing is consuming the inbox is dropped rather than queued, so the gap cannot
be noticed afterwards; deciding per task whether a relay is "needed" is a guess
that is only ever discovered when it was wrong.

Which command depends on how many checkouts exist, and the rule is one relay per
machine, never one per worktree — the inbox is a single-consumer stream, and two
listeners on one token split its deliveries between them in silence:

```bash
pnpm webhooks           # a single checkout, working alone
pnpm webhooks:fanout    # in the MAIN checkout, when worktrees exist: serves them all
```

`docs/runbooks/local-webhooks.md` is the single-checkout runbook — the one-time
Svix endpoint, why the token must be pinned, how to tell a bad signature from an
absent secret, and how to repair a mirror that drifted while the relay was down.
`docs/runbooks/parallel-worktrees.md` is the fan-out, and
`docs/runbooks/agent-orchestration.md` is who runs what when several agents are
working at once.

An empty database reaches a working local state with `pnpm db:migrate && pnpm
db:seed`. The test database gets there on its own: `tests/global-setup.ts`
applies the same migrations before the suite runs.

`pnpm test:scale` is #80's scale proof and is not in `pnpm test:run` either:
it seeds 10,000 residents into one municipality (and 5,000 into a second, so
the tenant predicate has something to exclude) and reads PostgreSQL's plans for
§50's list, §51's search and §52's filters, so it runs deliberately against a
warm local database rather than in the gate's service container. It has its own
configuration (`vitest.scale.config.mts`) for that reason, and
`docs/runbooks/scale-proof.md` is how to run it and what it found. Of its two
findings the first is fixed — the unfiltered list's total was a sequential scan
of the whole `residents` table and is now an index-only scan over the tenant's
own entries (#81's partial index) — and the second is **not**: a bulk load
costs the `pg_trgm` indexes their place in the plan until the table is
vacuumed.

`pnpm test:run` does not include the browser suite, and neither does the
pull-request gate. Playwright needs its engine once per machine — `pnpm exec
playwright install chromium` — and then starts the application itself:
`next dev` locally, the production build when `CI` is set. The base URL comes
from `PLATFORM_HOSTNAMES`, through the fixture in
`tests/e2e/fixtures/tenant.ts`, because a journey is only meaningful on a
hostname.

**Set the browser suite up before running it: `docs/runbooks/e2e.md`.** Its
authenticated specs need a Clerk fixture user, a linked organization and a
mirrored membership, and a run without them **skips** rather than fails — so an
unconfigured run reads as a green one. What each spec needs differs, and is in
that spec's own header; the runbook is how to discover and satisfy it. Three
rules from it are worth repeating here, because each has already produced a
false result:

- **Verify the prerequisites for the spec you are running, every time.** Never
  reuse a `user_...` id or a hostname from a previous session: an id is minted
  by the instance and changes when it is rebuilt, and a stale one fails
  mid-journey as a session refusal that reads like an application bug.
  `E2E_CLERK_USER_EMAIL` takes an address for that reason.
- **When a spec needs a role, find or create the user with the `clerk` CLI**
  (`clerk users list`, `clerk users create`, the metadata and membership calls
  the runbook spells out), then write what you verified into `.env`. Do not
  weaken the spec to fit whatever account happens to exist.
- **Run a relay beside every run, even one that touches no membership** —
  `pnpm webhooks`, or `pnpm webhooks:fanout` in the main checkout if worktrees
  exist. The mirror's only writer is unreachable from Clerk otherwise, so
  membership changes made during the run are lost silently and the *next* run
  reads a stale row.

## Scheduled work

`vercel.json` declares the one cron job this deployment has: the hourly domain
re-check at `/api/cron/domains/recheck` (#140, §87). It is the second endpoint
that answers without a session — `CRON_SECRET`, which Vercel sends itself on the
`Authorization` header, is the whole authorization — and it is the reason
`tests/unit/api-route-context.test.ts` has two entries in
`UNAUTHENTICATED_ROUTES` rather than one.

**JSON takes no comments, so the schedule points nowhere.**
`docs/runbooks/scheduled-domain-rechecks.md` is the interval, the backoff table,
the give-up bound and what a run's log and report say;
`src/modules/domains/recheck.ts` exports every parameter with the argument for
it, and `tests/unit/domain-recheck-schedule.test.ts` fails the gate if the JSON
and the constants drift apart. Three things in it bite: the hourly expression
needs a **Pro plan** — Hobby runs a cron job once a day and a more frequent
expression fails the *deployment* — there is no local cron at all, so a run is
triggered with `curl` against your own port, and how many domains a run acts on
is *derived* from the route's `maxDuration` rather than chosen, so changing
either without the other fails the gate.

## Continuous integration

`.github/workflows/ci.yml` gates every pull request and every push to `main`:
one job for lint, typecheck and the unit project, one for the integration
project against a Postgres service container it brings up itself. It needs no
secrets, so a fork's pull request is gated the same way — which also means
nothing in either job may depend on Clerk credentials or on Neon.

`.github/workflows/e2e.yml` runs the browser suite nightly, on pushes to
`main` and on demand — never on a pull request, so pull-request feedback stays
fast. It builds first and browses the production output, and a failure uploads
its report and traces as an artifact. It reads no secret either: the pages it
exercises are public and query nothing, and its Clerk keys are placeholders
that decode to an unresolvable host.

## Environment

`.env` and `.env.test` are gitignored and hold real credentials.
`.env.example` and `.env.test.example` are the tracked templates — a new
variable goes in both the real file and its template.

`.env` points at the Neon `dev` branch: `DATABASE_URL` is pooled for
request-time queries, `DATABASE_URL_UNPOOLED` is direct and exists because the
pooler cannot run DDL reliably. Tests use the local container, not Neon.

## Provider CLIs

`clerk` and `neonctl` are installed and already authenticated on this machine.
Reach for them instead of asking a human to click through a dashboard.

```bash
clerk whoami                       # confirms the linked app and dev/prod instance ids
clerk users list --instance dev
clerk users create --instance dev --email <addr> --password <pw> --yes
clerk impersonate <user_id> --instance dev --print --yes
```

`clerk impersonate --print` returns JSON holding a one-hour actor-token URL. To
sign an agent-driven browser in, take the `ticket` query parameter off that URL
and visit `http://localhost:3000/sign-in?__clerk_ticket=<ticket>` — the app's own
sign-in route accepts it, so this needs no password and no interactive form.
That is how the auth-gated routes get exercised without a human at the keyboard.
The dev instance requires a password on `users create`; omitting it fails with
`form_data_missing`.

```bash
neonctl projects list
neonctl branches list --project-id <id>
neonctl connection-string <branch> --project-id <id>
```

The role-to-permission matrix (§21.3) is declared in
`src/lib/authorization/role-matrix.ts` and the dev instance is reconciled to it
by `pnpm clerk:roles:apply` (ADR-0014). The dashboard is not the authority for
it; that file is. `pnpm clerk:roles:check` reports drift and exits non-zero.
The script refuses any instance but `dev` — §Phase 12 owns production.

**It reconciles the edges, not the objects.** A permission added to §21.3 does
not exist on the instance until somebody creates it, and until then both verbs
stop with `blocker: permission … does not exist on the instance` and exit `2`
— which is the script working, not failing. Create it first, in the shape the
others carry, then reconcile:

```bash
clerk api /organization_permissions --instance dev --yes -X POST \
  -d '{"name":"setting read","key":"org:setting:read","description":"MICS PRD 21.3"}'
pnpm clerk:roles:apply
```

A missing *role* raises the same blocker and is the same fix against
`/organization_roles`. Both are §16.4's provisioning, done once per instance,
and ADR-0014 says why the script will not do either silently.

Both CLIs act on real hosted state. `clerk` defaults to whichever instance the
linked app resolves to, so pass `--instance dev` explicitly rather than trusting
the default, and never point a destructive command at `prod`.

## Worktrees

Create and remove worktrees through **Herdr** (space menu or `+` menu → **New
worktree** / **Remove worktree**), not raw `git worktree` commands. Herdr
places checkouts under `~/.herdr/worktrees/mics/<branch-slug>` and manages
their spaces, but it does **not** run setup or teardown hooks automatically.

After Herdr creates a worktree, run setup inside it before starting work:

```bash
bash "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/scripts/setup-worktree.sh"
```

Before using Herdr's **Remove worktree**, run teardown inside the worktree:

```bash
pnpm teardown:worktree
```

(`herdr-app` and `hc` do not expose a headless CLI command for creating or
removing worktrees — the `worktree` mod is UI-only. See
`docs/runbooks/agent-orchestration.md` for how an automated orchestrator
handles that limitation.)

That copies the env files, installs dependencies, and then hands the worktree
its own copy of everything two agents would otherwise fight over: a test
database and a **dev** database named after the branch, and an HTTP port in
3001–3099. `pnpm dev` and `pnpm test:e2e` pick that port up on their own —
there is no flag to remember — because it is written into `PLATFORM_HOSTNAMES`
and read from there by the app, by Playwright and by `scripts/dev.sh`. (`PORT`
in `.env` cannot work: Next boots the server before loading env files.)
It is idempotent, and deliberately does **not** re-copy an `.env` the worktree
already has — the copy in main still points at Neon and at port 3000.
It also links each seeded municipality to the Clerk organization of the same
name (`pnpm db:link:org`), because the seed writes `clerk_org_id` null and the
membership webhook resolves its tenant by that column — without it a worker
answers every delivery `404 UNCLAIMED_ORGANIZATION`.
`pnpm db:test:prune` drops both databases once the worktree is gone, and
`pnpm teardown:worktree` releases them *before* removal (Herdr does not run
setup or teardown hooks automatically).

**Run `scripts/setup-worktree.sh` in every worktree before working there.**
Without it a worktree inherits main's `.env` and writes to the shared Neon
`dev` branch on port 3000, silently sharing rows with every other agent.

Webhooks are *not* per worktree. One `pnpm webhooks:fanout` in the main checkout
serves every worktree that is running, so a worker runs `pnpm dev` and nothing
else — it never runs `pnpm webhooks` (its token is blank on purpose; a second
consumer on the shared token splits deliveries in silence) and never runs the
fan-out itself (removing that worktree would stop webhooks for every other one).

What the per-worktree databases do *not* fix is Clerk: the `dev` instance is
instance-wide and cannot be forked, so every worktree sees every event and two
agents creating fixtures will see each other's. That is a reason to mint unique
fixtures and to serialize instance-wide work like `clerk:roles:apply` — not a
reason to withhold the relay from anyone.

`docs/runbooks/parallel-worktrees.md` is the mechanism — what is allocated, the
fan-out's delivery semantics, and what a fresh dev database does and does not
have. `docs/runbooks/agent-orchestration.md` is the division of labour when an
orchestrator and several workers are running at once under Herdr (`hc`): who
starts the relay, how worktrees are set up and torn down, how workers are
dispatched and awaited, and what a worker must never touch.

**When a dispatch does not come up, read that runbook's section of the same name
before retrying.** A worker branch based on `origin/main` instead of the
orchestrator's `HEAD`, an `hc run` launch with `first_message.sent: false`, a
setup that dies before allocating and leaves the worktree on Neon, and a shared
container that is not compose-managed under project `mics` each read as a ticket
or orchestration failure and are none of those. Never run `pnpm db:test:up` from
a worktree: it starts the shared container under the worktree's own compose
project and volume, which looks exactly like every database being lost.

## Traps

- **The `neon-http` driver cannot open a transaction.** `createClient` in
  `src/db/client.ts` takes an explicit `driver`; tests force `node-postgres`
  over a direct endpoint so they can assert rollback.
- **The hostname determines the tenant, never the client.** A municipality id
  in a query string, body or client header is untrusted input. Middleware
  deletes inbound copies of the headers it sets.
- **A feature flag is not a permission.** Flags decide whether a capability
  exists for a tenant; permissions decide whether a user may invoke it.
- **`src/components/ui` is owned source**, generated by shadcn/ui and
  committed. Re-generating a component is a reviewable diff, not a dependency
  bump.
- **The block above this section is regenerated by `next dev`.** Content added
  below the `nextjs-agent-rules` markers survives; content inside them does not.

## Agent skills

### Issue tracker

GitHub Issues on `jhakeinson/mics`, via the `gh` CLI. See
`docs/agents/issue-tracker.md`.

### Domain docs

Single-context — `CONTEXT.md` plus `docs/adr/` at the repo root. See
`docs/agents/domain.md`.
