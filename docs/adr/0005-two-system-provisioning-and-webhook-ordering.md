# A municipality is provisioned in two systems, with a visible intermediate state

Creating a municipality writes to MICS and to Clerk (§57), and neither record is
usable alone. The `municipalities` row is inserted as `PROVISIONING`, the Clerk
organization is created, and only then does the row become `ACTIVE` with its
`clerk_org_id`. A `PROVISIONING` municipality resolves to no tenant, so a
partial failure is a visible, retryable row rather than an orphan. Clerk-first
was rejected because a failure there leaves an organization no MICS screen lists.

The same two-system split makes the membership webhooks (§16.3) the mirror's only
writer, so they must tolerate replay and reordering: the Svix message id is
recorded in a `processed_webhook_events` ledger in the same transaction as the
mirror update, and an event older than the mirror's last applied event is
ignored rather than applied.

## Amendment: an archived municipality is not a live tenant either (#30)

`PROVISIONING` was the only status `findTenantByHostname` excluded, and #25 left
whether `ARCHIVED` should join it open — an archived tenant's records are all
retained (§47, CODING_STANDARDS 4.5), and refusing to serve them looked like a
separate decision. #30 makes it: only an `ACTIVE` municipality resolves.

Archiving is how a municipality is withdrawn (§21.4's `municipality.archive`),
and a withdrawal that left its staff and residents able to sign in and keep
writing to it would withdraw nothing. Its rows are reached through the
platform-scoped surface instead, which is keyed by `super_admin` and not by a
hostname, so nothing is made unreachable by the change.

A `PROVISIONING` municipality can also be archived, and only because of this
document: the intermediate state can be reached and stayed in, so the retry
cannot be its only exit or a Clerk outage would make an unusable row permanent.

## Amendment: how the ledger and the guard are actually built (#58)

The mirror and its webhook landed in Phase 5, and three choices are worth
recording because the document above states the requirement without fixing the
mechanism.

The ledger is `processed_webhook_events`, keyed by the Svix message id as its
primary key and claimed with `on conflict do nothing` inside the same
transaction as the mirror write (`applyMembershipEvent`). Claiming rather than
reading-then-inserting, because two concurrent deliveries of one message would
both pass a read; the unique index is the only thing that can decide between
them.

The ordering guard is `users.last_event_at`, holding the Clerk `updated_at` of
the last event applied to that membership, compared in the `setWhere` of a
single upsert. One statement rather than a select-for-update followed by a
write, so there is no window between the comparison and the change, and
Postgres reports a suppressed `do update` by returning no row — which is how
"this event was stale" is observed rather than guessed. Strictly older is
ignored; an event with the same stamp is applied, since it carries the same
facts.

Because it is an upsert on all three event types, reordering *across* types is
covered by the same mechanism: an `organizationMembership.deleted` that
overtakes its own `created` inserts the closed-out row, and the `created`
behind it is then the older event and is ignored. The final state is right
either way round, and there is no separate insert path to keep in step.

One deliberate asymmetry: an event naming an organization no municipality
claims rolls the ledger claim back rather than recording the delivery as
handled. Provisioning spans two systems, so a first membership can genuinely
arrive before the `municipalities` row carries its `clerk_org_id`, and marking
that event processed would leave the mirror missing a member permanently.
Svix's redeliveries are the retry.

An event type this phase has no writer for — `user.*`, `organization.*` — is
the opposite case and *is* recorded, because nothing about the current
deployment can make it applicable. That is a claim about this phase and not
about the endpoint: a later phase that begins mirroring those events needs its
own backfill from Clerk, not these swallowed deliveries.

Two gaps are accepted rather than solved, and named here so the phase that
needs them does not rediscover them:

* Svix retries a delivery a finite number of times and then stops. A membership
  whose organization is unclaimed for longer than that window is absent from
  the mirror with nothing left to redeliver it. The reconciliation that closes
  this — read the memberships of an organization from Clerk and upsert them —
  belongs with §56's user management, which has an operator to run it and a
  screen to show the result.
* A payload that claims to be a membership event and does not fit the shape is
  refused before the ledger claim, so it is retried until Svix gives up. That
  is the wanted loudness: the signature proved Clerk sent it, so the shape
  changing is a contract change between Clerk and us, and the alternative —
  swallowing it as processed — would lose the membership silently instead.

## Amendment: the first of those two gaps is closed by a command (#62)

The reconciliation the previous amendment deferred is built, and it is a command
rather than the screen that amendment imagined: `pnpm db:mirror:check` and
`pnpm db:mirror:reconcile`. It re-reads a municipality's Clerk organization,
compares the memberships against the mirror, and converges — a membership with
no row gets one, a drifted role is corrected, and a membership Clerk no longer
has is closed out by status rather than deleted (§47,
CODING_STANDARDS 4.5). §56's user-management surface can call it later; nothing
about it needs a screen first, and a repair tool that arrives with the phase
that broke the mirror is worth more than one that waits for a button.

Three choices are worth recording.

**It shares the webhook's upsert, including the ordering guard.** The plan is
computed from a read of both sides, so a webhook that lands between the read and
the write leaves the row holding a newer event; the guard suppresses the repair
and the run reports the step as `SUPERSEDED` rather than as applied. That is why
a close-out is stamped with the moment the *Clerk read* began rather than with
the write's own clock — a membership created after the read has a later
`updated_at`, so its `created` webhook beats the close-out, which is the right
way round. Stamping the close-out with `now()` would deactivate a membership
that exists.

**It converges on Clerk only where Clerk is the authority.** `barangay_id` is
MICS's (§22.1) and is absent from the write by construction. `users.status` is
MICS's too, and this is the sharper case: §56.2's deactivation sets the status
*and* revokes the Clerk membership, so Clerk still holding a membership MICS
deactivated is exactly the half-done state a repair would meet — and converging
on Clerk there would return a closed account to active. So the reconciliation's
writer inserts `ACTIVE` and, on an existing row, leaves `status` alone.

An inactive row against a present Clerk membership has two histories and the
command cannot distinguish them: a deactivation whose Clerk revoke never
landed, or a member legitimately removed and later re-invited whose `created`
webhook was among the lost ones. The first wants the row; the second wants
Clerk. Converging would repair the second by undoing the first, and reinstating
a closed account is much the worse failure, so neither is chosen — the notice
(`CLERK_HAS_A_CLOSED_MEMBERSHIP`, named for the observation rather than for
either cause) states both readings and a human resolves it in one system or the
other. That is the one repair this command deliberately declines to make, and
it is why a notice exits non-zero even after a successful `--apply`: a state the
mirror cannot repair its way out of, reported to an unattended caller as
success, would be hidden from exactly the reader the command exists for.

**It is not reachable from a request, and that is pinned rather than assumed**
(`tests/unit/mirror-reconciliation-boundary.test.ts`). It takes a municipality
id no hostname vouched for, and it is the only writer of a mirror row with no
signed Clerk delivery behind it; as a route handler it would breach
CODING_STANDARDS 1.1 twice over. A later phase that wants a button changes that
file in the same commit, having decided what permission gates it.

It writes no audit row, for the reason the webhook writes none: the mirror is a
read model, and §46 audits the actions that use it. The run's report is the
record, which is why the report carries the steps whole — "one role corrected"
is a repair, and a promotion nobody made is an incident, and only the second
reading survives if the step does.

The second gap the previous amendment named — a malformed membership payload
retried until Svix gives up — is untouched and still open.
