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

## What it measures

`tests/scale/resident-registry-scale.test.ts` populates one municipality with
10,000 residents across its four barangays, and a second with 5,000 it must
never see, then drives `listResidents` — the production function, through the
production repository — three times:

| Query | What it is |
| --- | --- |
| **the list** | the first page of the registry, surname order, no term and no filter |
| **a search** | §51's one box, a name that is also a street fragment |
| **a filtered page** | §52's barangay, age group, sex and lifecycle, together |

Each of those is **two** statements — the page of rows and the total over the
same predicate — and each statement is explained and named separately, because
they do not use the same indexes and one of them is this ticket's finding.

The second municipality is there so the tenant predicate has something to
exclude. Without it every row in the table belongs to the tenant, `WHERE
municipality_id = $1` removes nothing, and a plan that had quietly stopped
applying it would measure exactly the same.

## The plans, as measured

Local Postgres 16 (`docker compose`, default `random_page_cost`), 15,000 rows,
figures from `EXPLAIN (ANALYZE)`'s own `Execution Time`.

| Query | Statement | Scan | Index | ms |
| --- | --- | --- | --- | --- |
| list | rows | Index Scan | `residents_last_name_idx` | 0.26 |
| list | total | **Seq Scan** | — | 1.68 |
| search | rows | Bitmap Heap Scan | `BitmapOr` of `residents_normalized_name_trgm_idx` + `residents_address_trgm_idx` | 3.82 |
| search | total | Bitmap Heap Scan | the same two | 3.56 |
| filtered | rows | Index Scan | `residents_last_name_idx` | 0.17 |
| filtered | total | Bitmap Heap Scan | `residents_municipality_id_barangay_id_idx` | 0.42 |

Whole-call medians over nine runs — both statements, the driver and the row
mapping — were 2.0 ms for the list, 5.1 ms for the search and 0.8 ms for the
filtered page. The suite prints this table itself on every run, green or not.

All three index families §83 names are in the plans: the composite tenant
index, the `pg_trgm` GIN indexes, and `last_name`.

**Why the row queries prefer the ordering index over a composite tenant one.**
A page is `ORDER BY last_name, first_name, id LIMIT 20`. Walking
`residents_last_name_idx` in order and stopping after twenty matching rows
beats fetching every row the filter matches and sorting them, and the planner
prices it that way. It is the right plan, and it is why "the filtered page uses
the barangay index" is true of the *total* and not of the rows.

**Which of §83's composites earn their keep, and which did not appear.** Of the
five indexes on `residents` that begin `municipality_id`, only
`residents_municipality_id_barangay_id_idx` is chosen by any of the three
queries. `residents_municipality_id_status_idx` is chosen by nothing here — the
`status` filter divides the registry into two, which the planner is right to
answer by filtering rows the tenant predicate already narrowed to, and the
`deleted_at is null` exclusion that replaces it in an unfiltered read is not in
that index at all (finding 1). `(municipality_id, date_of_birth)` likewise:
§52's age group compiles to a range over `date_of_birth`, and on the filtered
page above the barangay is the more selective half, so the barangay index wins
and the date range becomes a filter. The two `created_at` / `updated_at`
composites are not exercised, because none of the three queries #80 names
carries a registration or update date range.

That is a *report*, not a recommendation to drop anything: a filter reached on
its own — the whole municipality's seniors, with no barangay — is a different
query with a different plan, and §83's list is sized for §82's hundreds of
thousands rather than for this proof's ten. If a later slice wants those
indexes justified, the thing to do is measure the queries that would use them,
not delete them on this evidence.

## Findings

Two, both raised rather than fixed: #80 measures the queries as they stand, and
changing an index is a change to the slice that owns it.

### 1. The unfiltered total is a sequential scan of the whole table

```
select count(*) from "residents"
where "residents"."municipality_id" = $1 and "residents"."deleted_at" is null
```

```
Aggregate  (actual time=1.677..1.678 rows=1)
  ->  Seq Scan on residents  (actual rows=9697)
        Filter: ((deleted_at IS NULL) AND (municipality_id = '…'::uuid))
        Rows Removed by Filter: 5303
```

No index in §83 avoids it, and the planner is right. The
`municipality_id` prefix of `residents_municipality_id_status_idx` can find the
tenant's rows, but `deleted_at` is not in that index, so every one of them
needs a heap visit — more expensive than reading the table. An index-only scan
is impossible for the same reason.

The cost is linear in the size of the **whole `residents` table**, not in the
tenant's slice of it: the scan above read 15,000 rows to count 9,697. A single
large municipality therefore slows the first list page of every *other*
municipality on the deployment, which is the property worth escalating rather
than the 1.7 ms. At §82's hundreds of thousands of residents this is the
dominant cost of a list page, and it is paid on every page of every reader.

Two ways out, neither of them this ticket's to take:

- A partial index the count can be answered from alone — something of the shape
  `(municipality_id) WHERE deleted_at IS NULL` — which makes it an index-only
  scan over the tenant's entries rather than a read of the table. It is a new
  index, so it belongs to the slice that owns §50's list.
- Stop reporting an exact total. §50's screen says "showing 21–40 of 137";
  "of about 140", or "of many", costs nothing to compute. That is a product
  decision and not a schema one.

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

**`counts the registry with a sequential scan` fails.** That is the good
failure: finding 1 has been fixed, and the list's total now reaches an index.
Record the new plan and figure in this runbook, then replace the pinned
assertion in `tests/scale/resident-registry-scale.test.ts` with one naming the
index that now serves it.
