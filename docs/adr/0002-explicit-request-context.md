# Tenant and actor travel as an explicit RequestContext

Isolation rests on every tenant-owned query carrying `municipality_id`, and every
barangay-scoped one carrying `barangay_id` (CODING_STANDARDS 1.2). We resolve the
hostname's tenant, the Clerk actor and their scope once per request into a
`RequestContext`, and pass it as the first parameter of every module and
repository function, so omitting it fails to compile.

## Considered Options

- **Ambient context** read inside repositories via a cached accessor. Less
  plumbing, but a query with no tenant predicate still type-checks — the exact
  defect the rule exists to prevent — and unit tests need a faked request.
- **Postgres row-level security** keyed on a session variable. The strongest
  guarantee, but it needs a session-scoped connection, which the `neon-http`
  driver and the pooler do not give us (§4.3, §4.4).

## Where each part comes from, in Phase 2

`resolveRequestContext` in `src/modules/auth/session.ts` is the one place a
context is built. The tenant is the hostname's (§14), the actor and their role
and permissions are Clerk's, read through the SDK and never by parsing the
session token (§16.1), and the correlation id is a copy of the one
`correlationId()` already holds — a second minting site would give one request
two ids (§86).

The account-status check (CODING_STANDARDS 1.8, §56.2) reads Clerk user
metadata rather than `users.status`, because the `users` mirror is Phase 5. This
is a deliberate, temporary deviation from a MUST: 1.8 exists so a deactivation
beats session-token refresh, and metadata is written server-side and read on
every request, so it beats it too — but it is not yet the authority 1.8 names.
`readAccountStatus` in `src/modules/auth/account-status.ts` exists to be the
single place that changes: Phase 5 replaces its body with a `users.status` read
keyed by the same `clerkUserId` and moves no call site.

Scope is possibly absent from the start, and an absent scope resolves to no
access rather than all access (CODING_STANDARDS 1.4, §56.1). A barangay role
therefore reaches nothing until Phase 5 assigns it a barangay, which is the
correct reading of §22.1 rather than a gap.
