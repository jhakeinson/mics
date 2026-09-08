# UUID v7 primary keys, plus a human-readable resident code

Every table's primary key is a UUID v7: time-ordered so it indexes like a
sequence, but not enumerable, so a record id in a URL leaks neither row counts
nor another tenant's existence (§15, §79). `bigserial` was rejected for that
enumerability alone.

Residents additionally carry an immutable `resident_code` (`RES-000123`), unique
per municipality, because §43's duplicate-review UX and municipal staff both need
an identifier a person can read aloud. It is a display identity only; foreign
keys reference the UUID.

## Where the id is generated

In the application, by `uuidV7` in `src/lib/utils/uuid.ts`, wired to each
table's primary key as a Drizzle `$defaultFn`. Postgres only gained `uuidv7()`
in 18, and neither the Neon branches nor the local test container runs it, so a
column default could not express this portably. No dependency was added: RFC
9562's layout is a few lines, and a hand-rolled generator is directly testable
for the time-ordering the decision above rests on.

The cost is that an insert bypassing Drizzle — psql by hand, or raw SQL inside
a migration — has to supply the id itself. Accepted: every write goes through
Drizzle, and a migration that backfills rows can call `gen_random_uuid()` only
if it is willing to give up the ordering, so it should generate v7 ids in the
application instead.
