# Runbook: the registry's scale proof

## Phase 12: production-size proof (#13)

The sections below this one are the **historical 10,000 + 5,000 baselines**,
not evidence for hundreds of thousands. The additive production-size harness
uses the same seeded registry generator at **300,000 + 150,000 residents**, with
**40 barangays per tenant** and **30,000 + 15,000 duplicate pairs**. The logical
fields and seed are repeatable; UUIDv7 identities are freshly allocated.

### Safe, repeatable invocation

**Never run this concurrently with a suite truncating the same database.** The
production harness refuses the shared `mics_test` database and every hosted
endpoint **before migration or seeding**. It only accepts the explicitly named,
isolated local database below, on the existing local test container. Get the
lead's approval before creating it. Do not point a scale test at Neon.

```bash
# Once, after confirming this exact database does not already exist:
docker exec mics-postgres-test createdb -U mics mics_test_phase12_scale

DATABASE_URL=postgresql://mics:mics@localhost:5434/mics_test_phase12_scale \
DATABASE_URL_UNPOOLED=postgresql://mics:mics@localhost:5434/mics_test_phase12_scale \
TEST_DATABASE_URL=postgresql://mics:mics@localhost:5434/mics_test_phase12_scale \
pnpm test:scale:production
```

For a **seed-only command**, use the same three explicit URLs and append
`-t "seeds the repeatable production population"` to `pnpm test:scale:production`.
It still migrates, truncates, generates and validates the complete population,
but leaves an existing full measurement artifact untouched.

The three URLs must be explicit and identical. The production setup preserves
these URLs across the ordinary test dotenv loader (which otherwise overrides
shell values with `.env.test`). It enables the real process cache with its
30-second TTL rather than `.env.test`'s zero TTL. Migrations use the same
isolated local endpoint. Each run **truncates and reseeds that database** and
vacuum-analyzes after bulk loading. It never changes the shared environment
files. This config is separate from both `pnpm test:run` and `pnpm test:scale`.

### Coverage and measurement boundaries

[The production suite](<../../tests/scale/production-scale.test.ts>) captures
SQL at the real driver's entry point and passes the captured parameters to
`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`. It retains raw plans (including
buffer reads, actual row counts, residual filters and index conditions),
indexes, database execution time, and seven warm whole-call samples per read.

- Registry page **and total** for list, trigram search, active, archived,
  senior, registration date, modification date and barangay scope.
- Every municipal and barangay dashboard aggregate, including duplicates,
  distributions and puroks.
- **All ten report keys**, under both municipal and barangay scope, enforced
  against the production closed report-key tuple. This includes both
  age-by-barangay reports whose covering-index gap Phase 10 identified.
- Export **count and CSV stream**, for the whole tenant, a large filtered set
  and a term search. The stream records first/middle/last page plans,
  row-count agreement, bytes, first byte and last byte, and sampled process RSS.
  RSS includes retained V8/driver state and is not a bounded-memory proof. The
  first byte is the CSV header, before resident SQL, not first-resident latency.
- Closed-loop read workers at concurrency 1, 10 and 25, twenty iterations each,
  alternating two tenants and mixing list/search/dashboard/report reads.
  Each simulated request uses a **fresh context object**, evaluates the real
  accessor through OpenFeature's PostgreSQL provider, and checks opposite
  tenant flag values. Cache stats and actual feature-store SQL must agree;
  a cached safe-default failure cannot silently count as success. Reports
  include request/flag p50/p95/p99, throughput, failures, cache hit rate and
  sampled pool connection/queue peaks.

These are **local pooled repository + CSV-composition measurements**, not
HTTP/API/SSR, authenticated browser, hosted Neon HTTP/PgBouncer or Vercel
measurements. Pool queue peaks are sampled at dispatch/completion and can miss
shorter transients. Single-process warm-cache figures cannot predict hit rates
across serverless instances. §82 specifies scale, not a numeric latency SLA;
this harness does **not invent one** or reuse 10k timing thresholds for 300k.
The legacy suites retain their own measured timing and plan assertions.

The complete evidence is written to
[the scale results](<phase12-scale-results.json>) on every run, including a
partial run that reaches teardown. Its measured timestamp, machine and
PostgreSQL settings are part of the evidence. Inspect test failures as well as
the artifact: an artifact's presence alone does not mean every test passed.

### Measurements and findings

The approved pre-index run completed successfully on **2026-10-26 UTC**, and the
post-migration full suite (`0027_dizzy_sentinel.sql`) completed on **2026-10-26T19:44:53Z**
([phase12-scale-results.json](<phase12-scale-results.json>)):
PostgreSQL 16.13, Node 24.5, Ryzen 7 8845HS (16 logical CPUs), 24.9 GB host RAM,
128 MB PostgreSQL shared buffers, default `random_page_cost=4`. Bulk population
took **79.4–83.5 s**. The full before-index run and controlled candidate comparison
are retained in [the before-index evidence](<phase12-scale-before-index.json>).
Host contention and cache warmth affect timings; these are local observations,
not production capacity promises.

| Operation (post-migration 0027) | Whole-call median (ms), seven warm calls |
| --- | ---: |
| Registry first page + exact total | 8.26 |
| Trigram search + exact total (`santos`) | 177.71 |
| Active / archived page + total | 13.93 / 5.10 |
| Seniors / registration / update filter page + total | 6.19 / 4.86 / 4.68 |
| Municipal total / age groups / sex / civil status | 7.84 / 10.69 / 10.56 / 12.30 |
| Population by barangay | 40.89 |
| Minors / senior citizens by barangay (municipal) | 39.80 / 39.81 |
| Minors / senior citizens by barangay (barangay-scoped) | 1.24 / 1.23 |

| Export (post-migration 0027) | Residents | Bytes | Statements | CSV completion |
| --- | ---: | ---: | ---: | ---: |
| Whole circulating tenant | 288,214 | 25,964,222 | 289 | 4.76 s |
| Active female residents | 143,941 | 13,120,115 | 144 | 2.37 s |
| Term search (`santos`) | 11,709 | 1,026,534 | 12 | 2.36 s |

The export's pre-byte **count is measured separately**: whole-tenant count
uses the existing partial index, filtered count the sex covering index, and
term count both trigram GIN indexes. The term export repeatedly pays for a
trigram candidate scan and sort on each keyset page (sampled page database
execution 169–201 ms); it is not the same throughput as an unsearched export.
No claim is made about a universal maximum export or function deadline.

| Concurrent workers (post-migration 0027) | Requests | req/s | Request p95 / p99 ms | Flag p95 ms | TTL hit rate | Store SQL | Sampled pool queue peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 20 | 33.83 | 75.63 / 87.74 | 2.58 | 90% | 2 | 0 |
| 10 | 200 | 95.16 | 270.72 / 319.57 | 0.37 | 99% | 2 | 8 |
| 25 | 500 | 102.02 | 512.62 / 675.23 | 0.55 | 99.6% | 2 | 38 |

All three had **zero failures**, two cold tenant misses, no TTL expiry or
entry eviction, and at most ten pool connections. This short, warm-process
run demonstrates pooling contention: throughput nearly plateaus at 25 workers
while tail latency and queue length rise. A larger connection pool is **not**
a demonstrated fix. These requests alternate tenants and perform real flag
checks with opposite expected values; they are not mock-provider timings.

#### Measured index decision: age group crossed with barangay

Phase 10's suspected coverage gap is real. Municipal minors/seniors-by-barangay
used a sequential scan of **all 450,000 resident rows** before grouping the
tenant's 288,214 circulating records. The controlled comparison on identical
rows measured the minors aggregate at **179.97 ms / 13,225 root buffers**.
A partial `(municipality_id, barangay_id, date_of_birth)` index changed it to
an **Index Only Scan, zero heap fetches**, **59.70 ms / 2,043 buffers** on its
first new-index read (including 1,939 physical shared-buffer reads; the
separately executed warm text plan was 50.79 ms). The barangay-scoped
aggregate changed **4.11 → 1.26 ms**, **4,999 → 54 buffers**.

The index costs **23 MB** on this fixture. Existing list/count and
population-by-barangay plans retained their narrower indexes. The schema and
[migration](<../../src/db/migrations/0027_dizzy_sentinel.sql>) now declare it;
production tests pin its name and zero heap fetches for both demographic
reports under both scopes. Timing is recorded, not asserted. To repeat the
controlled comparison on an already populated isolated database, run
`pnpm exec tsx tests/scale/compare-age-index.mts` with the same three explicit
URLs. That script temporarily drops/recreates **only this secondary index**;
reserve the database against all other use first. It requires the recorded
population still to exist, since it replays its captured UUID parameters.

#### Remaining costs, not hidden behind a blanket scan ban

- **Data quality:** 290.45 ms database execution, scanning the resident heap
  (13,217 resident buffers) to inspect address/date/id values for the tenant's
  288,214 circulating rows. The non-sargable rules require those values; the
  tenant is two thirds of the table, so visiting most heap pages through a
  bitmap need not be cheaper. No simple date index covers the address rules,
  and a wide, rule-specific covering index was **not** justified here.
- **Potential duplicates:** the count is index-served (17.13 ms); its wide
  row projection uses a parallel resident scan (52.99 ms). Three workers each
  kept about 96,071 and rejected 53,929 rows. The active-pair index covers
  ids/scope, not the names/date projection. This is an honest O(table) read at
  this population and selectivity, not a claim that the indexed count fixes
  the report's row statement. Rework would need measured alternatives, not an
  arbitrary ban on sequential scans or a wide PII index added speculatively.
- **Ordering index:** the list's 20 rows still require thousands of surname
  entries plus an incremental sort because only the first ordering column is
  indexed. The full plans expose actual rows and filtering; an index's mere
  presence is not proof of O(page-size) work.
- Scanning the tiny `barangays` table is expected and is not treated as a
  resident-registry regression. Existing DOB, created-at and updated-at
  composites are exercised separately rather than declared redundant from an
  unfiltered page's plan.

The post-migration full-run evidence is linked above; compare its timestamp
and plans with the preserved pre-index run. Hosted HTTP/SSR load remains a
separate proof owned by the lead, not something these repository figures
pretend to measure.

---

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

`pnpm test:scale` runs **five** files, and the registry's proof is only the
first of them. §46's audit trail has two — the per-entity history (#105) and
the filters (#107) — §48's dashboard has one (#124), and §54's export has one
(#131). Each is described in its own section below:

| File | Section |
| --- | --- |
| `resident-registry-scale.test.ts` | the next few sections (#80, #81, #91) |
| `audit-history-scale.test.ts` | [The audit trail's per-entity history](#the-audit-trails-per-entity-history-105) |
| `audit-filter-scale.test.ts` | [The audit trail's filters](#the-audit-trails-filters-107) |
| `dashboard-scale.test.ts` | [The dashboard's aggregates](#the-dashboards-aggregates-124-125) |
| `resident-export-scale.test.ts` | [The registry export](#the-registry-export-131) |

Run one on its own with a filter — `pnpm test:scale dashboard`.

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

## The dashboard's aggregates (#124, #125)

`tests/scale/dashboard-scale.test.ts` is the fourth proof, and §48's dashboard
is the surface where a sequential scan costs the most and shows the least.
Every figure on it is an aggregate — a count of a municipality, a distribution
across it, a grouping below a barangay — and not one of them returns a row a
reader could notice was missing. A figure computed by reading the whole table
looks exactly like a figure computed from an index, is identical on the
integration suite's seven-row roster, and fails nothing anywhere in the
pull-request gate.

It uses the registry's own population unchanged — 10,000 residents in the
tenant and 5,000 outside it, the same archived and merged minorities, the same
fixed `SCALE_AS_OF` — because a dashboard figure and a list total are the same
predicate reached from two places and measuring them against two populations
would make the one comparison worth having impossible. One table is added:
§44's backlog, 1,000 candidate pairs with a third of them still pending
(`tests/scale/helpers/duplicate-backlog-population.ts`), because §48's
"Potential duplicates" is the one card whose aggregate is neither
`@/modules/dashboard`'s nor over `residents`.

```bash
pnpm test:scale dashboard
```

Fifteen aggregates are measured: the eleven §48 puts on a municipal reader's
page, and the five §49 reads differently for a barangay reader — the total,
the age groups, the sex distribution, the duplicates card and the puroks —
four of which are the same function measured twice under two scopes.

### The plans, as measured

Local Postgres 16 (`docker compose`, default `random_page_cost`), 15,000
residents and 1,000 candidate pairs, figures from `EXPLAIN (ANALYZE)`'s own
`Execution Time`.

| Aggregate | Scan | Index | ms |
| --- | --- | --- | --- |
| total residents | Index **Only** Scan | `residents_municipality_id_barangay_id_in_circulation_idx` | 0.65 |
| archived records | Index **Only** Scan | `residents_municipality_id_status_idx` | 0.04 |
| age groups | Index **Only** Scan | `residents_municipality_id_date_of_birth_in_circulation_idx` | 0.89 |
| by sex | Index **Only** Scan | `residents_scoped_sex_in_circulation_idx` | 0.78 |
| by civil status | Index **Only** Scan | `residents_scoped_civil_status_in_circulation_idx` | 0.80 |
| active barangays | Bitmap Heap Scan | `barangays_municipality_id_idx` | 0.02 |
| by barangay | Nested Loop + Index **Only** Scan | `barangays_municipality_id_idx`, `residents_municipality_id_barangay_id_in_circulation_idx` | 1.6-2.9 |
| new registrations | Index Scan | `residents_municipality_id_created_at_idx` | 0.09 |
| recently updated | Index Scan | `residents_municipality_id_updated_at_idx` | 0.08 |
| potential duplicates | Merge Join + Index **Only** Scan ×2 | `duplicate_candidates_municipality_id_status_idx`, `residents_municipality_id_id_barangay_id_active_idx` ×2 | 0.64 |
| a barangay's total | Index **Only** Scan | `residents_municipality_id_barangay_id_in_circulation_idx` | 0.17 |
| a barangay's age groups | Bitmap Heap Scan | `residents_municipality_id_barangay_id_in_circulation_idx` | 0.40 |
| a barangay's by sex | Index **Only** Scan | `residents_scoped_sex_in_circulation_idx` | 0.22 |
| a barangay's potential duplicates | Merge Join + Index **Only** Scan ×2 | `duplicate_candidates_municipality_id_status_idx`, `residents_municipality_id_id_barangay_id_active_idx` ×2 | 0.33 |
| by purok | Bitmap Heap Scan | `residents_municipality_id_barangay_id_in_circulation_idx` | 1.06 |

The suite prints this table itself on every run, green or not, with the
whole-call median beside each statement.

Three things are worth reading off it before the findings.

**#81's partial index answers five of the fifteen**, which is more of this
dashboard than any other index and more than it was built for: §50's list total
was one query, and the barangay column it grew for one reader. Most §49 figures
land on it, because `actorScoped` binds both of its columns for a barangay
reader and there is then nothing left to reach — the exceptions are the two
cards #125 gave indexes of their own.

**The archived card is the one count that cannot use it**, and that is the
demonstration §83's non-partial composites were waiting for. §47's archive
*is* the soft delete, so `residentsArchived` carries precisely the predicate
#81's index excludes; `residents_municipality_id_status_idx` answers it from
the index alone instead. An index that looked redundant after #81 has a query
that needs it.

**Every figure is index-served, and two of them only became so after this
proof was first written.** #124 recorded the sex and civil-status cards as
sequential scans it had decided not to fix, and the duplicates card's access to
the register as a cost it had decided not to take a view on; #125 took both
decisions. Findings 3 and 4 below are those, and "What this proof deliberately
does not claim" is what is left.

### Finding 1: the age-group card was a sequential scan of the whole table

§48 asks how a municipality divides into §40's three groups, and
`countResidentsByAgeGroup` asks it as one statement: three
`count(*) filter (where date_of_birth …)` over the tenant's residents in
circulation, with the thresholds already turned into ranges of dates of birth
before the statement is sent (`birthDateRangeForAgeGroup`). The ranges are in
the aggregates and **not** in the `WHERE`, so what the statement needs is every
in-circulation resident's date of birth and nothing else.

As #124 first measured it:

```
Aggregate  (cost=834.07..834.08 rows=1) (actual time=1.906..1.906 rows=1)
  ->  Seq Scan on residents  (cost=0.00..666.00 rows=9604) (actual rows=9613)
        Filter: ((deleted_at IS NULL) AND (status <> 'MERGED') AND (municipality_id = '…'))
        Rows Removed by Filter: 5387
```

This is finding 1 of #80 in a second query, and for the same reason.
`residents_municipality_id_date_of_birth_idx` holds exactly the two columns the
statement reads and still could not answer it: it is not partial, so
`deleted_at` and `status` are not in it, every entry found would need a heap
visit to be tested, and the planner priced that above reading the table. #81's
partial index cannot help either — it carries no date of birth.

**Why it was worth an index rather than a note**, which is the same argument
#81 made: the cost is linear in the *whole* `residents` table and not in the
tenant's slice of it. The scan above read 15,000 rows to count 9,613, so one
large municipality's dashboard reads every other municipality's residents on
every load.

`0021_residents_age_group_index.sql` is the partial twin, built in the schema
from the same `residentInCirculation` the repository composes its predicate
from, so the two cannot drift into the state #91 documents:

```sql
CREATE INDEX "residents_municipality_id_date_of_birth_in_circulation_idx"
    ON "residents" USING btree ("municipality_id","date_of_birth")
 WHERE "residents"."deleted_at" is null
   and "residents"."status" not in ('MERGED');
```

The same statement, with it:

```
Aggregate  (cost=524.43..524.44 rows=1) (actual time=1.533..1.533 rows=1)
  Buffers: shared hit=46
  ->  Index Only Scan using residents_municipality_id_date_of_birth_in_circulation_idx
        (cost=0.29..356.36 rows=9604) (actual rows=9613)
        Index Cond: (municipality_id = '…')
        Heap Fetches: 0
```

1.91 ms to 0.89 ms is the least interesting half of it. **46 buffers against
441** is the rest: the scan read 441 pages of the table, the index-only scan
reads 46 pages of the tenant's own entries, and only the second is bounded by
the municipality rather than by the deployment.

**It takes no other query's work, which was measured rather than assumed.**
Every plan in the registry proof was re-read with the index in place and none
moved: §50's unfiltered total still reaches #81's pair, which deduplicates to
114 KB against this index's 565 KB and is therefore still the cheaper answer to
a count that needs no date of birth, and §52's age-group *filter* still reaches
the non-partial `residents_municipality_id_date_of_birth_idx`, which is the one
that can see §47's archived records.

**A barangay reader's card does not use it and should not.** `actorScoped`
adds `barangay_id`, which this index does not carry, so §49's age-group card is
answered from #81's pair over one unit's entries — a couple of thousand rows
rather than the municipality's ten thousand. Both plans are asserted, because
"one dashboard fast and the other scanning, with the same function behind both"
is a regression nobody would go looking for.

### Finding 2: the population-by-barangay chart asked for a column its own index does not carry

`residentsByBarangay` is a `LEFT JOIN` from `barangays`, with the residents'
whole predicate in the `ON` clause so that an empty barangay still appears at
zero (#118). Both of #81's index columns are bound there — the tenant to the
context, the barangay to the row being joined — which is exactly the shape that
index was built for. The repository's docstring said so, and named this ticket
as what would check it.

It did not hold. As #124 first measured it:

```
Sort  (actual time=4.170..4.171 rows=4)
  ->  GroupAggregate  (actual rows=4)
        ->  Sort  (actual rows=9613)            Sort Method: quicksort  Memory: 1060kB
              ->  Hash Right Join  (actual rows=9613)
                    ->  Seq Scan on residents  (actual rows=9613)
                          Filter: ((deleted_at IS NULL) AND (status <> 'MERGED') AND (municipality_id = '…'))
                          Rows Removed by Filter: 5387
                    ->  Hash  ->  Bitmap Heap Scan on barangays  (actual rows=4)
```

The cause is one column in the `SELECT` and is invisible in the join: the chart
counted `residents.id`, and `id` is not in the index the join's predicate is
partial on. One column outside it is enough to cost the plan the index
entirely — every entry found would need a heap visit, which the planner prices
above reading the table, so it read the table, and then sorted the tenant's
9,613 rows to group four barangays.

`count(residents.barangay_id)` answers the identical figure. Both columns are
`not null` on `residents`, so both are null exactly for the barangay that
matched nobody, which is the property `count(<column>)` was chosen for in the
first place — and `barangay_id` is the column the join has *already* matched
on, so nothing is left outside the index:

```
Sort  (cost=98.41..98.41 rows=2) (actual time=1.449..1.449 rows=4)
  ->  HashAggregate  (actual rows=4)
        ->  Nested Loop Left Join  (actual rows=9613)
              ->  Bitmap Heap Scan on barangays  (actual rows=4)
              ->  Index Only Scan using residents_municipality_id_barangay_id_in_circulation_idx
                    (actual rows=2403 loops=4)
                    Index Cond: ((municipality_id = '…') AND (barangay_id = barangays.id))
                    Heap Fetches: 0
```

5.12 ms to 1.61 ms, **15 buffers against 441**, and the 9,613-row `Sort` gone
entirely — that node was the one that grew with the municipality rather than
with the number of barangays. The suite asserts all four properties, because no
single one covers the conjunction: the index by name, the scan being
index-*only*, `Heap Fetches: 0`, and the absence of a sort over the residents.

This is the finding the ticket existed to catch, in the shape it warned about:
it cost nothing at seed size, it was already *documented* as the opposite of
what it was, and nothing in the gate could have failed.

### Finding 3: §49's closed-set distributions were the same scan again

`countResidentsBySex` and `countResidentsByCivilStatus` are one grouped pass
each — the caller's scope in circulation, `GROUP BY` one column. #119 declared
both unindexable when it built them, and the reasoning was sound as far as it
went: the sex divides a municipality in two and the civil status into six, so
there is no selective predicate for an index to *answer*.

#124 read the plan behind that and found #80's first finding for the third and
fourth time:

```
HashAggregate  (actual time=2.276..2.277 rows=2)
  Buffers: shared hit=441
  ->  Seq Scan on residents  (actual rows=9613)
        Filter: ((deleted_at IS NULL) AND (status <> 'MERGED') AND (municipality_id = '…'))
        Rows Removed by Filter: 5387
```

**Selectivity was the wrong test.** An aggregate that has to read every value
is not helped by an index that can *find* rows; it is helped by an index that
already *holds* what it needs. The statement wants every in-circulation
resident's one value and nothing else, which is exactly what a partial index
over the scope and that column contains. With the pair `0022` adds:

```
GroupAggregate  (cost=0.29..260.39 rows=2) (actual time=0.420..0.790 rows=2)
  Group Key: sex
  Buffers: shared hit=11
  ->  Index Only Scan using residents_scoped_sex_in_circulation_idx on residents
        (cost=0.29..212.35 rows=9604) (actual rows=9613)
        Index Cond: (municipality_id = '…')
        Heap Fetches: 0
        Buffers: shared hit=11
```

**11 buffers against 441**, 2.3 ms to 0.78 ms, and `Heap Fetches: 0`. The
`GroupAggregate` is not a worse plan than the `HashAggregate` it replaces: the
grouped column is the index's second, so the entries arrive already ordered and
there is no hash table to build at all.

**The cost is two more indexes maintained on every registration, and it was
taken deliberately.** #124 refused to take that decision on #119's behalf and
recorded the measurement instead; #125 is the decision, made with those numbers
in hand. Two of §48's eleven cards were reading every other municipality's
register on every load, which is the coupling #81 exists to remove.

**The column order was measured, and two of the three candidates were wrong.**

`(municipality_id, sex)` is what this runbook proposed before the work started.
It answers a municipal reader exactly as well as the shape below — 11 buffers,
`Heap Fetches: 0`, 120 kB against 128 — and cannot cover §49's reader at all,
because `actorScoped` writes `barangay_id` into their predicate. That reader
stays on a bitmap heap scan at 297 buffers, which is the whole municipality's
table pages for one barangay's chart.

`(municipality_id, barangay_id, sex)` covers both, and **took three of #81's
index's plans**: §49's total, §49's purok fold and §48's population-by-barangay
chart. It is partial on the same predicate and leads with the same two columns,
so the planner reached it for every query #81's pair was built for — each time
correctly, and each time through a wider index. The suite failed on the three
assertions that name #81's index, which is exactly what those assertions are
for.

`(municipality_id, sex, barangay_id)` is what landed. The grouped column second
is what makes the aggregate a `GroupAggregate` over the index's own order, and
it is also what keeps the index away from #81's work: a query that binds
`barangay_id` and not the sex cannot use this as a range, so the narrower index
stays the cheaper answer and keeps all five of its plans. `barangay_id` last is
still read off the entry, so §49's card is index-only at 11 buffers — a scan of
the municipality's entries with one column tested, rather than a range over one
barangay's. That is six buffers more than the shape that cost #81's index its
work, and 286 fewer than the shape that has no barangay at all.

One plan outside this dashboard moved, and it moved the right way: §52's
filtered list total names a sex, so all three columns bind and it reaches this
index instead of #81's pair — the same figure from a bitmap half the size
(1,196 entries against 2,408, 293 buffers against 297).
`tests/scale/resident-registry-scale.test.ts` records it in the set of indexes
that total may be served by. Finding 4's index moved one more; nothing else in
either proof did.

### Finding 4: the duplicates card resolved its pairs through the primary key

§48's "Potential duplicates" counts §44's pending pairs, and a candidate
carries neither resident's lifecycle nor their barangay — so `pairInCirculation`
and `pairWithinScope` are predicates over the two resident rows, and the count
joins both. #124 measured what that cost:

```
Merge Join  (actual rows=334)
  Buffers: shared hit=176
  ->  Index Scan using residents_pkey on residents ra  (actual rows=2156)
        Filter: ((deleted_at IS NULL) AND (municipality_id = '…') AND (status = 'ACTIVE'))
  ->  Sort  ->  Merge Join
        ->  Index Scan using residents_pkey on residents rb  (actual rows=2163)
              Filter: ((deleted_at IS NULL) AND (municipality_id = '…') AND (status = 'ACTIVE'))
```

`residents_pkey` leads with `id`, so it is narrowed by **no tenant at all**:
the municipality, the status and `deleted_at` were applied as heap filters, a
heap visit per entry, twice, for one integer on a dashboard.
`residents_municipality_id_id_key` holds the two join columns but is not
partial, so it could not have answered the lifecycle either.

`0022`'s third index is that lookup made partial on `pairInCirculation` and
carrying the `barangay_id` `pairWithinScope` asks for:

```
Aggregate  (cost=222.65..222.66 rows=1) (actual time=0.757..0.757 rows=1)
  Buffers: shared hit=60
  ->  Merge Join  (actual rows=334)
        Merge Cond: (dc.resident_a_id = ra.id)
        ->  Sort  ->  Merge Join
              ->  Sort  ->  Bitmap Heap Scan on duplicate_candidates dc  (actual rows=334)
                    ->  Bitmap Index Scan on duplicate_candidates_municipality_id_status_idx
              ->  Index Only Scan using residents_municipality_id_id_barangay_id_active_idx
                    on residents rb  (actual rows=2162)
                    Index Cond: (municipality_id = '…')
                    Heap Fetches: 0
        ->  Index Only Scan using residents_municipality_id_id_barangay_id_active_idx
              on residents ra  (actual rows=2155)
              Index Cond: (municipality_id = '…')
              Heap Fetches: 0
```

**60 buffers against 176** municipally and **58 against 168** under §49's
scope, `Heap Fetches: 0` on both sides of both plans. It is the largest of the
three indexes `0022` adds, at three uuids per entry, and that is the price of a
lookup key that has to be a whole id.

**The predicate is `status = 'ACTIVE'` and not the registry's exclusion**, and
the two are not interchangeable. §44's queue asks for the active record on both
sides — an archived one is withdrawn from the queue and §47's restore puts it
back — so an index partial on `status <> 'MERGED'` would still be *usable* and
would stop being index-**only**, because `status` would then have to be
rechecked against a column this index does not carry. That is #91's failure
exactly, so the index is built in the schema from the same `residentActive`
`pairInCirculation` composes.

**What was not fixed, and why that is the answer rather than an omission.** Two
directions were tried before the index.

*Answering the predicates without the join.* Everything they need — the
lifecycle, the barangay — lives on `residents`. Copying it onto
`duplicate_candidates` would buy a count with no join at the price of a
denormalisation that §47's archive, §47's restore, §53's merge and every
barangay transfer would each have to maintain, and getting one of them wrong
would leave the card reporting a backlog the queue does not show. That drift is
precisely what `countPendingDuplicateCandidates` was written to be incapable of
— it is the queue's own predicate and its own statement — so this was refused.

*Driving the join from the backlog instead of the register*, which is the shape
#124 imagined when it wrote that "a handful of pending pairs loops". It was
measured, with the new index in place and the merge join disabled:

```
Nested Loop  (actual rows=334)
  Buffers: shared hit=1358
  ->  Nested Loop  (actual rows=334)
        ->  Bitmap Heap Scan on duplicate_candidates dc  (actual rows=334)
        ->  Index Only Scan using residents_…_active_idx on residents ra
              (actual rows=1 loops=334)   Buffers: shared hit=669
  ->  Index Only Scan using residents_…_active_idx on residents rb
        (actual rows=1 loops=334)   Buffers: shared hit=669
```

**1,358 buffers against the merge's 60.** The shape that scales with the
backlog is the more expensive one here, and the arithmetic says why: a B-tree
descent costs about two pages per pair, and a full pass over a compact partial
index of one tenant's entries costs twenty. The loop is cheaper only below
roughly twenty pending pairs, and the planner's cost model agrees — it prices
the merge at 222 and the loop at 1,163 and picks the merge without being told
to.

So the count still reads the tenant's register, once per side, index-only. That
is O(register) with a constant small enough that at 10,000 residents it is
twenty pages, and the plan that would be O(backlog) is measurably worse until
the register is very much larger — at which point the planner switches to it on
its own. Which one it picks remains a decision about the ratio, both remain
correct, and the suite still asserts neither: what it asserts is the index by
name and `Heap Fetches: 0`, under both scopes.

**It fixed a fifth finding by accident, in the other proof.** §52's status
filter narrowed to `ACTIVE` is `residentLifecycle`'s ACTIVE arm — `status =
'ACTIVE' and deleted_at is null` — and no index carried both halves before
this one: #81's pair is partial on the registry's *weaker* exclusion, so
`status` was left to a heap visit and the planner read the table instead. 441
buffers and 3.9 ms, a sequential scan of all 15,000 rows to count the tenant's
9,613 — #80's first finding a fifth time, in the one §52 filter neither proof
had a plan for. This index is partial on exactly that predicate, so the count
is now an index-only scan at 82 buffers and 1.2 ms with `Heap Fetches: 0`. The
registry proof measures it as "a status filter" and asserts it by name, because
an index with an undocumented second reader is one somebody narrows without
knowing. It was found by a review of #125 rather than by either suite, which is
the honest provenance and the reason the measurement is now in one.

### What this proof deliberately does not claim

**The two paragraphs that stood here are gone, because #125 fixed what they
described.** They said §49's closed-set distributions were a sequential scan
the suite pinned as one, and that the duplicates card reached the register
through `residents_pkey` twice. Both were true when #124 measured them and
neither is now: findings 3 and 4 above are what replaced them, with the plans.
The paragraph below is the one claim of that kind still standing.

**The duplicates card's join shape is not pinned, only its access paths.**
`countPendingDuplicateCandidates` reaches §44's pending pairs through
`duplicate_candidates_municipality_id_status_idx` and then joins both of the
residents each pair names, because `pairInCirculation` and `pairWithinScope`
are predicates over *those* rows. Whether the planner merges the backlog
against the register or loops over the pairs is a decision about the ratio
between them, and both are correct; asserting one would be asserting a
statistic. What finding 4 adds is that the ratio has been measured rather than
guessed at — at 334 pending pairs the merge is twenty-two times cheaper in
buffers than the loop — so "it merges" is a plan the planner is right about and
not one somebody should go and change. Both sides are index-only either way,
which is what the suite does assert.

**The purok grouping is not index-served, and is deliberately left that way.**
`residentsByPurok` groups on `lower(trim(purok_sitio))` — a function applied to
a free-text column, so nothing but an expression index could answer it. What
the plan shows is that the grouping is not what costs anything: the row set is
*one barangay's* residents, found through #81's index, and the fold is a hash
aggregate over 2,478 rows into eleven groups at 1.06 ms. An expression index on
`lower(trim(purok_sitio))` would buy nothing at that size and would be
maintained on every registration in the municipality. The aggregate is refused
to any wider scope at the route, for a better reason than this one — a purok
name is unique only inside a barangay — and that refusal is what keeps the
argument true.

**The `pg_trgm` caveat of finding 2 above applies to this population too**, and
is unchanged: the fixture ends with `VACUUM ANALYZE` for that reason, and so
must any bulk load of a real register.

## The registry export (#131)

`tests/scale/resident-export-scale.test.ts`. §54's export of a municipality's
whole filtered registry, at the same 10,000 residents the registry proof uses
and with the same 5,000 outside the tenant.

### What changed, and why this proof exists

#128 built the export as **one statement and one string**: every matching
resident read into an array, projected into an array of records, concatenated
into a file, and only then answered. It bounded itself at
`MAX_RESIDENT_EXPORT_ROWS = 50_000` because that is genuinely what a process
can hold, and it refused rather than truncating when the bound was reached.

#131 replaced the row source with a **keyset cursor**
(`streamResidentExport`) and the response with a **`ReadableStream`**
(`csvDocumentStream`). The ceiling is gone, because nothing holds the set. What
had to be measured is that the replacement is the thing it claims to be:

1. a municipality-wide export **completes**, and costs what a linear walk
   costs rather than what `OFFSET` paging costs;
2. **each page reaches an index**, and the page carrying a cursor reaches the
   *same* index the first page does — which is what says the keyset arrived as
   an index condition rather than as a filter;
3. the paging walks **`residentLifecycle`'s own predicate**, not a clause
   written in the export.

### The plans, as measured

Local Postgres 16 (`docker compose`, default `random_page_cost`), 15,000 rows,
`RESIDENT_EXPORT_PAGE_SIZE` = 1,000. Page figures are `EXPLAIN (ANALYZE)`'s own
`Execution Time` for one statement; the walk is the whole export — every
statement, the driver, the row mapping and the generator — as a median of nine
runs.

**These are the suite's `OBSERVED` constants**, which are the worst of seven
runs, and not a representative run — so a figure read here is the figure the
budget is derived from. The suite prints its own measured table on every run,
green or not, beside these.

| Export | Rows | Statements | Whole walk | Page | Scan | Index | ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| municipality-wide | 9,613 | 10 | 59 ms | first | Index Scan | `residents_last_name_idx` | 2.6 |
| municipality-wide | | | | cursor | Index Scan | `residents_last_name_idx` | 2.2 |
| barangay-scoped | 2,478 | 3 | 14 ms | first | Bitmap/Index Scan | `residents_municipality_id_barangay_id_in_circulation_idx` | 4.0 |
| barangay-scoped | | | | cursor | the same | the same | 2.3 |
| §52 filtered (`sex`, `status`) | 4,823 | 5 | 29 ms | first | Index Scan | `residents_last_name_idx` | 2.8 |
| §52 filtered | | | | cursor | the same | the same | 2.5 |

Every plan also names `barangays_pkey`, which is the inner join
`residentRows` makes to give the file a barangay name and `sort=barangay` a
column to order by.

**The headline is the third and fourth columns together.** Ten thousand
residents leave the database in under 60 milliseconds across ten statements,
and the process never holds more than one page. #128's export held all 9,613
rows, then 9,613 records, then a megabyte of string, before the first byte
moved.

### The file, not only the rows: what per-record chunking costs

`csvDocumentStream` enqueues **one chunk per resident**. That is what lets a
slow row source deliver bytes as it produces them rather than a buffer at a
time, and the obvious objection is that ten thousand residents is then ten
thousand `TextEncoder.encode` calls and ten thousand enqueues. The suite
measures it rather than arguing about it, by driving the export through the
route's own projection (`residentExportCsvStream`) all the way to bytes:

| | |
| --- | --- |
| chunks | 9,614 — one per resident, one for the mark and the header |
| bytes | 791 KiB |
| whole file | **83 ms** (rows alone: 59 ms) |

So the projection, §40's per-row labels, RFC 4180 and the encoder together add
about 24 ms to a ten-thousand-resident export — roughly 2.5 microseconds per
resident. The per-record chunking is not what this export costs, and buffering
it back up would buy a few milliseconds at the price of the property #131
exists for. HTTP is not in the figure; that is not this suite's to measure.

### Finding 1: a cursor-bearing page costs what the first page costs

This is the measurement `OFFSET` paging cannot pass, and it is the reason the
keyset was worth writing.

| | first page | cursor page |
| --- | --- | --- |
| municipality-wide | 1.86 ms | 2.06 ms |
| barangay-scoped | 3.26 ms | 2.26 ms |
| filtered | 2.52 ms | 2.32 ms |

With `LIMIT … OFFSET k` the database finds and discards `k` rows before
answering, so the tenth page of a ten-page walk costs ten times the first and
the export as a whole grows with the *square* of the registry — on a plan that
still names an index, which is why a plan assertion alone would not have caught
it.

**What buys it is a redundant leading bound.** The keyset predicate proper is
lexicographic — `last_name > $1 or (last_name = $1 and (first_name > $2 or
(first_name = $2 and id > $3)))` — and PostgreSQL cannot use that as an index
*condition*: it becomes a filter, the scan starts at the beginning of the
tenant's entries, and page `k` skips its way past `k` pages' worth of index.
`residentsAfterCursor` therefore also emits `last_name >= $1`, which is
**implied** by the lexicographic condition and so removes no row, purely so the
index has somewhere to start. The suite asserts the consequence rather than the
clause: a cursor page must reach the same index and the same scan type as the
first, and must not cost an order of magnitude more.

A row-value comparison — `(last_name, first_name, id) > ($1, $2, $3)`, which
PostgreSQL *does* turn into an index condition — is not available here.
§50.1's descending sorts end with `id` ascending (`residentOrderTerms`), and a
row comparison requires every term to run the same way.

### Finding 2: the municipality-wide export is ordered into its plan, not filtered into it

The whole-registry export reaches **`residents_last_name_idx`** and not #81's
partial index, and that is correct rather than a regression. The predicate
admits almost the entire tenant while the order is `last_name, first_name, id`,
so walking the surname index in order and testing the tenant and the lifecycle
from the heap beats finding the rows through a tenant index and sorting ten
thousand of them. It is the same plan §50's *page* gets.

The consequence is worth writing down because it bounds what this proof can
claim: **a municipality-wide export would reach that index whatever its
lifecycle clause said**, so it is not where a hand-written `status = 'ACTIVE'`
would show up.

### Finding 3: the barangay-scoped export is where the lifecycle predicate is load-bearing

A barangay-scoped export's predicate is `actorScoped`'s tenant *and* barangay
*and* `residentLifecycle`'s default arm — together, exactly the predicate
`residents_municipality_id_barangay_id_in_circulation_idx` is partial on (#81,
realigned by #91). That is narrow enough (2,478 of 15,000 rows) that the
planner prefers finding the rows through it and sorting them. So this is the
plan that depends on the export reaching the registry's own predicate, and an
export that hand-wrote the lifecycle would show here as a different index or as
none — answering the same residents, with nothing in the pull-request gate
failing. That is #80's finding in the shape it can still take.

It is also the half of #81's index that nothing else walks the whole of: the
second column exists for a barangay-scoped reader, and §50's page of twenty
never leaves the first thousand entries.

**These plans are deliberately not asserted to be index-*only*.** The export
selects §50's seven columns and §51's contact detail, none of which an index
over `(municipality_id, barangay_id)` carries, so the heap is visited by
definition — `heapFetchesOf` answers `null`, meaning no scan of `residents` was
index-only at all. A *count* can be index-only and a *row read* cannot;
demanding it of both is how an assertion ends up asking for something no plan
can deliver. The registry proof's `Heap Fetches: 0` assertions are about
counts, and they still are.

### §54's export reports no total, so the `VACUUM` caveat does not bind it — yet

Finding 2 of the registry proof — that an index-only count needs `VACUUM`
rather than merely `ANALYZE`, because the visibility map is what makes a scan
index-only — **does not apply to this export as it stands**, because the export
reports no count. It walks rows and writes them; there is no `SELECT count(*)`
anywhere on the path, and every plan above is a row read that visits the heap
regardless.

It becomes relevant the moment a total is reported before the rows, which is
exactly what **#132** may want: an audit entry for an export wants a row count,
and a streamed export does not know one until it has finished. If #132 counts
up front, that count is §50's own — `listResidents`' total over the same
predicate — and it is an index-only scan of
`residents_municipality_id_barangay_id_in_circulation_idx` **only on a vacuumed
table**. On a freshly bulk-loaded one it fetches a heap tuple per entry and the
planner drops to a sequential scan of the whole table, which is finding 1 of the
registry proof coming back. The registry proof's assertions are what would
catch it; this paragraph is so that nobody has to rediscover why.

The `pg_trgm` half of that finding applies here unchanged for a **searched**
export: §51's term reaches the same two GIN indexes, and a bulk load costs them
their place in the plan until the table is vacuumed. The fixture ends with
`VACUUM ANALYZE` for that reason, and so must any bulk load of a real register.

### The first page is read before the response exists, deliberately

`openResidentExport` reads one page **inside the route handler** and hands back
an iterable that replays it before walking the rest. That is one statement paid
for before the first byte, and it is not an oversight in the streaming:
`csvDocumentStream` enqueues the mark and the header when it is *constructed*,
which is before any statement is sent and after `apiRoute`'s `catch` has gone
out of scope — so a database failure on the very first page would otherwise
reach the caller as **HTTP 200, `text/csv`, and a file holding only a header
row**, byte-identical to the legitimate export of a filter that matched nobody.
A consolidator would open it, see no residents, and file the number.

So the shape is: the first of ten statements refuses with §85's JSON if it
fails, and the other nine are read as the reader takes them. A failure on one
of *those* truncates a file that already has residents in it, which a reader
can see, and `apiDownload` logs it against the correlation id the response
already carries (§86) — a streamed failure never reaches `reportFailure`, so
without that the server would record a successful export.

### What this proof deliberately does not claim

**That the response's first byte leaves before the query finishes.** That is
#131's other criterion and it is not a plan, so it is asserted where it is
observable: `tests/unit/report-csv.test.ts` holds a row source open mid-file
and reads bytes out of the stream while it is still producing, and
`tests/integration/resident-export.test.ts` drives the real route over a
fixture larger than two pages and compares the count of page statements sent at
the moment the reader holds the first chunk against the count at the end. Both
are orderings rather than durations, so neither is a timing on a shared
machine.

**That the paged rows are the unpaged rows.** Also not a plan.
`tests/integration/resident-export.test.ts` asserts it directly, over every
order §50.1 offers, by comparing a walk at a page size of one against the same
function asked for a page larger than the set — which is one statement with no
cursor, and therefore #128's read.

**A page size.** `RESIDENT_EXPORT_PAGE_SIZE` is 1,000 and the suite reads it
from the constant rather than pinning it. What the suite does assert is the
consequence of changing it: the statement count is checked against the rows and
the constant, so halving the page size shows up as a count rather than as a
slightly slower run.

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

**A distribution card stops naming its own index, or names it and fetches heap
tuples.** #125's finding 3 has come back. Two ordinary causes before suspecting
the planner. The card's predicate may have stopped matching the index's
`WHERE`: it is answerable from the index alone only while the query carries the
whole of `residentsInCirculation` — `deleted_at is null` **and** the exclusion
of the states the registry does not circulate — and a clause on one side that
is not on the other costs the *only*, not the usability (#91). Or a column
outside the index has joined the `SELECT` or the `GROUP BY`, which is finding
2's failure in a second place. A `Sort` node under the aggregate is the third
shape to look for: it means the grouped column has stopped being the index's
second and the municipality is being carried into memory before it is folded.

**The duplicates card names `residents_pkey` again, or §52's status filter
falls back to `Seq Scan`.** #125's finding 4 has come back, and
`residents_municipality_id_id_barangay_id_active_idx` is the index that stopped
being reachable — by both of its readers, which is why the second symptom is in
a different suite. The likely cause is a predicate that stopped matching its
`WHERE`. The index has **two** readers and both are built from `residentActive`
in `src/db/schema/residents.ts` precisely so they cannot drift from it —
`pairInCirculation` (`src/modules/duplicates/repository.ts`), which is the
first symptom, and `residentLifecycle`'s ACTIVE arm
(`src/modules/residents/repository.ts`), which is the second. So the thing to
check is whether the one that moved still *calls* it: `eq(status, "ACTIVE")`
renders `$1`, and a `Param` is not something the implication proof can match
against the index's `Const`. That is what stood in both places before #125, and
`tests/unit/resident-circulation.test.ts` is what now fails on the fragment
itself. (Hand-written `status = 'ACTIVE'` clauses elsewhere —
`findSimilarResidents` has one — read rows rather than count them and are
unrelated to this index.) A predicate that grew a column the index does not
carry is the other cause.

**The dashboard's age-group card stops naming a date-of-birth index.** §40's
classification has moved onto the column. The card is only index-served while
the groups are expressed as *ranges of dates of birth* computed before the
statement is sent (`birthDateRangeForAgeGroup`); a predicate written as
`age(date_of_birth)`, `extract(year from …)` or a subtraction against `now()`
returns the same three numbers, costs the same on the seed, and is a function
call per row that no index can answer. That assertion is the only thing in the
repository that fails when it happens — see the dashboard's finding 1.

**The population-by-barangay chart falls back to a hash join over a scan.** A
column outside
`residents_municipality_id_barangay_id_in_circulation_idx` has been added to
that `SELECT`. One is enough: the index stops covering the query, every entry
found needs a heap visit, and the planner reads the table instead. The
dashboard's finding 2 is the same failure, measured.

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

**A cursor-bearing page of the export costs much more than its first page, or
reaches a different index.** The keyset has become a filter. The usual cause is
the redundant leading bound in `residentsAfterCursor` having been removed as
"implied" — it *is* implied, which is the point: it removes no row and exists
solely so the index scan has a start condition. Without it the export still
answers the right residents in the right order and grows with the square of the
registry. The export proof's finding 1 is the measurement.

**The export sends one statement instead of several, and the proof fails
saying there is no cursor to measure.** Either `RESIDENT_EXPORT_PAGE_SIZE` has
been raised above the population, or the generator stopped looping. The suite
refuses to measure a walk it cannot see a second page of, rather than passing
on a single statement that proves nothing about paging.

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
