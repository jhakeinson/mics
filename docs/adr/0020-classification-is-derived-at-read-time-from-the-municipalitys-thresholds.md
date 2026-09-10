# Classification is derived at read time from the municipality's thresholds

§40 asks the system to derive four things about a resident — age, age group,
minor status, senior citizen status — from a date of birth, and adds that the
thresholds should be configurable. Phase 6 had to decide where those four
values live. They live nowhere. There is no classification column, no
generated column, no trigger and no nightly job: the derivation happens on the
way out of the database, from `date_of_birth`, the municipality's thresholds
and today's date on the Philippine calendar.

## Why not a column

The obvious objection is that a column would be faster to filter and sort on,
and that recomputing an age on every read is waste. Both are true and neither
decides it. What decides it is that a stored value would have **two**
invalidation triggers, one of which touches the whole table:

- **A birthday.** Every resident's age changes on one day a year, on their own
  day. There is no batch to run it in: the correct set to recompute at
  midnight is "everyone with today's month and day", and a job that missed a
  night would leave a municipality serving a 17-year-old as a minor on the
  morning of their eighteenth birthday.
- **A threshold change.** This is the one that makes a column indefensible.
  The thresholds are **per municipality** (§40, #76): a municipal
  administrator moving the senior citizen age from 60 to 65 invalidates the
  stored classification of every resident of that tenant at once. A registry
  at §82's scale would be rewriting hundreds of thousands of rows in response
  to one administrator changing one number — and would be serving wrong
  answers for however long that took.

Against that, the calculation is a subtraction and two comparisons over a
value the row already carries. The trade is not close.

The threshold half is the part most likely to be forgotten later, because the
birthday half has an obvious-looking answer ("run a nightly job") that makes
the column look feasible. It is not feasible, and this paragraph is here so
that the next person to propose the column has to argue with the tenancy
rather than with the clock.

## What is stored, and what the thresholds are

`residents.date_of_birth` is a `date` and nothing else about §40 is a column.
`tests/integration/resident-classification.test.ts` asserts that — the absence
of a column matching `age|classification|minor|senior`, and of any generated
column on the table — so the optimisation cannot land quietly.

The thresholds are `system_settings` rows, in the layering `feature_flags`
already uses for §29: a row with a null `municipality_id` is the platform
default and a row carrying one is that tenant's own value. #75 added that
scope; before it, a table-wide unique on `key` allowed exactly one
`resident.minor_max_age` on the platform, so "configurable" could only ever
have meant configurable by us. Resolution takes the municipality's row, then
the platform default, then `RESIDENT_MINOR_MAX_AGE` /
`RESIDENT_SENIOR_MIN_AGE` from `serverEnv()` — three layers, resolved per key,
so a municipality that has moved only its senior age keeps the platform's
minor age. The environment is last and is not dead: it is what a deployment
runs on before `pnpm db:seed` has ever touched it.

## The shape it is exposed in

Three seams, because three surfaces need different ones, and all three are one
implementation (`src/modules/residents/classification.ts`, pure and free of
`Date`):

- `residentClassification` / `classifyOnBasis` — a row to a reading, for the
  resident's page and the registry list.
- `classifyAge` — an age and a pair of thresholds to a group, which is where
  the boundary ages 17/18 and 59/60 are tested.
- `birthDateRangeForAgeGroup` — the same rule as a range of dates of birth,
  which is what an age-group *filter* (#79) turns into SQL against the indexed
  `(municipality_id, date_of_birth)`. Filtering by classifying in TypeScript
  would mean reading every resident of the tenant; recomputing the arithmetic
  in SQL would mean a second implementation of §40 to keep in step. A range
  keeps one implementation and hands the database two comparisons.

Resolution and arithmetic are deliberately separate.
`resolveClassificationBasis` reads the database and is exported from
`@/modules/residents`; everything that applies a basis is pure and takes no
database. **A basis is resolved once per request and applied to every row**,
which is what keeps a page of residents from becoming a page of queries — and
what keeps every row on one page classified against the same day, so a list
rendered across midnight cannot show two answers to "how old is this person".
There is no function anywhere that takes a resident and a database, so the
per-row query is not something a later ticket can write by accident.

## The calendar

"Today" is Manila's, not the server's, and the timezone is spent exactly once
— in `src/modules/residents/calendar.ts`, turning an instant into a calendar
day. Everything downstream is string arithmetic over `YYYY-MM-DD`. UTC would
be wrong by eight hours in the direction that matters: between midnight and
08:00 in Manila it is still yesterday in UTC, so a resident who turned 18
overnight would read as a minor for a working morning — reintroducing, in the
code that reads the column, exactly the staleness the column's `date` type
avoids. The Philippines observes UTC+8 countrywide with no daylight saving, so
one national zone is correct rather than a simplification.

A resident born on 29 February has their birthday on 1 March in a common year.
That convention is applied in both directions — the age calculation and the
date-range arithmetic — and the two are asserted against each other, because a
disagreement between them would be an age-group filter returning residents the
same page then labels differently.

## What is not decided here

Whether a municipality's thresholds are *coherent* — `minorMaxAge` below
`seniorMinAge` — is #76's, at the write. The read path is total and documented:
minor is asked first, so an overlapping pair reads as the younger group, and
the adult date range comes back empty, which is the same answer from the
filter's end. A read path that threw on a bad row would take a municipality's
registry down over a number.
