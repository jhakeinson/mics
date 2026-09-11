# Runbook: orchestrator, workers, and the machine they share

Several agents work one phase at once: an **orchestrator** that plans, dispatches
and reviews, and one **worker** per ticket, each in its own git worktree. This is
who does what to the resources they share — the databases, the ports, the webhook
relay — and, as importantly, what each actor must *not* do.

`parallel-worktrees.md` is the mechanism: what is allocated, how, and why. This
is the division of labour over it. Read that one for the *why*, this one for the
*who*.

## The actors

| Actor | Lives in | Owns |
| --- | --- | --- |
| You | the terminal | the fan-out relay; the Orca hook settings; the Clerk dev instance |
| Orca hooks | every worktree, at create and archive | setup and teardown |
| Orchestrator agent | its own worktree | planning, dispatch, review, merge order |
| Worker agent | its own worktree, one per ticket | one ticket, and nothing outside its worktree |

The shape to keep in mind: **worker worktrees are disposable and the main
checkout is not.** Anything that must outlive a ticket lives in main or in your
terminal; anything inside a worktree dies with it, on purpose.

## Before the first wave — you

Two things, both one-time.

**1. The hooks.** Orca settings → Repo settings → Hooks. These live in Orca's
app settings, not in a file; `orca.yaml` carries `environmentRecipes` for remote
environments and nothing about local worktrees.

Setup script:

```bash
S=./scripts/setup-worktree.sh; [ -f "$S" ] || S="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/scripts/setup-worktree.sh"; bash "$S"
```

Archive script:

```bash
S=./scripts/teardown-worktree.sh; [ -f "$S" ] || S="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/scripts/teardown-worktree.sh"; bash "$S" "${ORCA_WORKTREE_PATH:-$(pwd)}"
```

Each prefers the branch's own copy and falls back to main's, so a worktree
branched before these scripts existed still gets current behaviour. **A setup
hook that merely copies `.env` is the collision every one of these scripts
exists to prevent** — it hands every worker main's Neon branch and port 3000.

**2. The relay.** One process, in the main checkout, left running for the whole
orchestration:

```bash
cd <main checkout> && pnpm webhooks:fanout
```

It serves every worktree, including the orchestrator's, and needs no restart as
worktrees come and go. It is not per-worker and not per-ticket — see
"The relay is not a per-ticket decision" below.

## When a worktree is created — the setup hook

`setup-worktree.sh` runs unattended and hands the worktree everything two agents
would otherwise fight over:

```
  env files      copied from main, and only if absent
  dependencies   pnpm install
  port           3001-3099, derived from the branch name
  test database  mics_test_<slug>
  dev database   mics_dev_<slug>     — local, never main's Neon branch
  forward target WEBHOOK_FORWARD_TO -> this worktree's port
  relay token    blanked; the shared inbox has one consumer, in main
  organizations  db:link:org, so membership webhooks resolve a tenant here
```

Nobody types any of this, and no agent should re-run it mid-task: it is
idempotent, but a worktree whose `.env` was deleted gets main's back — Neon and
port 3000.

Read the summary it prints. The line worth acting on is:

```
orgs       !!! COULD NOT LINK — every membership webhook will 404 in this worktree
```

The likeliest cause is a hook environment whose `PATH` resolves `pnpm` but not
`clerk`; `command -v clerk` in that environment is the check.

## While the wave runs

### The orchestrator

- **Verifies the relay is up before dispatching anything.** A TCP probe, not an
  HTTP request — a GET to the fan-out port is fanned out to every worktree as a
  junk delivery:

  ```bash
  ss -ltn 'sport = :9200' | grep -q 9200 && echo "fan-out up" || echo "BLOCKED"
  ```

- **Does not start the fan-out itself.** Its own worktree is archived when the
  phase lands, and `teardown-worktree.sh` stops any fan-out running inside the
  worktree it archives. A fan-out started here dies with the orchestrator while
  later work still needs it.
- **Does not decide who gets webhooks.** Everyone does.
- **Serializes what the shared Clerk instance forces it to** — a ticket that
  changes §21.3's role matrix (`clerk:roles:apply` reconciles the whole
  instance) is one agent's work, alone. This is about instance *state*, not
  about the relay.
- **Sequences tickets by their real edges** and does not run two workers on one
  file for the sake of parallelism.

### A worker

- Runs `pnpm dev`, and that is the whole of its webhook setup. Its port, its
  databases and its organization links are already correct.
- **Never runs `pnpm webhooks`.** Its token is deliberately blank, and a second
  consumer on the shared token would split deliveries silently.
- **Never runs `pnpm webhooks:fanout`.** Archiving that worker would stop
  webhooks for every other one.
- **Never touches another worktree**, and never `cd`s to the main checkout.
- Runs `pnpm db:link:org` only if setup reported it could not.
- Stays out of `clerk:roles:apply` and anything else instance-wide.

### The relay is not a per-ticket decision

Every worker gets webhooks, membership work or not, and so does the
orchestrator. The alternative — deciding per ticket who "needs" them — is a
guess made from a ticket title about a mirror whose failure mode is silence: the
invitation is accepted, Clerk shows the membership, the local database never
learns, and nothing reports an error. Worse, an event that arrives while nothing
consumes the inbox is dropped rather than queued (measured — see
`parallel-worktrees.md`), so the guess cannot be corrected after the fact except
by `pnpm db:mirror:reconcile`, by somebody who knows the gap happened.

A wrong guess costs a debugging session. Always-on costs one terminal.

## When a worktree is archived — the archive hook

`teardown-worktree.sh` runs *before* removal, which is the shape `pnpm
db:test:prune` cannot serve: prune finds databases whose worktree is already
gone, and at archive time this one is still here.

It stops what is still running out of that worktree — the dev server holding the
port, a Playwright run, a stray relay or fan-out — then drops that branch's two
databases with `WITH (FORCE)`.

Three properties worth knowing, because each was a decision:

- **It refuses the main checkout.** Dropping "its" databases would take the
  shared one out from under every other worktree.
- **It always exits 0.** A leftover database costs one `pnpm db:test:prune
  --yes`; a hook that exits non-zero can block the removal it was meant to tidy
  up after. Warnings go to stderr.
- **It matches by working directory, not by port**, and only the commands this
  repo starts — so an editor or a shell sitting in the directory is left alone.

Nothing needs to be released in Clerk or in Svix: there is one endpoint, one
inbox and one signing secret for the whole machine, and a worktree never had its
own.

## If something is wrong

```bash
# does every worktree have its own port and database?
git worktree list --porcelain | awk '/^worktree /{print $2}' | while read -r w; do
  [ -f "$w/.env" ] || continue
  printf '%-45s %s  %s\n' "$(basename "$w")" \
    "$(grep -E '^PLATFORM_HOSTNAMES=' "$w/.env" | cut -d= -f2-)" \
    "$(grep -E '^DATABASE_URL=' "$w/.env" | sed -E 's#.*/##')"
done

# who is consuming the inbox?
ps -eo args | grep '[c]lerk webhooks listen'

# does this worktree's database claim a Clerk organization?
pnpm db:link:org
```

Two rows sharing a port or a database name means that worktree was never set up.

**One relay is two lines**, not one — `clerk` is a node wrapper that runs the
platform binary as a child, and both carry the same command line. So four lines
on one token is the split-deliveries failure; two is healthy, zero means nothing
is consuming the inbox and events are being dropped rather than queued.

A `db:link:org` that reports nothing linked means membership webhooks here
answer `404 UNCLAIMED_ORGANIZATION`.
