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
