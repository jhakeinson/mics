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

## When a dispatch does not come up

Everything below happened during Phase 11 (#12), several times each, and every
one of them read at first as a problem with the ticket or with the
orchestration. None was. The check that tells them apart comes first in each.

### The worker's branch is missing the work it depends on

**Check:** `git -C <worktree> log --oneline -1` right after `worker-start`.

`--worktree new-child` sets Orca's *lineage* to the orchestrator's worktree, but
git bases the branch on the repository's default base — `origin/main` — not on
the orchestrator's `HEAD`. From the second wave on, that means every worker
comes up without the tickets already merged. It happened on every wave.

Repair it before the worker writes anything, and only on a clean tree:

```bash
W=/path/to/worker/worktree
git -C "$W" status --porcelain | wc -l              # must be 0
git -C "$W" merge --ff-only "$(git rev-parse HEAD)"  # the orchestrator's HEAD
```

Then confirm a file only the merged tickets introduced actually exists — not
just the commit id — and tell the worker, by mail *and* `terminal send`, that
its base was repaired and that it must not merge or rebase anything itself.
Workers that were not told blocked on `ask` over it.

### `worker-start` fails at `agent_readiness`

**Check:** the receipt's `setup` field.

- **`setup: running`** — the repository uses `wait-for-setup`, and the readiness
  window closed while `setup-worktree.sh` was still working. Read the setup
  terminal before doing anything; a failure in setup is the usual real cause
  (see "Setup stops before it allocates anything" below).
- **`setup: not_applicable`** (a reused worktree) — the agent itself did not
  start. The terminal sits at `❯ claude '--dangerously-skip-permissions'` with
  no process behind it, and a status line under the prompt names the cause:

  ```
  -- MULTILINE -- (RET or C-m: insert a newline, C-j: run)
  ```

  That is a shell-configuration problem, not an Orca one, and the next
  section is the cause, the fix and the workaround.

**Mind the circuit breaker.** Three failed dispatches on one task mark it failed
for good, and every `worker-start` that dies at readiness counts. Prove the
launch path works before spending an attempt — with the `--command` probe in the
next section, **not** with `terminal send --text … --enter`, which succeeds in
exactly the shells where an agent launch fails.

A failed dispatch leaves the task `failed`, and an abandoned one leaves it
`blocked`; neither is startable. `orchestration task-update --id <task> --status
ready` puts it back, which is the explicit-recovery use the command exists for.

### An agent's launch command is typed and never runs

**Check:** the `-- MULTILINE --` line above, in `terminal read` output or on
screen. It comes from **ble.sh**, the Bash line editor, and it means the edit
buffer holds a newline that should have been an Enter.

**Orca is not at fault, though it looks exactly as if it were.** Orca delivers a
startup command as a bracketed paste followed by a separate carriage return —
`ESC[200~<command>ESC[201~` then `\r` — which is correct. It writes all of that
in one burst. ble.sh's emacs keymap binds Enter to
`accept-single-line-or-newline`, and that widget declines to run a line when
input is still arriving faster than a person types: if the burst still holds
`bleopt accept_line_threshold` characters or more when the Enter is processed
(default `5`), ble.sh assumes the Enter is part of a paste and inserts a newline
instead (`ble-edit/is-single-complete-line`). The buffer is now two lines, so
every later Enter — Orca's, or one sent by hand — adds another line and runs
nothing.

It survives an app restart and reproduces on fresh terminals because the shell
configuration does. It also stops Orca resuming an agent session after a restart,
which is the same launch path. A plain terminal driven with `terminal send --text
… --enter` is unaffected because there the Enter arrives on its own.

**The fix is one line in `~/.blerc`**, scoped to the shells Orca types into:

```bash
[[ ${__orca_ready_marker-} ]] && bleopt accept_line_threshold=-1
```

Two details make that the right switch, and both were found the hard way:

- Orca marks those shells with `ORCA_SHELL_FEATURES=markers,ready,identity` in
  the environment, **but its own `--rcfile` wrapper unsets that variable in its
  first lines, before `~/.bashrc` runs** — so gating on it never matches. The
  same wrapper sets the plain shell variable `__orca_ready_marker=1` beforehand,
  and that one *is* visible to `~/.bashrc` and `~/.blerc`. A terminal opened by
  hand never has it. It is an Orca internal: if an Orca release renames it, the
  symptom returns and nothing else breaks.
- A negative threshold disables the check without unloading ble.sh, so the
  terminal a person opens keeps the editor exactly as configured.

Prove it on the launch path itself, because nothing else exercises it:

```bash
rm -f /tmp/orca-launch-ok
orca-ide terminal create --worktree "<repoId>::<worktree path>" --command 'touch /tmp/orca-launch-ok'
# the file appears within seconds with the fix; never without it
```

On this machine that probe failed without the line, ran with it, failed again
with the line removed, and ran when it was restored. Two fixes that look right
and are not: rebinding Enter to `accept-line` does not reach this check, and
turning bracketed paste off (`bleopt term_bracketed_paste_mode=`) would make
every multi-line paste a person makes run line by line.

Until the shell is fixed, start the agent in a plain terminal yourself and
attach the task to it:

```bash
H=$(orca-ide terminal create --worktree "<repoId>::<worktree path>" --json | jq -r '.result.terminal.handle')
orca-ide terminal send --terminal "$H" --text "claude --dangerously-skip-permissions" --enter
# wait until the TUI is up — the process's cwd should be the worktree
orca-ide orchestration worker-start --task <id> --worktree "<repoId>::<worktree path>" --terminal "$H"
```

Both `--worktree` and `--terminal` are needed: `--terminal` alone resolves the
worktree to the *caller's*, and fails `terminal_worktree_mismatch`.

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
low-memory reaper killed background processes, the Orca app restarted
repeatedly (each restart abandoning every live dispatch), and finally the
orchestrator's own shell could run nothing at all, because Claude Code writes a
small file to `/tmp` for every command. None of that data belonged to this
repository, which is why the orchestrator did not delete it.

After an Orca restart, a dispatch reads `ready` but carries the previous
`runtime_epoch`, and its terminal is gone from `terminal list`. Filesystem work
survives: tar the paths from `git status --porcelain` before anything else, then
`worker-abandon`, `task-update --status ready`, and `worker-start` against the
**existing** worktree id rather than `new-child` — a new child discards the
uncommitted work and the repaired base. A worker that committed before review
loses only its reasoning; one that had not loses everything it had not
committed, which is why the commit comes before `/code-review`.

A worker that finishes its work but dies before `worker_done` leaves its task
`ready`. Verify its commits against the tree yourself, merge, and record the
provenance rather than pretending the report arrived:

```bash
orca-ide orchestration task-update --id <task> --status completed \
  --result '{"recovery":"dispatch abandoned on restart; commits verified and merged by the coordinator"}'
```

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
