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

## Where each part comes from

`resolveRequestContext` in `src/modules/auth/session.ts` is the one place a
context is built. The tenant is the hostname's (§14), the actor and their role
and permissions are Clerk's, read through the SDK and never by parsing the
session token (§16.1), and the correlation id is a copy of the one
`correlationId()` already holds — a second minting site would give one request
two ids (§86).

The account-status check (CODING_STANDARDS 1.8, §56.2) read Clerk user metadata
until Phase 5, because the `users` mirror did not exist. It reads `users.status`
now. `readAccountStatus` in `src/modules/auth/account-status.ts` was written to
be the single place that changed, and it was: the body is a mirror read keyed by
the same `clerkUserId`, and the call site in `resolveSession` did not move. There
is still exactly one status check in the codebase, which is what 1.8 is for.

`actorId`, `actorRole` and the barangay a scope narrows by come from that same
mirror row (§16.2, §22.1, §46). "Resolved once per request" therefore has to mean
one mirror query, not one per question: `actorMemberships` in
`src/modules/users/actor.ts` is memoized with React's `cache`, and both the
status check and the actor row read it. An actor Clerk asserts a membership for
and the mirror has no row for is refused — `NOT_MIRRORED` — rather than served
with an invented actor and a widened scope.

That read is the codebase's one query over a tenant-owned table with no
`municipality_id` predicate, and it is a deliberate exception to
CODING_STANDARDS 1.2 rather than an oversight. It cannot carry the predicate:
§16.5's status check runs before the hostname is resolved, which is what makes
its answer the same on every hostname and useless for probing which
municipalities exist (§15). What it is keyed by instead is stricter than a
tenant — the `clerk_user_id` the *verified session* named — so the caller
supplies nothing, and every row it can return is one of that actor's own
memberships. `users_clerk_user_id_idx` exists for it. Any query answering "who
are *this tenant's* users" is a different question and takes a request context
like every other repository function.

Status is therefore read twice from that one result, and it is one rule applied
twice rather than two rules: `isActiveMembership` in
`src/modules/auth/account-status.ts` is the only place `users.status` is turned
into an answer. Actor-wide before the hostname, and against the membership that
ends up serving the request — because `users.status` is a column on a
membership, and §16.5's question is about the membership, which is not knowable
until §20 has reconciled.

Scope is possibly absent, and an absent scope resolves to no access rather than
all access (CODING_STANDARDS 1.4, §56.1). A barangay role reaches nothing until
a barangay is assigned to its mirror row, which is the correct reading of §22.1
rather than a gap.
