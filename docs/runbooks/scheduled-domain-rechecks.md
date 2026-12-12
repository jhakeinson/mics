# Scheduled domain re-checks

The prose half of ticket #140. `vercel.json` declares the schedule and JSON
carries no comments, so this is where a reader finds the interval, the backoff,
the give-up bound and what to do when a run misbehaves.

The code is the authority for the numbers, not this file:
`src/modules/domains/recheck.ts` exports every parameter with the argument for
it, and `tests/unit/domain-recheck-schedule.test.ts` fails the gate if
`vercel.json` and the constants stop agreeing.

## What it is for

A municipality's IT team publishes the `_vercel` TXT record at four in the
afternoon. Their provider's TTL expires at eleven at night. Nobody is at a
keyboard. Without a schedule the domain sits in `PENDING_VERIFICATION` until
somebody presses "check again" — so the platform presses it.

A run does two things, and they are the same two code paths an administrator's
press goes through (`verifyDomain`, `activateVerifiedDomain`):

- a **pending** custom domain gets its DNS checked, and if the record is now
  there it is proven *and* registered with the host in the same run, so it is
  serving by the time anybody looks;
- a **verified but dark** custom domain — one #139 proved and the host then
  refused, or could not be reached about — gets its provider registration
  retried **alone**. No second DNS lookup: the proof is stored and still true.

## The schedule

| | |
| --- | --- |
| Path | `/api/cron/domains/recheck` |
| Expression | `0 0 * * *` — daily, at 00:00 UTC |
| Timezone | UTC, always. Vercel's cron timezone is not configurable. |
| Max duration | 300s — Vercel's default on every plan, and Hobby's ceiling |
| Acts on | 10 domains per run, oldest-attempt-first |
| Reads | up to 500 candidates per run |

Daily so the project deploys on Vercel's Hobby plan, which permits once-per-day
cron jobs only. On Pro or above, the expression can be tightened to `0 * * * *`
(hourly) to match the one-hour first backoff step below; on a daily schedule,
every backoff step under a day is picked up on the next day's sweep, and
administrators can still trigger on-demand checks in between.

**The "acts on" number is derived, not chosen.** One domain costs at worst a
6-second DNS lookup (`RESOLVER_TIMEOUT_MS` 3s × `RESOLVER_TRIES` 2) plus up to
three sequential 8-second calls to the host (`REQUEST_TIMEOUT_MS`) — thirty
seconds — and Vercel **does not retry a failed invocation**, so a run killed at
its deadline loses its report and never logs its closing line. Ten × thirty
seconds fits inside three hundred. Change either number and
`tests/unit/domain-recheck-schedule.test.ts` re-derives the relationship.

Reading a candidate is one row from a partial index and deciding it is a
subtraction, so backed-off domains are *free* and deliberately do not consume an
action slot — otherwise a handful of waiting domains would fill every run and
the domains that are actually due would never be reached. A run reads its whole
queue, skips what is not due, acts on ten, and reports the rest as `deferred`.

> **Hobby vs. Pro cron cadence.** On Vercel's Hobby plan a cron job runs *once
> per day* (with up to an hour timing window), and an expression more frequent
> than that **fails the deployment** rather than being throttled. `vercel.json`
> uses `0 0 * * *` so Hobby deployments succeed; upgrade to Pro before switching
> back to an hourly expression (`0 * * * *`).
> <https://vercel.com/docs/cron-jobs/manage-cron-jobs#cron-jobs-accuracy>

## The backoff

Each half of the lifecycle is counted and spaced separately, against the columns
that half owns:

| half | attempts | last attempt |
| --- | --- | --- |
| DNS proof | `verification_attempts` | `verification_checked_at` |
| provider registration | `activation_attempts` | `activation_attempted_at` |

The queue is ordered by *that* column — the one the domain's own half is spaced
by — oldest first. Sorting on the verification column alone would look
equivalent and would starve the pending domains: a provider retry never advances
`verification_checked_at`, so every verified-but-dark domain keeps a timestamp
frozen at the moment it was proved and sorts permanently ahead.

Waits double from one hour and cap at a day:

| after attempt | next attempt in | cumulative |
| --- | --- | --- |
| 1 | 1h | 1h |
| 2 | 2h | 3h |
| 3 | 4h | 7h |
| 4 | 8h | 15h |
| 5 | 16h | 31h |
| 6 | 24h | 55h |
| 7 | 24h | 79h |
| 8 | 24h | 103h |
| 9 | 24h | 127h |
| 10 | — | **given up on** |

So a domain nobody is fixing is given up on after ten attempts and about five
and a half days. The ceiling is what makes that a diagnosis rather than a
disappearance: without it the ninth wait would be eleven days and a dead
onboarding would read as merely pending for two months.

The counts include an administrator's **own presses** — #138's counter has
always counted them — so a municipality that pressed "check again" ten times in
ten minutes is given up on by the next sweep. That is the honest reading: the
platform has checked ten times and never found the record. The forced check
below is the way back.

`MINIMUM_VERIFICATION_INTERVAL_MS` (60s) is a different floor and is #138's: it
stops a *human* holding a control down from driving the resolver. The hour here
stops the *platform* driving it on behalf of somebody who is not watching.

## Giving up, and coming back

A domain out of attempts moves to a status that says so, and its last failure
reason is kept:

| from | to | booleans | reason kept in |
| --- | --- | --- | --- |
| `PENDING_VERIFICATION` | `VERIFICATION_ABANDONED` | unchanged | `verification_failure_reason` |
| `VERIFIED` | `ACTIVATION_ABANDONED` | unchanged | `activation_failure_reason` |

**The booleans do not move.** Giving up is a fact about the schedule, not about
the hostname: `is_verified` and `is_active` are what tenant resolution reads, and
a give-up that touched them would be this job deciding a municipality stops
being served. `recordGiveUp`'s predicate re-asserts both so it cannot.

Later runs do not select a given-up domain at all — the sweep's predicate
excludes `verification_given_up_at IS NOT NULL`.

**One press brings it back.** A forced on-demand check on a given-up domain
bypasses the 60-second floor, clears the give-up marker and restarts that half's
attempt count at one, so the next sweep sees a domain with a full budget. It is
self-limiting and needs no flag: the bypass exists only while the marker is set,
and the check that takes it clears the marker — so a held-down control gets one
lookup and then the ordinary floor.

## Platform subdomains take no part

Every select and every write in the job filters on
`domain_type = 'CUSTOM_DOMAIN'`. This is not tidiness. A `PLATFORM_SUBDOMAIN`
carries `is_verified: true` with a **null `verified_at`** — verified by
construction, because the platform answers for its own root domain — so a job
that read that null as "never verified" would clear the flag on every platform
subdomain in the deployment at once, and every tenant would serve a neutral 404
that reads exactly like a resolver bug.

A platform subdomain is therefore not *skipped* by this job. It is never read by
it. `tests/integration/domain-recheck.test.ts` asserts that a platform row is
byte-identical after a run and still resolves its tenant through
`resolveTenant`.

## The secret

The endpoint is the platform's and is guarded by `CRON_SECRET`.

Vercel sends the variable's value itself, as
`Authorization: Bearer <CRON_SECRET>`, on every cron invocation of a project
that declares it — so the header shape is matched, not chosen
(<https://vercel.com/docs/cron-jobs/manage-cron-jobs#securing-cron-jobs>). Use a
random string of at least 16 characters. It is read through `serverEnv()` and
compared in constant time.

Two failures, and they are deliberately different:

| | answer | means |
| --- | --- | --- |
| secret absent from the environment | `500 INTERNAL_ERROR` | **ours**: this deployment can authorize nothing |
| secret wrong or not presented | `401 UNAUTHENTICATED` | the caller is not the scheduler |

Merging them in the safe-looking direction would have a build whose variable went
missing answer "unauthorized" to Vercel's own scheduler, which reads as a secret
that needs rotating.

To trigger a run by hand:

```bash
curl -i -H "Authorization: Bearer $CRON_SECRET" https://<deployment>/api/cron/domains/recheck
```

Vercel's dashboard has a **Run** button on the Cron Jobs settings page that does
the same thing with the real secret.

## Locally

There is no local cron. Vercel does not support cron jobs under `next dev`, so a
run is triggered the way the `curl` above triggers it — against your worktree's
own port, with whatever `CRON_SECRET` your `.env` holds. A blank `CRON_SECRET`
answers 500 rather than 401, which is the correct refusal and is also how you
tell the two apart.

## Reading a run

The response body is the report: how many candidates were selected, how many
were backed off, how many were due but **deferred** to the next run, and one
entry per domain acted on with its outcome and the reason a failure failed.

`deferred` is the number to watch. A backlog draining ten an hour is fine; one
where `deferred` never falls is a queue that is not emptying, and the fix is to
raise `maxDuration` (Pro allows 800s) and the action limit derived from it. The same facts go to the structured log under one
correlation id for the whole run (§86), which is what makes the audit rows the
run wrote across several tenants and the lines beside them readable together.

Levels follow the rest of the phase: `info` for a hostname going live and for a
give-up, `warn` for a failure the municipality or their host has to act on, and
`error` for `LOOKUP_FAILED` and `PROVIDER_UNAVAILABLE` — the two that are ours.
Backed-off domains are `debug`, because on a healthy deployment nearly every
candidate is backed off and a line each would bury the handful that did
something.

Every transition the run makes is audited with a **null actor** and the recorded
role `scheduled_job` (§46) — no session decided it, and the trail says so rather
than attributing the platform's own timer to whoever last pressed a button.

## When a run aborts

The run does not catch what a transition throws. Both boundaries are contracted
not to throw — an unreachable host is `UNAVAILABLE`, a missing record is
`NO_DNS_RECORD` — so a throw is *ours*, and the deliberate case is #139's
production deployment with no `VERCEL_API_TOKEN`/`VERCEL_PROJECT_ID`, which is
identical for every domain. The run aborts, §85 answers the invocation, and the
log holds the lines for the domains already done; the next hourly sweep picks up
from there, because every transition is idempotent.

Vercel does **not** retry a failed invocation
(<https://vercel.com/docs/cron-jobs/manage-cron-jobs#cron-job-error-handling>),
so a failed run means an hour's delay, not lost work.

## Related

- `docs/runbooks/local-webhooks.md` — the other endpoint that answers without a
  session, and the wrapper this one is modelled on.
- `src/modules/domains/recheck.ts` — the parameters and the arguments for them.
- `src/lib/api/cron-route.ts` — the wrapper and the secret check.
