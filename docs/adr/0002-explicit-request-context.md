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
