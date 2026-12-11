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
| You | the terminal / Herdr window | the fan-out relay; the Clerk dev instance |
| Orchestrator agent | its own worktree (`hc` terminal) | planning, worktree setup/teardown, worker dispatch via `hc`, review, merge order |
| Worker agent | its own worktree (child `hc` terminal) | one ticket, and nothing outside its worktree |

The shape to keep in mind: **worker worktrees are disposable and the main
checkout is not.** Anything that must outlive a ticket lives in main or in your
terminal; anything inside a worktree dies with it, on purpose.

Herdr splits responsibilities across two binaries:

- **`hc` (`herdr-core`)** runs persistent terminals and child agents that stay
  alive when the window closes. Orchestration uses `hc`.
- **`herdr-app`** drives the desktop window (spaces, tabs, panes). Use it only
  when the user wants to see a workspace or pane.

## Before the first wave — you

One process, in the main checkout, left running for the whole orchestration:

```bash
cd <main checkout> && pnpm webhooks:fanout
```

It serves every worktree, including the orchestrator's, and needs no restart as
worktrees come and go. It is not per-worker and not per-ticket — see
"The relay is not a per-ticket decision" below.

Herdr does **not** run automatic worktree setup or teardown hooks. The
orchestrator runs `scripts/setup-worktree.sh` right after creating each worker
worktree and `scripts/teardown-worktree.sh` right before removing it.

## Creating and setting up a worker worktree

Prefer creating worktrees through **Herdr** (space menu or `+` menu → **New
worktree**), which places checkouts under `~/.herdr/worktrees/mics/<slug>` (or
`worktrees.directory` from `~/.config/herdr-app/settings.json`) and nests the
space under `mics`.

**CLI limitation for automated orchestrators:** `herdr-app` (0.1.21) and `hc`
(0.1.23) have no headless CLI command for creating or removing worktrees (the
shipped `worktree` mod is UI-only and `herdr-app do mod.open` takes no props).
When an orchestrator must create a worker worktree headlessly, use the same
`~/.herdr/worktrees/mics/<slug>` path, branch explicitly from the
orchestrator's `HEAD`, and run `setup-worktree.sh`:

```bash
MAIN="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
W="$HOME/.herdr/worktrees/mics/<slug>"
mkdir -p "$(dirname "$W")"
git worktree add -b <branch> "$W" HEAD
(cd "$W" && bash "$MAIN/scripts/setup-worktree.sh")
# Optional: if the user wants to see the worktree as a space in Herdr:
herdr-app do space.new --folder "$W" --focus false
```

If the worktree was created via Herdr's **New worktree** dialog, still run
`setup-worktree.sh` inside it — Herdr does not run setup hooks:

```bash
bash "$MAIN/scripts/setup-worktree.sh"
```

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

No worker should re-run it mid-task: it is idempotent, but a worktree whose
`.env` was deleted gets main's back — Neon and port 3000.

Read the summary it prints. The line worth acting on is:

```
orgs       !!! COULD NOT LINK — every membership webhook will 404 in this worktree
```

The likeliest cause is a non-interactive environment whose `PATH` resolves
`pnpm` but not `clerk`, or an expired `clerk` login; `command -v clerk` and
`clerk whoami` are the checks.

## Dispatching and awaiting workers — `hc`

Start each worker as a background interactive child terminal in its worktree.
Pass the first task directly to `hc run` (sending immediately to a booting
agent can be dropped), and tell the worker how to report back:

```bash
hc run --bg --name <worker> --cwd "$W" <agent-or-template> \
  "<exact ticket scope>. Do not spawn sub-agents. Report with hc send $HC_TERMINAL_ID when done or stuck."
```

Key `hc` rules for orchestration:

- **Check `hc templates` first.** Ready-made roles (such as `reviewer` or
  implementers in `~/.config/herdr-core/templates/`) bundle command, model, and
  instructions.
- **Always use `--bg` and interactive mode.** Never run one-shot print modes
  (`claude -p`, `pi -p`); workers must remain watchable, steerable, and
  available for follow-up turns. Codex requires `--no-daemon`.
- **Verify `first_message.sent` after launch** (`hc get <worker>`). If `false`,
  the task was not delivered — inspect with `hc read <worker>` before sending.
- **Never sleep or poll.** Wait with `hc wait --children any` or
  `hc wait --children all`. Read output with `hc read --lines 100 <worker>` and
  steer with `hc send <worker> "..."`.
- **Keep background workers unlabeled.** Terminals without `herdr.space=<id>`
  stay hidden in `herdr-core` without cluttering the user's window. Only open
  a space (`herdr-app do space.new --folder "$W" --focus false`) or attach
  labels when the user wants to see that worktree.
- **Never run `hc server stop` or `hc server restart`.** It affects every
  terminal on the machine.

## While the wave runs

### The orchestrator

- **Verifies the relay is up before dispatching anything.** A TCP probe, not an
  HTTP request — a GET to the fan-out port is fanned out to every worktree as a
  junk delivery:

  ```bash
  ss -ltn 'sport = :9200' | grep -q 9200 && echo "fan-out up" || echo "BLOCKED"
  ```

- **Does not start the fan-out itself.** Its own worktree is removed when the
  phase lands, and `teardown-worktree.sh` stops any fan-out running inside the
  worktree it tears down. A fan-out started here dies with the orchestrator
  while later work still needs it.
- **Does not decide who gets webhooks.** Everyone does.
- **Serializes what the shared Clerk instance forces it to** — a ticket that
  changes §21.3's role matrix (`clerk:roles:apply` reconciles the whole
  instance) is one agent's work, alone. This is about instance *state*, not
  about the relay.
- **Sequences tickets by their real edges** and does not run two workers on one
  file for the sake of parallelism.
- **Cleans up each worker when accepted:** `hc kill <worker> && hc rm <worker>`,
  then `teardown-worktree.sh` and `git worktree remove`.

### A worker

- Runs `pnpm dev`, and that is the whole of its webhook setup. Its port, its
  databases and its organization links are already correct.
- **Never runs `pnpm webhooks`.** Its token is deliberately blank, and a second
  consumer on the shared token would split deliveries silently.
- **Never runs `pnpm webhooks:fanout`.** Removing that worker's worktree would
  stop webhooks for every other one.
- **Never touches another worktree**, and never `cd`s to the main checkout.
- **Never spawns child agents** unless explicitly assigned by the orchestrator.
- Runs `pnpm db:link:org --apply` only if setup reported it could not.
- Stays out of `clerk:roles:apply` and anything else instance-wide.
- Reports completion or blockers via `hc send <orchestrator-id> "..."`.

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

## Removing a worktree — teardown

Herdr's **Remove worktree** dialog closes the space, waits for its terminals to
stop, and removes the checkout, but it does **not** run a teardown hook. Run
`teardown-worktree.sh` *before* removing the worktree, which is the shape
`pnpm db:test:prune` cannot serve: prune finds databases whose worktree is
already gone, and before removal this one is still here.

For a worktree shown as a space in Herdr:

1. Stop any background `hc` worker (`hc kill <worker> && hc rm <worker>`).
2. Run `bash "$MAIN/scripts/teardown-worktree.sh" "$W"` (or `pnpm teardown:worktree` inside it).
3. Remove it in Herdr via the space menu → **Remove worktree**.

For a headless worker worktree (because `herdr-app` / `hc` have no CLI
worktree-remove command):

```bash
hc kill <worker> && hc rm <worker>
# If a Herdr space was opened for it, close the space first:
# herdr-app do space.close --id <space-id> --confirmed true
bash "$MAIN/scripts/teardown-worktree.sh" "$W"
git worktree remove "$W"
```

It stops what is still running out of that worktree — the dev server holding the
port, a Playwright run, a stray relay or fan-out — then drops that branch's two
databases with `WITH (FORCE)`.

Three properties worth knowing, because each was a decision:

- **It refuses the main checkout.** Dropping "its" databases would take the
  shared one out from under every other worktree.
- **It always exits 0.** A leftover database costs one `pnpm db:test:prune
  --yes`; a non-zero exit can block the removal it was meant to tidy up after.
  Warnings go to stderr.
- **It matches by working directory, not by port**, and only the commands this
  repo starts — so an editor or a shell sitting in the directory is left alone.

Nothing needs to be released in Clerk or in Svix: there is one endpoint, one
inbox and one signing secret for the whole machine, and a worktree never had its
own. If a worktree was already removed (for example via Herdr's Remove worktree
dialog), run `pnpm db:test:prune --yes` to drop its orphaned databases.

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

## When a dispatch does not come up

Everything below reads at first as a problem with the ticket or with the
orchestration, and none is. The check that tells them apart comes first in each.

### The worker's branch is missing the work it depends on

**Check:** `git -C <worktree> log --oneline -1` right after creating the
worktree.

Creating a worktree from `origin/main` or from the main checkout's `HEAD`
instead of the orchestrator's `HEAD` drops every ticket already merged into the
orchestrator's branch. Always pass the orchestrator's `HEAD` explicitly when
running `git worktree add -b <branch> <path> HEAD`.

If a worktree was created from the wrong base, repair it before the worker
writes anything, and only on a clean tree:

```bash
W=/path/to/worker/worktree
git -C "$W" status --porcelain | wc -l              # must be 0
git -C "$W" merge --ff-only "$(git rev-parse HEAD)"  # the orchestrator's HEAD
```

Then confirm a file only the merged tickets introduced actually exists — not
just the commit id — and tell the worker via `hc send` that its base was
repaired and that it must not merge or rebase anything itself.

### `hc run` launched, but the worker never started its task

**Check:** `hc get <worker>` and inspect `first_message.sent`.

If `first_message.sent` is `false`, the launch task was **not** delivered
(commonly because the agent stopped at a trust/approval dialog or exceeded the
readiness window).

1. Read the terminal first: `hc read <worker>`.
2. If a prompt or trust dialog is waiting, resolve it (for example,
   `hc keys <worker> down enter`) or ask the user if it is a permission prompt
   (`status: blocked` — never bypass permission prompts with `hc send --force`).
3. Once the agent is idle and ready, send the task with `hc send <worker> "..."`.

Do not blindly resend after a failed `send`: it may still have arrived; read
the screen first.

### Setup stops before it allocates anything, and the worktree is on Neon

**Check:** `grep -E '^(DATABASE_URL|PLATFORM_HOSTNAMES)=' <worktree>/.env`. A
`neon.tech` URL or port `3000` means setup did not finish.

`setup-worktree.sh` copies main's env files first and rewrites them last. If it
dies in between, the worktree is left holding main's `.env` — the shared Neon
branch on port 3000, which is the one state this tooling exists to prevent. A
worker started there writes to the same rows as every other agent.

The step that killed it was the first database one:

```
docker compose -p mics -f "$MAIN/docker-compose.yml" up -d --wait
Conflict. The container name "/mics-postgres-test" is already in use
```

The shared container must be **compose-managed under project `mics`** for that
command to be a no-op. Two ways it stops being so:

- **`pnpm db:test:up` run from a worktree.** Compose names the project after the
  directory, so it creates `mics-postgres-test` under the *worktree's* project
  with the *worktree's* volume — an empty database server, which looks exactly
  as if every worktree's databases had been lost. They had not; they are in
  `mics_mics-postgres-test-data`. Bring the shared container up from main's
  compose file with the project named, from anywhere:

  ```bash
  docker compose --project-name mics \
    --project-directory /path/to/main/checkout \
    -f /path/to/main/checkout/docker-compose.yml up -d
  docker inspect mics-postgres-test --format '{{range .Mounts}}{{.Name}}{{end}}'
  # expect: mics_mics-postgres-test-data
  ```

- **A hand-run `docker run` container**, for example the host-network
  workaround below. It holds the name without the labels compose looks for.

### Docker publishes the port but nothing gets through

**Check:** a throwaway container, because it separates Docker from Postgres:

```bash
docker run -d --rm --name probe -p 18080:80 nginx:alpine && sleep 3
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/   # 200 healthy, empty = broken
docker rm -f probe
```

After a reboot this machine accepted TCP connections on published ports and
forwarded no bytes: `docker-proxy` was running and the bridge was up and routed,
but the host could not reach the container subnet. `node-postgres` then times
out on every connection, which surfaces as `pnpm db:migrate` hanging with no
output, an integration suite failing in `global-setup` with `ECONNRESET`, and
`docker exec … psql` working perfectly — the last of which is what makes it
look like an application problem.

The cause was a fail-closed VPN, not Docker. A WireGuard kill switch whose
`output` chain drops everything but the tunnel drops the host's packets to
`docker0` too, and `docker-proxy` is the host talking to the container — so the
port accepts and nothing comes back. `ip route get 172.17.0.2` naming the tunnel
device instead of `docker0` is the giveaway; restarting Docker does not help.
Exempt `docker0` / `172.17.0.0/16` in the VPN (as a local or guest network),
not with a hand-added `ip rule`, which a kill switch may treat as a conflict.

That exemption covers the shared database because `docker-compose.yml` puts it
on the default bridge (`network_mode: bridge`) rather than a per-project network:
`docker0` is one fixed interface, where a project network is a `br-<id>` that is
renamed whenever it is recreated.

Until it is fixed, the shared database can run on the host network instead,
keeping the same name, volume and `localhost:5434` endpoint so that nothing
else has to know:

```bash
docker rm -f mics-postgres-test     # removes the container, never the volume
docker run -d --name mics-postgres-test --restart unless-stopped --network host \
  -e POSTGRES_USER=mics -e POSTGRES_PASSWORD=mics -e POSTGRES_DB=mics_test \
  -e PGPORT=5434 \
  -v mics_mics-postgres-test-data:/var/lib/postgresql/data \
  -v /path/to/main/checkout/docker/postgres/init:/docker-entrypoint-initdb.d:ro \
  postgres:16-alpine
```

**That container is not compose-managed**, so it breaks `setup-worktree.sh` as
the previous section describes. While it is in place, run setup with `docker
compose … up` made a no-op — the container genuinely is up — and every other
`docker` call passed through. `ensure_db` uses `docker exec` and the migrate,
seed and extension steps go over `localhost:5434`, so the rest of the script
works unchanged:

```bash
mkdir -p ~/.cache/docker-shim && cat > ~/.cache/docker-shim/docker <<'SH'
#!/usr/bin/env bash
if [[ "$1" == "compose" ]]; then
  for a in "$@"; do [[ "$a" == "up" ]] && exit 0; done
fi
exec /usr/bin/docker "$@"
SH
chmod +x ~/.cache/docker-shim/docker
cd <worktree> && PATH="$HOME/.cache/docker-shim:$PATH" bash /path/to/main/checkout/scripts/setup-worktree.sh
```

When bridge networking works again, `docker rm -f mics-postgres-test` and bring
it back with the compose command above.

### A suite fails that the worker said was green

**Check:** whether the worktree's `.env.test` has every key in
`.env.test.example`.

Setup copies the env files once, when the worktree is created. A ticket that
adds a variable updates both templates — correctly — but every worktree that
already exists keeps the copy it was given. Phase 11 added seven
(`CRON_SECRET`, the `VERCEL_*` group); a worktree created before them fails
`tests/integration/domain-recheck.test.ts` on an undefined `CRON_SECRET`, and
any worktree set up from main's stale copy inherits the same gap. Append the
missing keys from the template and check `CLERK_WEBHOOK_RELAY_TOKEN` is still
blank afterwards.

### Every agent on the machine starts dying

**Check:** `df -h /tmp`.

`/tmp` here is a RAM-backed tmpfs. Other sessions' scratch data in it — several
gigabytes once — counts against physical memory, and when it filled, the
low-memory reaper killed background processes and child terminals, and finally
the orchestrator's own shell could run nothing at all. None of that data
belonged to this repository, which is why the orchestrator did not delete it.

`herdr-core` keeps terminals alive across window closes, so a `herdr-app`
restart does not kill workers. If an OOM kill or core crash does end a worker,
filesystem work survives in its worktree: check `hc ls --all` and
`git -C <worktree> status --porcelain`, verify any commits already made, and
re-launch a worker in the **existing** worktree rather than creating a new one.
A worker that committed before review loses only its reasoning; one that had
not loses everything it had not committed, which is why the commit comes before
`/code-review`.

### Counting processes

`pgrep -f <pattern>` and `ps … | grep <pattern>` match the shell running them,
because the pattern is in that shell's own command line. A loop waiting for
"setup to finish" by counting setup processes waits forever on its own `grep`.
Check a process by its working directory instead:

```bash
for p in $(pgrep -f '[c]laude --dangerously-skip-permissions'); do
  readlink /proc/$p/cwd
done
```
