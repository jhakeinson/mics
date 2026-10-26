import { sql, type SQL } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  type PgColumn,
} from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

import { barangays } from "./barangays";
import { municipalities } from "./municipalities";
import { users } from "./users";

/**
 * The registry's own table (PRD §38, §39, §59) — the first business module's
 * records, and the reason every tenancy rule in this repository exists.
 *
 * Every row belongs to exactly one municipality *and* to exactly one barangay,
 * and both columns are predicates rather than attributes: `tenantOwned` narrows
 * every query by the first and `actorScoped` narrows a barangay actor's by the
 * second (§61, CODING_STANDARDS 1.2). Neither is ever taken from a request —
 * the municipality is the hostname's and the barangay is the actor's scope
 * (§14, §22.1) — which is why `src/modules/residents/contract.ts` has no field
 * for either.
 */

/**
 * §39's sex, as the two values the civil registry records.
 *
 * Settled in #73 and not this table's to widen: the column is what a report
 * aggregates and what §42 scores a duplicate on, so a third value would be a
 * migration and a decision, taken together, rather than a row nobody planned
 * for.
 */
export const residentSex = pgEnum("resident_sex", ["MALE", "FEMALE"]);

/**
 * §39's civil status, in the instruments Philippine law actually produces.
 *
 * `ANNULLED` is the local instrument and is not a synonym for `DIVORCED`:
 * annulment declares a marriage void, divorce dissolves one. `DIVORCED` is
 * declared beside it because divorce is real here — under PD 1083 for Muslim
 * Filipinos, and under Art. 26 of the Family Code for a foreign divorce
 * recognised against a Filipino spouse — so a registry that could not record
 * one would be asking those residents to misstate their status.
 */
export const civilStatus = pgEnum("civil_status", [
  "SINGLE",
  "MARRIED",
  "WIDOWED",
  "SEPARATED",
  "ANNULLED",
  "DIVORCED",
]);

/**
 * A resident record's own lifecycle (§44, §47).
 *
 * `ARCHIVED` is §47's soft delete: the row stays, `deleted_at`, `deleted_by`
 * and `deletion_reason` say who removed it from circulation and why, and
 * nothing is ever hard-deleted (CODING_STANDARDS 4.5).
 *
 * `MERGED` is declared now although Phase 7 is what sets it. §44's controlled
 * merge leaves the absorbed record historically traceable rather than deleting
 * it, so the state is going to exist; declaring it here means Phase 7 adds a
 * transition and not an `ALTER TYPE` in the middle of a phase whose other
 * tickets are already writing this column.
 */
export const residentStatus = pgEnum("resident_status", [
  "ACTIVE",
  "ARCHIVED",
  "MERGED",
]);

/**
 * **Which of §44's and §47's lifecycle states the registry will ever answer
 * with** (#91, PRD §44, §47, §50, §52).
 *
 * A total map over `resident_status`, and that totality is the whole point of
 * writing it as one: `satisfies Record<ResidentStatus, boolean>` means a fourth
 * state added to the enum above does not compile until somebody has said
 * whether the registry lists it. The alternative — a hand-written
 * `status <> 'MERGED'` somewhere in the repository — is a state silently
 * included the day the enum grows, which is exactly the bug this shape exists
 * to make impossible.
 *
 * `MERGED` is `false`. §44's controlled merge keeps the absorbed record for
 * traceability rather than deleting it, so the row stays and — unlike an
 * archived one — is **not** soft-deleted: `deleted_at is null` is true for it.
 * A predicate that excluded only the soft-deleted would therefore go on
 * counting, listing and searching a record the merge removed from the registry,
 * under a name a duplicate review has already resolved.
 *
 * `ARCHIVED` is `true`, and that is not a contradiction with §47. Archived
 * records are out of the *default* read because they are soft-deleted, but they
 * are a state §52's filter deliberately asks for and the registry does answer
 * with (`residentLifecycle`). Merged records are reachable by no filter at all.
 */
const RESIDENT_STATUS_IN_CIRCULATION = {
  ACTIVE: true,
  ARCHIVED: true,
  MERGED: false,
} as const satisfies Record<ResidentStatus, boolean>;

/**
 * The states above, narrowed to the ones the registry answers with — the type
 * a filter's value set has to be a subset of.
 *
 * `src/modules/residents/repository.ts` holds `RESIDENT_LIST_STATUSES` to it,
 * so §52's filter offering a state the registry does not circulate is a compile
 * error there rather than an empty page nobody can explain.
 */
export type ResidentCirculatingStatus = {
  [K in ResidentStatus]: (typeof RESIDENT_STATUS_IN_CIRCULATION)[K] extends true
    ? K
    : never;
}[ResidentStatus];

/**
 * The complement, as literals — derived, never listed.
 *
 * Exported so a test can assert *which* states are excluded without restating
 * the map, which would be the second spelling this file exists to avoid.
 */
export const RESIDENT_STATUSES_OUT_OF_CIRCULATION: readonly ResidentStatus[] =
  residentStatus.enumValues.filter(
    (status) => !RESIDENT_STATUS_IN_CIRCULATION[status],
  );

/**
 * §44's and §47's operating state, named once.
 *
 * `satisfies ResidentStatus` rather than a bare string: the day the enum above
 * is rewritten, every reader of this constant is a compile error rather than a
 * predicate that silently matches nothing. `residentActive` below is the SQL
 * fragment built from it, and `pairInCirculation`
 * (`src/modules/duplicates/repository.ts`) is the predicate that fragment's
 * index has to match.
 */
export const RESIDENT_STATUS_ACTIVE = "ACTIVE" satisfies ResidentStatus;

/**
 * **The exclusion, as one SQL fragment used by both the predicate and the
 * index** (#91, #81, #80's first finding).
 *
 * Called twice: by `residentLifecycle` to narrow the registry's reads, and by
 * the partial index below that those reads' *total* is answered from. One
 * function rather than two spellings, because what makes that count an
 * **index-only** scan is that the index's predicate covers the whole of the
 * query's — so a clause added to one and not the other is not a small cost, it
 * is the fix.
 *
 * **What "the fix" means was measured rather than guessed** (the runbook has
 * the plans). An index one clause short is not disqualified: `deleted_at is
 * null` is still implied, so the planner may use it. What it loses is the
 * *only* — `status` is neither a column of that index nor in its predicate, so
 * every entry found needs a heap visit to be tested, and priced against simply
 * reading the table that loses. PostgreSQL answered the count with a
 * sequential scan of all 15,000 rows, which is #80's finding back in full:
 * 0.68 ms to 3.8 ms, and linear in the deployment rather than in the tenant
 * again.
 *
 * The implication is proved over parse trees rather than over text, but
 * building both from one call is the reliable way to get clauses that match:
 * it needs no reader to notice that two `WHERE`s in different files have to be
 * edited together.
 *
 * The statuses are inlined as literals rather than bound as parameters, and
 * they have to be: a `Const` is what the proof can match against an index's
 * own `Const`, and a `Param` is not — and there the index really is
 * disqualified, because nothing can imply a predicate over a value the planner
 * does not have. They are this module's own enum values, so there is no caller
 * input here to escape.
 *
 * Takes the column rather than reading `residents.status`, because the index
 * below is declared inside the table's own callback where `residents` does not
 * exist yet.
 */
export function residentInCirculation(column: PgColumn): SQL {
  const excluded = RESIDENT_STATUSES_OUT_OF_CIRCULATION;

  // `not in ()` is a syntax error, so the case where every state circulates
  // gets the predicate that excludes nothing — valid in a `WHERE` and in an
  // index alike.
  return excluded.length === 0
    ? sql`true`
    : sql`${column} not in (${sql.raw(
        excluded.map((status) => `'${status}'`).join(", "),
      )})`;
}

/**
 * **§44's stricter test: the record is `ACTIVE`, not merely circulating** —
 * one fragment shared by the predicate that asks it and the index that answers
 * it (#121, #124; PRD §44, §47).
 *
 * `residentInCirculation` above is the *registry's* exclusion, and it excludes
 * only `MERGED` because §47's archive leaves through `deleted_at` instead.
 * §44's review queue asks for something narrower on both sides of a pair: the
 * record a reviewer is being asked to judge must be the one the registry is
 * still operating on, so `pairInCirculation` in
 * `src/modules/duplicates/repository.ts` tests the status itself
 * (`src/db/schema/residents.ts`'s invariant makes the two agree on every row
 * the application writes — this does not lean on that).
 *
 * It exists as a function for `residentInCirculation`'s reason and not for a
 * weaker one. `residents_municipality_id_id_barangay_id_active_idx` below is
 * partial on exactly this, and that index is only ever index-**only** while
 * the query's clause is the index's own: `status` is not a column of it, so a
 * clause the predicate cannot imply away is a heap visit per entry and the
 * plan the index was added to remove. Two spellings in two files is how that
 * happens without anybody noticing (#91).
 *
 * A literal rather than a bound parameter, for the reason above it: a `Const`
 * is what the implication proof can match against the index's own.
 */
export function residentActive(column: PgColumn): SQL {
  return sql`${column} = ${sql.raw(`'${RESIDENT_STATUS_ACTIVE}'`)}`;
}

/**
 * §39's citizenship default. Written by the column rather than by the contract
 * so a row inserted by an import or by hand carries it too; the form still
 * offers the field, because a resident who is not one has to be recordable.
 */
export const DEFAULT_CITIZENSHIP = "Filipino";

export const residents = pgTable(
  "residents",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),

    /**
     * The tenant, and the predicate on every read and write of this table
     * (§61, CODING_STANDARDS 1.2). `cascade`, like the tenant's barangays and
     * branding: a resident of a municipality that no longer exists is not a
     * resident of anything. The audit trail does not go with it —
     * `audit_logs.municipality_id` is `restrict` for exactly that reason (§46).
     */
    municipalityId: uuid("municipality_id")
      .notNull()
      .references(() => municipalities.id, { onDelete: "cascade" }),
    /**
     * The barangay the record is filed in — §22.1's scope, applied to rows.
     *
     * `notNull`: a resident lives somewhere, and a null here would be a row
     * that belongs to the municipality and to no barangay, which
     * `actorScoped` and `scopeAllowsBarangay` both read as reachable by *no*
     * barangay actor (CODING_STANDARDS 1.4). There is no such resident.
     *
     * `restrict` rather than `cascade` or `set null`: a barangay that is
     * deleted must not take its residents with it, and a resident with no
     * barangay is not a state this column allows. What actually happens to a
     * barangay is deactivation (§47, §55), which leaves every record already
     * attributed to it exactly where it is.
     */
    barangayId: uuid("barangay_id")
      .notNull()
      .references(() => barangays.id, { onDelete: "restrict" }),

    /**
     * The identifier a person can read aloud (`RES-000123`, ADR-0003, §43).
     *
     * Allocated inside the write transaction from `resident_code_counters`
     * below, unique within the municipality, and immutable afterwards — no
     * module exports a way to change it. It is a display identity only: every
     * foreign key points at `id`.
     */
    residentCode: text("resident_code").notNull(),

    /** §39's identity. First and last are required; the other two are not
     * everybody's — a middle name is absent often enough, and a suffix is rare. */
    firstName: text("first_name").notNull(),
    middleName: text("middle_name"),
    lastName: text("last_name").notNull(),
    suffix: text("suffix"),

    /**
     * `date`, not a timestamp, and read as a string.
     *
     * §40 derives age, age group, minor and senior status from this column at
     * query time, and a birthday is a calendar date rather than an instant:
     * storing it with a time would make "who turns 18 today" depend on the
     * server's zone, and reading it as a JavaScript `Date` would re-introduce
     * the same drift on the way out. `YYYY-MM-DD` in and `YYYY-MM-DD` out.
     */
    dateOfBirth: date("date_of_birth", { mode: "string" }).notNull(),
    sex: residentSex("sex").notNull(),
    civilStatus: civilStatus("civil_status").notNull(),
    citizenship: text("citizenship").notNull().default(DEFAULT_CITIZENSHIP),

    /** §39's address, below the barangay. All optional: a purok is not
     * universal, and a house on an unnamed road still has a resident. */
    purokSitio: text("purok_sitio"),
    houseNumber: text("house_number"),
    street: text("street"),
    additionalAddress: text("additional_address"),

    /** §39's contact details, optional in the PRD's own words. */
    mobileNumber: text("mobile_number"),
    email: text("email"),

    /**
     * §59's normalized columns, written on every insert and update by
     * `src/modules/residents/normalization.ts` and never by hand.
     *
     * `normalized_name` is ADR-0007's single normalization: search (§51) and
     * duplicate detection (§42) read the same column, so a record that search
     * finds and detection does not cannot happen. `notNull` because a resident
     * always has a first and a last name, so there is always something to
     * normalize.
     *
     * `normalized_phone` is nullable for the same reason `mobile_number` is:
     * most of §51's searches are by name, and a resident with no number
     * normalizes to nothing rather than to an empty string, so the column has
     * one spelling of "there is none".
     *
     * §59 also sketches a `normalized_dob`, and it is deliberately absent:
     * `date_of_birth` is already a `date`, so it is its own canonical form —
     * §42 matches on it exactly and §83 indexes it directly. A second column
     * holding the same value would be a copy to keep in step and a second
     * answer to the same question.
     */
    normalizedName: text("normalized_name").notNull(),
    normalizedPhone: text("normalized_phone"),

    status: residentStatus("status").notNull().default("ACTIVE"),

    /**
     * **The record this one was absorbed into** — §44's merge, as the pointer
     * that keeps the merged-away row resolving (PRD §44, §53; ADR-0006; #96).
     *
     * Null for every record in circulation and for every archived one, and set
     * exactly when `status` is `MERGED`: the check constraint below is what
     * makes that a property of the table rather than a rule to remember. A
     * merge writes the two together in one statement (`markResidentMerged`),
     * so there is no moment at which a record is merged into nobody or points
     * at a survivor while still claiming to be in circulation.
     *
     * **Nothing is deleted, which is the whole of ADR-0006.** The absorbed row
     * keeps its own `resident_code`, its own barangay and every audit entry
     * ever written against it; what it loses is its place in the registry's
     * reads, which `residentInCirculation` above takes away from `MERGED`. An
     * old code on a form or a bookmark from last year still names this row,
     * and this column is what turns that row into an answer — the resident's
     * page redirects to the survivor and the API answers with it, rather than
     * with §85's `NOT_FOUND` (`findResidentOrSurvivor`).
     *
     * `set null` is deliberately *not* on it and neither is `cascade`: the
     * reference is `NO ACTION`, so a survivor cannot be hard-deleted out from
     * under the record that points at it while the municipality survives, and
     * the municipality's own `cascade` still takes both rows together. A
     * pointer silently blanked would be a merged record that resolves to
     * nobody, which is the one state this column exists to prevent
     * (CODING_STANDARDS 4.5).
     */
    mergedIntoId: uuid("merged_into_id"),

    /**
     * §39's system data, and §46's attribution on the row itself as well as in
     * the trail.
     *
     * The actor columns point at the mirrored application user (§16.2), which
     * is what makes them joinable — a Clerk id is not a UUID. `set null` on
     * every one of them: an actor row that goes away must not take a resident
     * with it, and "registered by somebody no longer in the system" is a true
     * statement the audit trail still holds the detail of (§46).
     *
     * These duplicate what `audit_logs` records, on purpose. The trail is the
     * history and these are the current facts: showing "last updated by" on a
     * resident's page should not be a query over every event ever recorded
     * against it.
     */
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdBy: uuid("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    updatedBy: uuid("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),

    /** §47's soft delete, written together or not at all. Phase 7 owns the
     * transition; the columns are here so `ARCHIVED` is never a status with
     * nowhere to record who and why (CODING_STANDARDS 4.5). */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: uuid("deleted_by").references(() => users.id, {
      onDelete: "set null",
    }),
    deletionReason: text("deletion_reason"),
  },
  (table) => [
    /**
     * §60's tenant-aware unique constraint, and the reason the code is
     * allocated per municipality: `RES-000001` is the first resident of every
     * municipality that ever adopts the platform, so a table-wide unique would
     * make the second tenant's first registration fail.
     *
     * Named, so the repository can recognise a violation of *this* constraint
     * and answer for it rather than reporting a 500 (§85).
     */
    unique("residents_municipality_id_resident_code_key").on(
      table.municipalityId,
      table.residentCode,
    ),

    /**
     * **The survivor a merged record points at, within the same tenant**
     * (§44, §53, §61; ADR-0006; CODING_STANDARDS 1.2; #96).
     *
     * Composite, against `(municipality_id, id)` — the pair
     * `residents_municipality_id_id_key` below exists to make referenceable —
     * and not against `id` alone. That is what makes "a merge cannot be
     * attempted across municipalities" a row the database refuses rather than
     * a rule the merge module remembers: a pointer naming another
     * municipality's resident is unsatisfiable here, whatever reached the
     * column. `mergeDuplicateCandidate` refuses such a merge long before this,
     * on the candidate's own tenant predicate; this is the statement that
     * stays true the day something else writes the column.
     *
     * `NO ACTION` — no `cascade` and no `set null` — for the reason the column
     * gives: the survivor is the answer a merged-away id resolves to, so a
     * reference that could be blanked would be a record merged into nobody.
     * The municipality's own `cascade` still removes both rows in one
     * statement, which `NO ACTION` permits because it is checked when the
     * statement ends rather than per row.
     */
    foreignKey({
      name: "residents_merged_into_fk",
      columns: [table.municipalityId, table.mergedIntoId],
      foreignColumns: [table.municipalityId, table.id],
    }),

    /**
     * **The pointer and the status are one fact** (§44, CODING_STANDARDS 4.5;
     * #96).
     *
     * Written together by `markResidentMerged` in a single `set` clause, and
     * held together here so no other writer can produce either half on its
     * own: a record whose status is `MERGED` with nothing to resolve to — the
     * state that turns an old resident code on a form into a dead end — and a
     * record still in circulation carrying a survivor nobody can see are both
     * rows this table refuses.
     *
     * `=` over two booleans rather than a pair of `or`ed clauses, because it
     * is an equivalence and reads as one. Neither side is null, so the check
     * is never `unknown` and never silently passes.
     */
    check(
      "residents_merged_into_id_status",
      sql`(${table.status} = 'MERGED') = (${table.mergedIntoId} is not null)`,
    ),

    /**
     * A record is not merged into itself.
     *
     * The composite reference above is satisfied by a self-pointer — the row
     * is its own municipality's resident — so without this the one merge the
     * registry must never hold is the one the database would accept. It is
     * `duplicate_candidates_canonical_pair`'s reasoning on this table: a
     * resident is not a duplicate of themself, and a self-pointer would make
     * `findResidentOrSurvivor` resolve a withdrawn record to itself forever.
     */
    check(
      "residents_merged_into_id_not_self",
      sql`${table.mergedIntoId} is null or ${table.mergedIntoId} <> ${table.id}`,
    ),

    /**
     * **Not a second primary key — the target of another table's composite
     * foreign key** (#92, §61, CODING_STANDARDS 1.2).
     *
     * `id` alone already identifies a resident, so as a uniqueness statement
     * this says nothing new. What it does is make
     * `(municipality_id, id)` referenceable, and `duplicate_candidates` is the
     * first table that needs it: a candidate pairs two residents, and a
     * reference on `id` alone would let a row name this municipality and a
     * resident of another. Referencing the pair makes such a row
     * unsatisfiable, which is the difference between a tenancy rule
     * repositories apply and a tenancy rule the database holds.
     *
     * Any later table that points at a resident *and* carries its own
     * `municipality_id` — §44's merges, households — should reference this for
     * the same reason.
     */
    unique("residents_municipality_id_id_key").on(table.municipalityId, table.id),

    /**
     * §83's composite indexes, in the order the queries built on this table
     * ask for them. Each begins with `municipality_id` because the tenant
     * predicate is on every query (CODING_STANDARDS 1.2), so a single-column
     * index on the tenant would only ever be a prefix of one of these.
     */
    // The barangay roster: a barangay actor's every read is narrowed to this
    // pair by `actorScoped`, and a municipal consolidation groups by it.
    index("residents_municipality_id_barangay_id_idx").on(
      table.municipalityId,
      table.barangayId,
    ),
    // §40's classification is derived at query time from this column, so
    // "minors in this municipality" is a range scan over it rather than a
    // lookup of a stored flag.
    index("residents_municipality_id_date_of_birth_idx").on(
      table.municipalityId,
      table.dateOfBirth,
    ),
    // §47's archived rows are excluded from almost every read, so the status
    // is part of almost every predicate.
    index("residents_municipality_id_status_idx").on(
      table.municipalityId,
      table.status,
    ),
    /**
     * **The index §50's total is answered from** — #80's first finding, fixed
     * (#81), and kept fixed when `MERGED` joined the exclusion (#91, PRD §44,
     * §47, §50, §82, §83).
     *
     * A list page is two statements, and this is the one for the second. The
     * page of rows stops after twenty and reaches them through
     * `residents_last_name_idx`; the total has to find *every* row the
     * predicate matches, and for an unfiltered read that predicate is the
     * tenant, `deleted_at is null` and the states the registry circulates
     * (`residentLifecycle`). None of the indexes above can answer that: each of
     * them can find the tenant's rows by its leading column, but not one holds
     * `deleted_at`, so every row found needs a heap visit to be tested — which
     * is more expensive than reading the table, and the planner was right to
     * read the table instead.
     *
     * **What made that worth an index rather than a note is that the cost was
     * the whole table's and not the tenant's.** #80 measured a sequential scan
     * reading 15,000 rows to count 9,697, so one large municipality slowed the
     * first list page of every *other* municipality on the deployment. The
     * partial index removes that coupling: the rows it holds are the tenant's
     * own, and the count is an index-only scan over them — `Heap Fetches: 0`,
     * because the whole of the query's lifecycle predicate is the index's own
     * and nothing is left to recheck.
     *
     * **That last sentence is why this index moved in #91 rather than staying
     * put.** Excluding `MERGED` adds a clause to every registry read, and a
     * merged record is not soft-deleted — so `deleted_at is null` alone no
     * longer covers the query. #81's index left as it was does not become
     * unusable, it stops being *index-only*: `status` is not in it, so every
     * entry found needs a heap visit, and the planner prices that above
     * reading the table and reads the table. Measured at 0.68 ms to 3.8 ms in
     * the runbook — #80's sequential scan back in full, with nothing in the
     * pull-request gate failing. The predicate below is therefore built by the
     * same `residentInCirculation` the repository builds its own from, so the
     * two cannot drift apart into that state.
     *
     * **The barangay is the second column because it was measured and not
     * assumed.** A barangay actor's total carries `barangay_id` too —
     * `actorScoped` adds it to every read — so `(municipality_id)` alone was
     * the other candidate, and it answers that count no better than the
     * indexes above do. The pair answers both, from the index alone, and costs
     * nothing extra in pages for the second column. The two candidates' plans
     * and figures are in `docs/runbooks/scale-proof.md`, which is where they
     * belong rather than copied here; `pnpm test:scale` holds both counts to
     * the index by name, so the column has a test to lose if it stops earning
     * its place.
     *
     * **It does not replace `(municipality_id, barangay_id)` above.** That one
     * is not partial, so it is what serves a read of the *archived* rows,
     * where `deleted_at is null` is precisely the predicate that does not hold
     * (§47, `residentLifecycle`). Dropping it would be a decision about Phase
     * 7's archive screens taken on evidence from queries that never ask for
     * one.
     */
    index("residents_municipality_id_barangay_id_in_circulation_idx")
      .on(table.municipalityId, table.barangayId)
      .where(
        sql`${table.deletedAt} is null and ${residentInCirculation(table.status)}`,
      ),
    /**
     * **The index §48's age-group card is answered from** — #124's finding,
     * and the same shape as the one above for the same reason (PRD §40, §48,
     * §82, §83).
     *
     * §48 asks how a municipality's population divides into §40's three
     * groups, and `countResidentsByAgeGroup` asks it as one statement: three
     * `count(*) filter (where date_of_birth between …)` over the tenant's
     * residents in circulation. There is no `date_of_birth` in that query's
     * `WHERE` — the ranges are in the aggregates — so what the statement needs
     * is *every* in-circulation resident's date of birth and nothing else.
     *
     * `residents_municipality_id_date_of_birth_idx` above holds exactly those
     * two columns and still could not answer it, for #81's reason one table
     * up: it is not partial, so `deleted_at` and `status` are not in it, and
     * every entry found would need a heap visit to be tested. #124 measured
     * what the planner did with that — a sequential scan of the **whole**
     * `residents` table, 15,000 rows read to count 9,613 of them, so one large
     * municipality's dashboard reads every other municipality's residents.
     * That is #80's first finding again, in a second query.
     *
     * Partial on the same predicate as the index above, built from the same
     * `residentInCirculation` so the two cannot drift, and the card becomes an
     * index-only scan over the tenant's own entries: `Heap Fetches: 0`, 46
     * buffers where the scan read 441. `docs/runbooks/scale-proof.md` has both
     * plans and `pnpm test:scale` holds the card to this index by name.
     *
     * **It does not replace the index above and does not take its work.** That
     * one is not partial, so it is what serves §52's age-group filter over a
     * list that may include §47's archived records; and #81's pair above stays
     * the cheaper answer to every count that does not need a date of birth,
     * because two columns of eight distinct pairs deduplicate to a fraction of
     * this index's size. Both were re-measured in #124 and neither moved.
     *
     * **A barangay reader's card does not use this one either, and should
     * not.** `actorScoped` adds `barangay_id` to their predicate, which this
     * index does not carry, so their card is answered from #81's pair — one
     * barangay's entries rather than the municipality's. Measured in the same
     * runbook section.
     */
    index("residents_municipality_id_date_of_birth_in_circulation_idx")
      .on(table.municipalityId, table.dateOfBirth)
      .where(
        sql`${table.deletedAt} is null and ${residentInCirculation(table.status)}`,
      ),
    /**
     * §53's minors/seniors-by-barangay reports need scope and birth date together.
     * At 300k + 150k residents (#13), neither existing partial index covers all
     * three: PostgreSQL read every tenant's heap. This measured covering index
     * reduces the municipal plan from 13,225 buffers to 2,043 and makes both
     * scopes index-only with zero heap fetches. It costs 23 MB at that size;
     * the narrower count and population indexes remain cheaper for their reads.
     * Full before/after evidence is in docs/runbooks/scale-proof.md.
     */
    index("residents_scoped_birth_date_in_circulation_idx")
      .on(table.municipalityId, table.barangayId, table.dateOfBirth)
      .where(
        sql`${table.deletedAt} is null and ${residentInCirculation(table.status)}`,
      ),
    /**
     * **The two indexes §49's closed-set distributions are answered from** —
     * #124's first finding, measured there and fixed here (PRD §39, §48, §49,
     * §82, §83).
     *
     * `countResidentsBySex` and `countResidentsByCivilStatus` are one grouped
     * pass each: the caller's scope in circulation, `GROUP BY` one column.
     * Nothing narrows on the grouped column — the sex divides a municipality
     * in two and the civil status into six, so there is no selective predicate
     * for an index to *answer*, and that is what #119 read the comment this
     * pair replaces off. It was the wrong question. What makes an index worth
     * having here is not selectivity but **coverage**: the statement needs
     * every in-circulation resident's one value and nothing else, so an index
     * holding the scope and that value answers it from its own pages and never
     * touches the table.
     *
     * Without them #124 measured a sequential scan of the **whole** table —
     * 15,000 rows read to group 9,613, the other municipality's 5,387 read and
     * discarded on every load of the card, at 2.3 ms against the age-group
     * card's 0.89 ms. That is #80's first finding in a third and fourth query,
     * and for the third and fourth time the cost was the deployment's rather
     * than the tenant's. With them it is an index-only scan of the tenant's
     * own entries: `Heap Fetches: 0`, 11 buffers where the scan read 441.
     *
     * **The cost is two more indexes maintained on every registration, and it
     * was accepted deliberately.** #124 refused to take that decision on
     * #119's behalf and recorded the measurement instead; the decision has
     * since been taken with those numbers in hand. An index nobody can find a
     * reason for is an index the next person deletes, so the reason is here:
     * two of §48's eleven cards were reading every other municipality's
     * register, and these are what stop them.
     *
     * **The grouped column is second and `barangay_id` third, and that order
     * is the one thing here that was arrived at by measuring rather than by
     * reasoning.** Three shapes were tried.
     *
     * `(municipality_id, sex)` — what the runbook first proposed — answers a
     * municipal reader perfectly and cannot cover §49's, because `actorScoped`
     * writes `barangay_id` into a barangay reader's predicate: that reader
     * stays on a bitmap heap scan at 297 buffers.
     *
     * `(municipality_id, barangay_id, sex)` covers both and **took three of
     * #81's index's plans**: it is partial on the same predicate and leads
     * with the same two columns, so the planner reached it for §49's total,
     * §49's purok fold and §48's population-by-barangay chart — every one of
     * them correct and every one of them through a wider index than the one
     * built for it, and the assertions that name #81's index by name failed.
     * An index that answers a query it was not added for is an index the next
     * measurement cannot interpret.
     *
     * This shape is the one that does neither. The grouped column second means
     * the entries arrive already grouped — a `GroupAggregate` over the index's
     * own order, with no hash table and no sort — and it means a query that
     * binds `barangay_id` alone cannot use this index as a *range*, so #81's
     * narrower pair keeps every plan it had. (A query that binds the grouped
     * column *as well* can, and one does: see below.) `barangay_id` last is
     * still read off the entry, which is what makes §49's card index-only —
     * 11 buffers, against 297 for the two-column shape and 5 for the one that
     * cost #81's index its work. Paying six buffers on one card to keep five
     * other plans interpretable is the trade, and it is the one taken.
     *
     * **The names are shortened and that is not a style choice.** The literal
     * drizzle shape — `residents_municipality_id_civil_status_barangay_id_…`
     * — runs past the 63 characters PostgreSQL truncates an identifier at,
     * which would leave the created index under a name no migration and no
     * test could predict. `scoped` is the two columns `actorScoped` binds,
     * named once here rather than spelled out past the limit.
     *
     * **One plan outside this dashboard moved, and it moved the right way.**
     * §52's filtered list total names a sex, so all three of the first index's
     * columns bind and it reaches this instead of #81's pair — the same
     * figure, from a bitmap half the size (1,196 entries against 2,408, 293
     * buffers against 297). `tests/scale/resident-registry-scale.test.ts`
     * records it. The index below moved one more, also for the better;
     * nothing else in either proof did.
     *
     * Partial on the same predicate as the two indexes above, built from the
     * same `residentInCirculation` so the three cannot drift apart into the
     * state #91 documents. `pnpm test:scale` holds both cards to these indexes
     * by name and to `Heap Fetches: 0`, under both scopes, and holds #81's
     * index to its own five plans — which is what would catch the second shape
     * above being reintroduced.
     */
    index("residents_scoped_sex_in_circulation_idx")
      .on(table.municipalityId, table.sex, table.barangayId)
      .where(
        sql`${table.deletedAt} is null and ${residentInCirculation(table.status)}`,
      ),
    index("residents_scoped_civil_status_in_circulation_idx")
      .on(table.municipalityId, table.civilStatus, table.barangayId)
      .where(
        sql`${table.deletedAt} is null and ${residentInCirculation(table.status)}`,
      ),
    /**
     * **The index §44's candidate pairs are resolved to their residents
     * through** — #124's second finding, and the one index on this table whose
     * reader is not the registry (PRD §44, §47, §48, §82; #121).
     *
     * A duplicate candidate names two residents and carries neither one's
     * lifecycle nor their barangay, so every read of §44's queue — the page,
     * its total, and §48's "Potential duplicates" card — joins both resident
     * rows to ask "are both still in the register, and are both inside this
     * reader's scope" (`pairInCirculation`, `pairWithinScope` in
     * `src/modules/duplicates/repository.ts`). That is a lookup by
     * `(municipality_id, id)` returning `barangay_id` and a lifecycle test,
     * and before this index there was nothing that could serve it from an
     * index alone: `residents_municipality_id_id_key` above holds the two join
     * columns but is not partial, so the lifecycle needs a heap visit, and the
     * planner read `residents_pkey` — which leads with `id` and therefore is
     * **not** narrowed by the tenant at all — with the municipality, the
     * status and `deleted_at` all applied as heap filters. #124 measured that
     * at 176 buffers for one integer on a dashboard, the tenant's register
     * read twice through a deployment-wide index.
     *
     * With this one both sides are index-only over the tenant's own active
     * entries: 60 buffers for a municipal reader against 176, 58 for a
     * barangay reader against 168, `Heap Fetches: 0` on both. `barangay_id` is
     * the third column and carries no predicate of its own — it is there so
     * `pairWithinScope` is answered from the entry rather than from the row,
     * which is the whole of the difference for §49's reader. It is the largest
     * of the three indexes this migration adds, at three uuids per entry, and
     * that is the price of a lookup key that has to be a whole id.
     *
     * **The predicate is `ACTIVE` and not `residentInCirculation`, and the two
     * are not interchangeable here.** §44's queue asks for the *active* record
     * on both sides — `pairInCirculation` is `status = 'ACTIVE' and deleted_at
     * is null`, which withdraws a pair whose record has been archived as well
     * as one whose record has been merged, and §47's restore puts it back. An
     * index partial on the registry's weaker exclusion would still be usable
     * and would stop being index-*only*, because `status` would then have to
     * be rechecked and is not a column here — #91's failure exactly. It is
     * built from `residentActive` below so that the predicate and this index
     * are one spelling, which is the same discipline `residentInCirculation`
     * exists for.
     *
     * **It answers a second query nobody added it for, and that is now one of
     * its reasons.** §52's status filter narrowed to `ACTIVE` is
     * `residentLifecycle`'s ACTIVE arm — `status = 'ACTIVE' and deleted_at is
     * null` — which is exactly this predicate, and no index carried both
     * halves before: #81's pair is partial on the weaker exclusion, so
     * `status` was left to a heap visit and the planner read the table. That
     * count was a **sequential scan of the whole table** at 441 buffers and is
     * now an index-only scan at 82. It was found reviewing #125 rather than by
     * either proof, and `tests/scale/resident-registry-scale.test.ts` now
     * measures it — an index with an undocumented second reader is one
     * somebody narrows without knowing.
     *
     * **What it does not fix, deliberately.** The join itself stays: the
     * lifecycle and the barangay live on `residents`, and copying them onto
     * `duplicate_candidates` would buy a cheaper count at the price of a
     * denormalisation that archive, restore, merge and transfer all have to
     * maintain — which is precisely the drift §48's card was written to be
     * incapable of. So the pending count still reads the tenant's register,
     * once per side, and the plan that would read the *backlog* instead was
     * measured at 1,358 buffers against this one's 60: a pass over a compact
     * partial index is cheaper than a B-tree descent per pending pair past
     * roughly twenty of them. `docs/runbooks/scale-proof.md` has both plans.
     */
    index("residents_municipality_id_id_barangay_id_active_idx")
      .on(table.municipalityId, table.id, table.barangayId)
      .where(sql`${table.deletedAt} is null and ${residentActive(table.status)}`),
    /**
     * §52's registration and update date ranges, which #79 made filterable
     * and §83 asks for by name.
     *
     * Composite and tenant-first like the three above, and for the same
     * reason: "registered this quarter" is always *this municipality's*
     * registrations, so a single-column index on the timestamp would only ever
     * be the second half of this one. The filters compare the bare column
     * against bound instants (`residentDayRange`), which is what keeps these
     * usable — a predicate written as `date(created_at) = …` would not reach
     * either of them.
     *
     * The sex and the civil status have indexes of their own, two up. This
     * comment used to say they deliberately did not, on the grounds that
     * neither divides a municipality finely enough to be worth one — and #124
     * read the plan behind that guess: a sequential scan of the *table*, the
     * other municipalities' rows read and discarded on every load of the card.
     * Selectivity was the wrong test for an aggregate that has to read every
     * value anyway; coverage was the right one. The pair above is the fix and
     * carries the argument.
     *
     * The age group is a range over `date_of_birth` and does have indexes —
     * both above: the non-partial one for §52's filter, and #124's partial
     * twin for §48's card.
     */
    index("residents_municipality_id_created_at_idx").on(
      table.municipalityId,
      table.createdAt,
    ),
    index("residents_municipality_id_updated_at_idx").on(
      table.municipalityId,
      table.updatedAt,
    ),
    // §83 asks for `last_name` on its own: an alphabetical roster is the
    // registry's default order, and the sort is what the index serves rather
    // than a tenant predicate it already has one for.
    index("residents_last_name_idx").on(table.lastName),
    /**
     * ADR-0007's index: trigram similarity over the one normalized name that
     * §51's search and §42's detection share.
     *
     * GIN with `gin_trgm_ops`, which is what makes `%` and `similarity()`
     * index-backed instead of a sequential scan over the tenant. The extension
     * is declared by the same migration that creates this table, so a database
     * built from the committed migrations alone has it (#73).
     */
    index("residents_normalized_name_trgm_idx").using(
      "gin",
      table.normalizedName.op("gin_trgm_ops"),
    ),
    /**
     * §51's other fuzzy column: the address, as one searchable line (#78).
     *
     * §51 asks a search to find a resident by their address, and §39 spreads
     * one address over four columns. A staff member types "123 Rizal" — a
     * house number and a street, in that order — so the searchable thing is
     * the four columns *joined*, and this indexes exactly the expression
     * `src/modules/residents/repository.ts` matches with `ILIKE`. The two have
     * to be written identically or the planner will not use this, which is why
     * `residentAddressText` below is the one spelling of it and both sides read
     * it.
     *
     * **It exists so that §51's text search has no unindexed branch.** The
     * text term is matched against `normalized_name` by trigram similarity
     * *or* against the address, and an `or` whose second branch has no index
     * is a sequential scan over the whole tenant however good the first index
     * is — which at §82's hundreds of thousands of residents is the search
     * being slow rather than the address search being slow. With both branches
     * indexed the plan is a `BitmapOr` of two GIN scans (§83's "validated with
     * PostgreSQL query plans"; #80 measures it).
     *
     * `coalesce` and `||` rather than `concat_ws`, which reads better and
     * cannot be used: `concat_ws` is *stable* rather than immutable, because
     * it depends on type output functions, and PostgreSQL refuses a
     * non-immutable expression in an index. `unaccent` is out for the same
     * reason, which is why the address is matched by containment rather than
     * by ADR-0007's normalization — accent-insensitivity is a property of the
     * *name* search, where the normalization is stored in a column and does
     * not have to be immutable.
     */
    index("residents_address_trgm_idx").using(
      "gin",
      sql`(${residentAddressText(table)}) gin_trgm_ops`,
    ),
  ],
);

/**
 * §39's address as the one line §51 searches, built from whichever of the four
 * columns a record actually has (#78).
 *
 * A function of the table rather than a constant, so the index definition
 * above and the repository's predicate are the same expression — a
 * character's difference between them is an index PostgreSQL will not use, and
 * a search that reads as slow rather than as broken. The order is the order an
 * address is written in, so "123 Rizal" spans the house number and the street
 * as typed.
 *
 * `''` rather than nothing for an absent column, because `text || null` is
 * null in SQL: one missing purok would otherwise erase the whole address from
 * the search.
 */
export function residentAddressText(table: {
  purokSitio: PgColumn;
  houseNumber: PgColumn;
  street: PgColumn;
  additionalAddress: PgColumn;
}): SQL {
  return sql`coalesce(${table.purokSitio}, '') || ' ' || coalesce(${table.houseNumber}, '') || ' ' || coalesce(${table.street}, '') || ' ' || coalesce(${table.additionalAddress}, '')`;
}

/**
 * The allocator behind `residents.resident_code` (#73, ADR-0019) — one row per
 * municipality, holding the number the next registration will take.
 *
 * A table and not a Postgres sequence, and that is the whole design. A
 * sequence is deliberately non-transactional: `nextval` is not rolled back, so
 * a registration that failed its validation, its constraint or its audit write
 * would burn a number and leave `RES-000007` missing forever. A counter row
 * locked `FOR UPDATE` inside the write transaction rolls back with everything
 * else, which is what makes the codes gapless — and gaplessness is what a
 * municipality reading a code aloud over the phone assumes.
 *
 * The cost is that two registrations in one municipality serialise on this row
 * for the length of one transaction. Accepted: they are two clerks in one
 * municipal hall, not a write-heavy path, and neither fails — the second
 * simply waits and takes the next number.
 *
 * `municipalities` is untouched by a registration, which is the other reason
 * this is its own table: a counter column on the tenant row would make every
 * registration an update to the municipality, contending with branding, domain
 * and status writes that have nothing to do with it.
 */
export const residentCodeCounters = pgTable("resident_code_counters", {
  /**
   * The primary key as well as the foreign key: one counter per municipality,
   * expressed by the table's shape rather than by a constraint somebody has to
   * remember to add.
   */
  municipalityId: uuid("municipality_id")
    .primaryKey()
    .references(() => municipalities.id, { onDelete: "cascade" }),
  /**
   * The number the next registration takes, so the first resident of a
   * municipality is `RES-000001`.
   *
   * Created on demand by the first registration rather than by provisioning or
   * by the seed: a municipality that has never registered anybody has no row,
   * and the allocator inserts one. That keeps the counter out of ADR-0005's
   * two-system provisioning, where a half-created municipality would otherwise
   * have one more thing to be half-created.
   */
  nextValue: integer("next_value").notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type Resident = typeof residents.$inferSelect;
export type NewResident = typeof residents.$inferInsert;
export type ResidentSex = (typeof residentSex.enumValues)[number];
export type CivilStatus = (typeof civilStatus.enumValues)[number];
export type ResidentStatus = (typeof residentStatus.enumValues)[number];
