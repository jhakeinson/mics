# The resident code comes from a locked counter row, not a sequence

ADR-0003 settled what a resident code *is*: `RES-000123`, unique per
municipality, immutable, a display identity while the UUID v7 primary key
carries every foreign key. It did not settle where the number comes from, and
Phase 6 had to. The answer is a dedicated table, `resident_code_counters`, one
row per municipality, locked `SELECT … FOR UPDATE` inside the write
transaction that spends it.

The obvious alternative is a Postgres sequence, and it is wrong here for one
reason: `nextval` is deliberately non-transactional. A sequence hands out a
number that a rollback does not return, which is exactly the property that
makes it fast and exactly the property this identifier cannot have. A
registration refused by its own validation, by a constraint, or by a failing
audit write would burn `RES-000007` and leave the municipality's codes with a
hole in them. Nobody reading a code aloud over the phone can tell a gap from a
record they are not allowed to see, and a registry whose identifiers skip is a
registry whose staff stop trusting them. So gaplessness is a requirement, and
a counter that rolls back with the transaction is the only way to get it.

One row per municipality and not a column on `municipalities`, because a
registration must not be an update to the tenant row. That row is written by
branding, by domain assignment and by §57's archival, and making every
resident registration contend with them would be inventing a bottleneck out of
an implementation detail. It also keeps §60's scoping honest: the counter is
per municipality because the constraint is
`UNIQUE(municipality_id, resident_code)`, so the first resident of every
municipality that adopts the platform is `RES-000001` and the second tenant's
first registration cannot fail because the first tenant got there earlier.

The row is created on demand by the first registration
(`INSERT … ON CONFLICT DO NOTHING`) rather than by provisioning or by the
seed. ADR-0005's two-system provisioning already has an intermediate state to
survive; a half-provisioned municipality should not additionally be one whose
counter is missing.

## What it costs, stated rather than hidden

Two registrations in one municipality serialise on that row for the length of
one transaction. That is accepted: they are two clerks in a municipal hall,
not a write-heavy path, and neither of them fails — the second waits and takes
the next number. It is also the *point*. Without the lock both transactions
would read the same `next_value` under READ COMMITTED and the second insert
would die on the unique constraint, refusing a registration the clerk did
nothing wrong in. `tests/integration/resident-registration.test.ts` fires two
concurrent registrations at real Postgres and asserts two consecutive codes
and no failure, because nothing else would notice the lock disappearing.

The allocator depends on READ COMMITTED, which is Postgres's default and the
level this application runs at: after the conflicting insert waits for the
transaction that created the row, only a fresh per-statement snapshot sees it.
Raising the isolation level later means revisiting `allocateResidentCode`, and
the code says so where it does it.

Allocation is not exported. `@/modules/residents` exposes `registerResident`
and not `allocateResidentCode`, because a caller that could take a number
outside the registration's transaction could spend one the transaction never
returns — which is the failure this whole decision exists to prevent.

## If a municipality ever outgrows it

A single locked row per tenant is a per-municipality write ceiling. If bulk
import (§71) ever needs to insert thousands of residents at once, the answer
is to allocate a *block* of numbers under one lock and hand them out inside
the same transaction — not to switch to a sequence, which would trade the
guarantee away rather than widen it.
