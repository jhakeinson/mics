# Runbook: the registry's scale proof

Phase 6 pushed §50's paging, §50.1's sorting, §51's search and §52's filters
into SQL behind §83's indexes. This is the check that the planner agrees
(#80) — ten thousand residents, `EXPLAIN (ANALYZE)` over the queries the
repository actually sends, and §82's budget as an assertion rather than a
hope.

It is **not** part of the pull-request gate. Seeding ten thousand rows does not
belong in CI's service container, and a plan is only meaningful against a warm
table with real statistics. So it is its own Vitest project, run deliberately:

```bash
pnpm db:test:up          # once per machine; the shared local container
pnpm db:test:migrate     # the committed migrations, over this worktree's database
pnpm test:scale
```

`pnpm test:run`, `pnpm test:unit`, `pnpm test:integration` and both GitHub
workflows do not pick it up, and `tests/unit/scale-suite-boundary.test.ts`
fails if that ever stops being true.

`pnpm test:scale` runs **two** files. The registry's proof is the whole of the
next few sections; §46's audit trail has its own, added by #105 and described
under [The audit trail's per-entity history](#the-audit-trails-per-entity-history-105).
Run one on its own with a filter — `pnpm test:scale audit-history`.

## What it measures

`tests/scale/resident-registry-scale.test.ts` populates one municipality with
10,000 residents across its four barangays, and a second with 5,000 it must
never see, then drives `listResidents` — the production function, through the
production repository — four times:

| Query | What it is |
| --- | --- |
| **the list** | the first page of the registry, surname order, no term and no filter |
| **a search** | §51's one box, a name that is also a street fragment |
| **a filtered page** | §52's barangay, age group, sex and lifecycle, together |
| **a barangay page** | the first page again, read by a barangay employee whose scope narrows it (#81) |

Each of those is **two** statements — the page of rows and the total over the
same predicate — and each statement is explained and named separately, because
they do not use the same indexes and the difference between them was this
proof's first finding.

The fourth is #81's addition and differs from the first only in *who asks*:
`actorScoped` adds `barangay_id = <the actor's>` for a barangay employee, so
their unfiltered total is a different predicate and therefore a different plan
— and it is the plan the second column of
`residents_municipality_id_barangay_id_in_circulation_idx` exists for (§22.1,
§61).

The second municipality is there so the tenant predicate has something to
exclude. Without it every row in the table belongs to the tenant, `WHERE
municipality_id = $1` removes nothing, and a plan that had quietly stopped
applying it would measure exactly the same.

The tenant's own population carries two minorities for the same reason, and
they are not interchangeable (#91). About 3% are §47's archived records, which
are soft-deleted and so are excluded by `deleted_at is null` whatever the status
test does. About 1% of the rest are §44's merged records, which are **not**
soft-deleted — that is what §44's controlled merge leaves behind — so they are
the rows only the status half of the predicate removes, and the rows that would
show #91's exclusion going missing. The merged flag is drawn from its own
generator rather than from the one every other field comes off: an extra draw
inside that loop would shift the whole sequence and re-roll the population, and
the figures below would then differ from the recorded ones for a reason that has
nothing to do with any query.

## The plans, as measured

Local Postgres 16 (`docker compose`, default `random_page_cost`), 15,000 rows,
figures from `EXPLAIN (ANALYZE)`'s own `Execution Time`.

| Query | Statement | Scan | Index | ms |
| --- | --- | --- | --- | --- |
| list | rows | Index Scan | `residents_last_name_idx` | 0.26 |
| list | total | Index **Only** Scan | `residents_municipality_id_barangay_id_in_circulation_idx` | 0.64 |
| search | rows | Bitmap Heap Scan | `BitmapOr` of `residents_normalized_name_trgm_idx` + `residents_address_trgm_idx` | 4.04 |
| search | total | Bitmap Heap Scan | the same two | 3.82 |
| filtered | rows | Index Scan | `residents_last_name_idx` | 0.26 |
| filtered | total | Bitmap Heap Scan | `residents_municipality_id_barangay_id_in_circulation_idx` | 0.41 |
| barangay | rows | Index Scan | `residents_last_name_idx` | 0.16 |
| barangay | total | Index **Only** Scan | `residents_municipality_id_barangay_id_in_circulation_idx` | 0.20 |

Whole-call medians over nine runs — both statements, the driver and the row
mapping — were 0.9 ms for the list, 5.8 ms for the search, 0.8 ms for the
filtered page and 0.6 ms for the barangay page. The suite prints this table
itself on every run, green or not.

**#91 re-measured every row of this table and moved none of them.** Excluding
§44's merged records added a clause to each of the four predicates, and the
index the two index-only counts are answered from moved with it; the scans, the
indexes and the figures are the ones above either way, which is the claim that
ticket had to make good. The `OBSERVED` constants in the suite were left where
#80 and #81 set them for the same reason — no plan changed, so there is no new
normal to record, and re-recording one machine's noise over another's would lose
the baseline the budgets are derived from.

These are one representative run. The `OBSERVED` figures the test derives its
budgets from are deliberately a little higher — the worst of several runs,
rounded up — so a figure here that is lower than the one the suite prints
beside it is the two being measured for different purposes rather than a
disagreement.

**The list row changed in #81 and the two before it are what it changed from.**
#80 measured the list's total as a `Seq Scan` at 1.68 ms and the whole call at
2.0 ms; the partial index below is why it is now an index-only scan at 0.62 ms
and the call is 0.8 ms. Finding 1 has the plans side by side.

All three index families §83 names are in the plans: a composite tenant index,
the `pg_trgm` GIN indexes, and `last_name`.

**Why the row queries prefer the ordering index over a composite tenant one.**
A page is `ORDER BY last_name, first_name, id LIMIT 20`. Walking
`residents_last_name_idx` in order and stopping after twenty matching rows
beats fetching every row the filter matches and sorting them, and the planner
prices it that way. It is the right plan, and it is why "the filtered page uses
the barangay index" is true of the *total* and not of the rows.

**Which of the tenant composites earn their keep, and which did not appear.**
Of the six indexes on `residents` that begin `municipality_id` — §83's five and
#81's partial one — exactly one is chosen by any of the four queries, and since
#81 it is the partial index rather than
`residents_municipality_id_barangay_id_idx`. It answers the municipality-wide
and the barangay-scoped totals from the index alone, and it also takes the
filtered page's total, which before #81 was the one plan §83's composite
appeared in.

**That last one is a tie rather than a defeat**, and the suite asserts it as
one. The filtered predicate carries `deleted_at is null`, so both indexes find
exactly the same rows; the partial one is smaller, so the planner prices it a
little cheaper and picks it, but the measured figure is the same either way
because the work is the heap visit the sex, the age and the status still need.
`tests/scale/resident-registry-scale.test.ts` therefore requires *a*
tenant-and-barangay index there rather than a named one — pinning the winner of
a tie would report a regression the day the statistics moved it.

`residents_municipality_id_barangay_id_idx` is therefore chosen by nothing
here, where before #81 it was chosen by one. **That is a narrower statement
than "it is now redundant", and the difference is §47.** The partial index
holds only the rows that are not soft-deleted, so a read of the *archived*
register — `status = 'ARCHIVED'`, which `residentLifecycle` deliberately does
not pair with `deleted_at is null` — cannot use it and the full composite is
what is left. This proof asks for no such page, because Phase 6's screen does
not have one; Phase 7's archive views are the queries that would settle it.

`residents_municipality_id_status_idx` is chosen by nothing either — the
`status` filter divides the registry into two, which the planner is right to
answer by filtering rows the tenant predicate already narrowed to, and the
`deleted_at is null` exclusion that replaces it in an unfiltered read is not in
that index at all, which is what finding 1 was about.
`(municipality_id, date_of_birth)` likewise: §52's age group compiles to a
range over `date_of_birth`, and on the filtered page above the barangay is the
more selective half, so a barangay-leading index wins and the date range
becomes a filter. The two `created_at` / `updated_at` composites are not
exercised, because none of the four queries carries a registration or update
date range.

That is a *report*, not a recommendation to drop anything: a filter reached on
its own — the whole municipality's seniors, with no barangay — is a different
query with a different plan, and §83's list is sized for §82's hundreds of
thousands rather than for this proof's ten. If a later slice wants those
indexes justified, the thing to do is measure the queries that would use them,
not delete them on this evidence.

## Findings

Two. #80 raised both rather than fixing either — it measures the queries as
they stand, and changing an index is a change to the slice that owns it. #81
then took the first, as the slice that owns §50's list; the second is still
open and belongs to Phase 7's bulk import.

### 1. The unfiltered total was a sequential scan of the whole table — fixed in #81

```
select count(*) from "residents"
where "residents"."municipality_id" = $1 and "residents"."deleted_at" is null
```

As #80 measured it:

```
Aggregate  (actual time=1.677..1.678 rows=1)
  ->  Seq Scan on residents  (actual rows=9697)
        Filter: ((deleted_at IS NULL) AND (municipality_id = '…'::uuid))
        Rows Removed by Filter: 5303
```

No index in §83 avoided it, and the planner was right. The `municipality_id`
prefix of `residents_municipality_id_status_idx` can find the tenant's rows,
but `deleted_at` is not in that index, so every one of them needs a heap visit
— more expensive than reading the table. An index-only scan was impossible for
the same reason.

**Why it was worth an index rather than a note.** The cost is linear in the
size of the *whole `residents` table*, not in the tenant's slice of it: the
scan above read 15,000 rows to count 9,697. A single large municipality
therefore slowed the first list page of every *other* municipality on the
deployment, which is the property worth escalating rather than the 1.7 ms. At
§82's hundreds of thousands of residents it would be the dominant cost of a
list page, paid on every page of every reader.

#80 named two ways out. **The first is what #81 built** — a partial index the
count can be answered from alone — and the second, an inexact total, was left
alone: §50's screen says "showing 21–40 of 137", and "of about 140" is a
product decision rather than a schema one.

`0011_resident_list_total_index.sql`, as #81 wrote it — `0012` has since
replaced it, and the next section is why:

```sql
CREATE INDEX "residents_municipality_id_barangay_id_not_deleted_idx"
    ON "residents" USING btree ("municipality_id","barangay_id")
 WHERE "residents"."deleted_at" is null;
```

The same statement, with it:

```
Aggregate  (cost=234.03..234.03 rows=1) (actual time=0.584..0.584 rows=1)
  ->  Index Only Scan using residents_municipality_id_barangay_id_not_deleted_idx on residents
        (cost=0.29..209.81 rows=9687) (actual time=0.011..0.351 rows=9697)
        Index Cond: (municipality_id = '…'::uuid)
        Heap Fetches: 0
```

**1.68 ms to 0.62 ms, and the whole list call from 2.0 ms to 0.8 ms** — but the
figure is the smaller half of it. `Heap Fetches: 0` is the finding actually
closing: `deleted_at is null` is the index's own predicate rather than a
condition left over for the rows, so there is nothing to recheck, the count
reads only the tenant's entries, and the cross-tenant coupling is gone. What a
municipality pays for its own list page no longer depends on how large its
neighbours are.

**Why `(municipality_id, barangay_id)` and not `(municipality_id)`, which is
the shape #80 sketched.** A barangay employee's total carries `barangay_id`
too — `actorScoped` adds it to every read they make (§22.1, §61) — so there
were two candidates, and #81 built both against this population and read the
plans rather than arguing it:

| Index | municipality-wide total | barangay-scoped total | size |
| --- | --- | --- | --- |
| `(municipality_id) WHERE deleted_at IS NULL` | Index Only Scan, 0.66 ms | Bitmap Heap Scan via `residents_municipality_id_barangay_id_idx`, 1.61 ms | 120 kB |
| `(municipality_id, barangay_id) WHERE deleted_at IS NULL` | Index Only Scan, 0.66 ms | **Index Only Scan, 0.22 ms** | 120 kB |

The pair answers the municipality-wide count exactly as well — the leading
column is the same, and a scan of it reads the same entries — and turns the
barangay employee's count into an index-only scan too. The single column
cannot: it holds no barangay to test, so the planner leaves that count on
`residents_municipality_id_barangay_id_idx` and a heap visit for each of the
2,501 rows, which is the 1.61 ms.

**And the second column is free**, which is the part worth checking rather than
assuming. Built side by side on the same population, the two candidates
measured the same 120 kB, because B-tree deduplication stores a repeated key
once with a posting list and the second column adds only eight distinct pairs
where the first has two distinct ids. A third index built the same way but on
`(municipality_id, id)` — every key distinct, so nothing to deduplicate — took
720 kB, which is what the pair would have cost if the mechanism were not doing
the work. (Both figures are a fresh `CREATE INDEX` over a loaded table; an
index created empty by the migration and then filled settles a little lower.)

So between two indexes of the same size, one answers both counts from the
index alone and the other answers one of them and leaves the narrower scope
where it was. That is what settled it; no argument about which reader is more
common was needed, and none is made.

Both halves are asserted by name in
`tests/scale/resident-registry-scale.test.ts` — "counts the registry through
#81's partial index, without touching the heap" for the first and "counts one
barangay's residents from #81's index alone" for the second, the latter being
what the second column has to lose if it ever stops earning its place.

#### The index moved with the predicate in #91, and here is what it cost not to

§44's merged records had to leave the registry before Phase 7's merge could
write one (#91), so `residentLifecycle`'s default arm grew a second clause. A
merged record is deliberately *not* soft-deleted, so `deleted_at is null` does
not remove it and the clause is a real addition rather than a restatement:

```sql
CREATE INDEX "residents_municipality_id_barangay_id_in_circulation_idx"
    ON "residents" USING btree ("municipality_id","barangay_id")
 WHERE "residents"."deleted_at" is null
   and "residents"."status" not in ('MERGED');
```

The count as it now reads — the same shape as #81's, with the second clause
absorbed into the index's own predicate and no `Filter` line left over:

```
Aggregate  (cost=232.36..232.37 rows=1) (actual time=0.637..0.637 rows=1)
  ->  Index Only Scan using residents_municipality_id_barangay_id_in_circulation_idx on residents
        (cost=0.29..208.35 rows=9604) (actual time=0.035..0.404 rows=9613)
        Index Cond: (municipality_id = '…'::uuid)
        Heap Fetches: 0
```

**Measured, rather than argued: the same query against #81's index left one
clause short.** Both indexes were built on this population and the statement
explained against each in turn. This is the second:

```
Aggregate  (cost=690.01..690.02 rows=1) (actual time=3.812..3.813 rows=1)
  ->  Seq Scan on residents  (cost=0.00..666.00 rows=9604) (actual time=0.010..3.559 rows=9613)
        Filter: ((deleted_at IS NULL) AND (status <> 'MERGED'::resident_status)
                 AND (municipality_id = '…'::uuid))
        Rows Removed by Filter: 5387
```

**0.68 ms to 3.8 ms, and finding 1 back in full** — the sequential scan itself,
reading all 15,000 rows to count 9,613, with the cross-tenant coupling that was
the reason to escalate it in the first place.

**The index is not disqualified; it stops being index-*only*, and that is what
loses it the plan.** `deleted_at is null` is still implied by the query, so the
planner may use it — forced to, with `enable_seqscan = off`, it does:

```
Aggregate  (cost=729.65..729.66 rows=1) (actual time=3.109..3.110 rows=1)
  ->  Bitmap Heap Scan on residents  (cost=119.34..705.64 rows=9604) (actual time=0.205..2.837 rows=9613)
        Recheck Cond: ((municipality_id = '…'::uuid) AND (deleted_at IS NULL))
        Filter: (status <> 'MERGED'::resident_status)
        Rows Removed by Filter: 84
        Heap Blocks: exact=294
        ->  Bitmap Index Scan on tmp_not_deleted_idx  (cost=0.00..116.94 rows=9687)
```

`status` is neither a column of that index nor in its predicate, so every one of
the 9,697 entries it finds needs a heap visit to be tested — 294 heap blocks,
and 729.65 against the sequential scan's 690.01. The planner is right to prefer
the table. Which of the two you get is a cost decision that will go either way
with the population; what is gone in both is the index-only count, and that is
the property #81 added and #91 had to keep.

That is the failure this change existed to avoid, and it is silent — every row
returned is the right row, no test in the pull-request gate touches a plan, and
the only symptom is a list page that is linear in the whole deployment again. So
the two predicates are built from one function (`residentInCirculation` in
`src/db/schema/residents.ts`, called by `residentLifecycle` and by the index
declaration beside it), `tests/unit/resident-circulation.test.ts` asserts in the
gate that the migration's `WHERE` still contains that function's exact text, and
the two index-only counts here assert `Heap Fetches: 0` rather than only the
scan type — a node that says `Index Only Scan` and then fetches a heap tuple per
row is the other shape this can take.

### 2. A bulk load silently removes the trigram indexes from the plan

This one is not a missing index. It is a property of GIN that anybody loading
this table in bulk has to know, and it was found by measuring.

A GIN index with `fastupdate` on — the default — does not insert into its tree
per row. New entries are parked in an unordered *pending list* and folded in
later by vacuum. Every scan of the index must read that whole list, and
`gincostestimate` prices it, so a large pending list makes the planner stop
choosing the index at all.

Measured here, same 15,000 rows, same query, the only difference being whether
the table had been vacuumed:

| | plan | cost | ms |
| --- | --- | --- | --- |
| after `ANALYZE` alone | Bitmap Index Scan on `residents_municipality_id_status_idx`, 10,000 rows, then filter | 935.55 | **23.3** |
| after `VACUUM ANALYZE` | `BitmapOr` of the two `pg_trgm` GIN indexes | 632.32 | **3.8** |

Six times slower, with nothing in the application changed and no error
anywhere — the search simply stops using the index it was built for. Phase 7's
bulk import, a restore from a dump, and any large batch write all leave the
table in the first state; autovacuum eventually moves it to the second.

`tests/scale/helpers/registry-population.ts` therefore ends with `VACUUM
ANALYZE`, and a deployment that bulk-loads residents should do the same before
anybody searches.

## The audit trail's per-entity history (#105)

`tests/scale/audit-history-scale.test.ts` is the second proof, and it exists
for a table with a property the registry's does not have: **`audit_logs` is
append-only and unbounded**. Nothing ever leaves it, so a per-record lookup
that scans the tenant's trail is a query that is fast for a year and then is
not — and §46's history is read from a resident's own page, on every visit.

It populates one municipality with **100,000 entries spread over 2,000
records** — fifty apiece, which is an ordinary record's worth — and a second
municipality with 50,000 it must never see, then drives
`listEntityAuditLogs` (the production function, through the production
repository) for one record's first page. As in the registry's proof that is two
statements, the page of entries and the total over the same predicate, and both
are explained and named separately.

```bash
pnpm test:scale audit-history
```

The population is written in one `INSERT … SELECT generate_series` rather than
through `writeAuditLog`, and its ids come from `md5` over the row number rather
than from `gen_random_uuid()`, so the same trail appears on every machine. It
is **not** UUID v7 and does not ascend with `created_at`, which is deliberate
and harmless: the index states both legs, and what is being measured is whether
the planner takes the order from it.

`ANALYZE audit_logs` runs before anything is read — finding 2 below, applied to
a second table. `VACUUM` is not needed here: nothing has been deleted or
updated, so there is no dead tuple to reclaim, and no assertion requires an
index-*only* scan.

### What the index is for, measured

`audit_logs_municipality_entity_idx` on
`(municipality_id, entity_type, entity_id, created_at, id)` replaces
`audit_logs_entity_idx` on `(entity_type, entity_id)`. Both plans, same 150,000
rows, same query, the only difference being which index existed:

| | plan | ms |
| --- | --- | --- |
| `(entity_type, entity_id)` | `Sort` over an `Index Scan`, with `Filter: (municipality_id = $0)` on the heap | 0.118 |
| `(municipality_id, entity_type, entity_id, created_at, id)` | `Index Scan`, no filter, no sort | 0.05 |

The milliseconds are not the point at this size and are recorded for honesty
rather than as an argument. The **shapes** are the point, and both differences
grow with the record rather than with the page:

- The old index left `municipality_id` as a heap `Filter` rather than part of
  the index condition, because it was a *suffix* of every query that exists
  rather than a prefix of any — the tenant predicate is on every read of this
  table and may not be omitted (§61, CODING_STANDARDS 1.2).
- It left a **`Sort` node** over the record's entries, because the ordering
  columns were not in it. That is the record's whole trail materialised to
  answer for twenty of it: a resident corrected weekly for ten years sorts five
  hundred rows on every page view.

The suite asserts all three — the index by name on both statements, the absence
of `Seq Scan` over `audit_logs`, and the absence of `Sort`.

### A barangay reader is the same predicate

It was not, and the change is worth knowing here because it removed a leg from
this plan. A per-entity history is `tenantOwned` plus the entity and carries
**no** `barangay_id`: the reader's scope decides which *record* they may open,
which `/api/residents/[id]/history` settles with `findResidentOrSurvivor`
before it reads any trail, and a reader admitted to a record reads the whole of
that record's history — including §53's cross-barangay merge, filed under the
municipality and under neither unit. `listEntityAuditLogs`'s docstring is the
argument, and it is CODING_STANDARDS 1.2's documented exception rather than a
lapse in it.

For this proof that means the barangay-scoped reader now sends the *same*
statement as the municipality-wide one: every leg is in the index, nothing is
left over as a heap filter, and the suite pins both halves — the plan, and that
the two readers' totals for one record agree. (The trail at large is
unaffected: `/api/audit-logs` is still `actorScoped`, so a barangay reader's
count there still adds a `barangay_id` the index does not carry.)

## The audit trail's filters (#107)

`tests/scale/audit-filter-scale.test.ts` is the third proof. Its criterion is
§46's "actor and action filters are served by indexes rather than by scanning
the tenant's trail", and it uses the same population as #105's — 100,000
entries in the tenant, 50,000 outside it — with one addition: the entries are
**attributed**, to eight mirrored staff, and every tenth is left with a null
`actor_id` and a recorded role. That last tenth is §46's real unattributable
population (Phase 3's `branding.updated` rows, everything before the users
mirror) and is what the actor filter's second branch matches.

```bash
pnpm test:scale audit-filter
```

Four indexes, and what each is for:

| index | filter it serves |
| --- | --- |
| `audit_logs_municipality_actor_idx` | `actor_id = <uuid>` — a named person |
| `audit_logs_unattributed_actor_idx` (partial, `WHERE actor_id IS NULL`) | `actor_role = …` among the entries nobody can be named for |
| `audit_logs_municipality_action_idx` | `action = …` |
| `audit_logs_municipality_barangay_idx` | `barangay_id = …`, **and** a barangay-scoped reader's whole trail |

Measured, first page of twenty, worst of several runs:

| query | page | total |
| --- | --- | --- |
| one actor's entries (10,000 matched) | 0.07 ms, `…_actor_idx` | 0.83 ms, `…_actor_idx` |
| the unattributed entries (10,000) | 0.05 ms, `…_unattributed_actor_idx` | 0.96 ms, same |
| one action (25,000) | 0.07 ms, `…_action_idx` | 2.51 ms, same |
| one barangay (25,000) | 0.06 ms, `…_barangay_idx` | 2.07 ms, same |
| a barangay reader's whole trail (25,000) | 0.06 ms, `…_barangay_idx` | 2.34 ms, same |

### Three things this proof found, none of them predicted

**A subquery is not an index condition.** The actor filter began as
`actor_id IN (SELECT id FROM users WHERE clerk_user_id = $1 AND municipality_id
= $2)` — one statement, tenant predicate carried, and apparently ideal.
PostgreSQL plans that `IN` as a **join**, drives it from `audit_logs`, and the
actor becomes a `Join Filter` over the newest-first index: one person's page
cost a walk back through everybody's, and `…_actor_idx` appeared in no plan at
all. Resolving the Clerk id in its own small statement first — a lookup on
`users_clerk_user_id_idx` returning at most one row — turns the predicate into
an equality on a constant, which the index answers directly.
`resolveAuditActorFilter` is that statement and its comment is the short
version of this paragraph.

**A count needs `VACUUM`, not `ANALYZE`.** #105's proof runs `ANALYZE` and says
`VACUUM` is unnecessary because nothing has been deleted. That is true of the
statistics and false of the **visibility map**, which only `VACUUM` sets — and
an index-only scan is only index-*only* when the map says a page is
all-visible. Until then every index entry costs a heap fetch, the planner
prices the index above reading the table, and every one of the *totals* above
came back as a parallel sequential scan of all 150,000 rows. This is finding 2
wearing different clothes: same cause, different index type, and it bites the
counts here rather than the search. `tests/scale/audit-filter-scale.test.ts`
therefore runs `VACUUM ANALYZE audit_logs`, and a deployment that bulk-loads or
restores this table should let autovacuum catch up before anybody reads a
filtered total.

**A partial index can carry a column a full one cannot.** `actor_role` is
deliberately absent from `…_actor_idx`: between `actor_id` and `created_at` it
would order a chosen person's entries by role before time and put a `Sort` back
into the common case. But the role branch's own predicate is `actor_id IS
NULL`, and a partial index absorbs exactly that into its `WHERE` — so
`…_unattributed_actor_idx` can lead with `municipality_id, actor_role` and
still close with the reader's order. Before it existed, that branch's total was
a parallel sequential scan even after `VACUUM`, because every entry the null
range found needed a heap visit to test the role. It also costs almost nothing
to maintain: every writer since Phase 5 records an actor, so the set it indexes
has stopped growing.

### What this proof deliberately does not claim

**The actor roster is O(trail).** `listAuditActors` answers "who appears in this
trail", which is what §46's actor selector is built from, and PostgreSQL has no
loose index scan — so a handful of distinct actors still costs a pass over the
tenant's entries. Two statements rather than one keep that pass inside an index
(a single `DISTINCT (actor_id, actor_role)` has to read the heap and is
answered with a sequential scan of *every* tenant's rows), and the suite pins
both plans and the wall clock against §82's page budget. It is the one read on
§46's viewer whose cost grows with the trail rather than with the page, and the
escape hatch when it matters is a recursive-CTE skip scan or a materialized
roster — neither of which is worth writing before a municipality has millions
of entries.

## When a run fails

**A named index is missing from a plan.** Read the printed plan in the failure
message — the suite prints `EXPLAIN`'s own text, not a summary. The usual cause
is a predicate that stopped being sargable: a function applied to a filtered
column, or an expression that no longer matches the one
`residents_address_trgm_idx` is *on* (`residentAddressText` in
`src/db/schema/residents.ts` is the single spelling of it, and both sides must
read it).

**A budget is exceeded.** The failure names the measured figure and the budget,
so it says by how much. Check the plan first: a budget blown by a factor is a
plan that changed, and a budget blown by a few milliseconds is a busy machine.
The budgets are deliberately loose enough that only the former fails — see the
constants in the test.

**Everything is slow and no index is named.** Vacuum the table and run again;
see finding 2.

**A total falls back to `Seq Scan`, or to an index scan that fetches heap
tuples.** Finding 1 has come back, and the assertions that name
`residents_municipality_id_barangay_id_in_circulation_idx` and the two that
require `Heap Fetches: 0` are what say so. Two ordinary causes before suspecting
the planner. The predicate may have stopped matching the index's `WHERE`: the
count is only answerable from it while the query carries the *whole* of
`residentLifecycle`'s default arm — `deleted_at is null` **and** the exclusion
of the states the registry does not circulate — so a clause added on one side
and not the other is the usual cause, and #91's subsection above measures what
it costs. A lifecycle branch that drops `deleted_at is null` reaches a different
plan by design: that is what an archived read does, and it is the one place
`residents_municipality_id_barangay_id_idx` is still the right answer. Or the
table is not vacuumed: an index-only scan needs the visibility map, so a fresh
bulk load shows heap fetches until `VACUUM` runs, which is finding 2 wearing a
different hat.

**The search stops reaching the trigram indexes and the plan names a
tenant composite instead.** Check what changed in
`tests/scale/helpers/registry-population.ts` before anything in the repository.
Every field of a row is drawn from one seeded generator in a fixed order, so a
draw added or removed inside that loop re-rolls the whole population — different
names, different addresses, a different set of rows for §51's term to match —
and the planner can pick a different shape for the search's *page* query on the
new one while the total still reaches both GIN indexes. That asymmetry is the
tell: a genuine index regression takes both statements, because they share a
predicate. This was seen once, in #91, from exactly that cause; the merged flag
is drawn from its own generator for that reason.
