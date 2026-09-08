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
