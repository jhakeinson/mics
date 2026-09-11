import { sql, type SQL } from "drizzle-orm";
import {
  date,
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
     * (#81, PRD §50, §82, §83).
     *
     * A list page is two statements, and this is the one for the second. The
     * page of rows stops after twenty and reaches them through
     * `residents_last_name_idx`; the total has to find *every* row the
     * predicate matches, and for an unfiltered read that predicate is the
     * tenant and `deleted_at is null` and nothing else (`residentLifecycle`).
     * None of the indexes above can answer that: each of them can find the
     * tenant's rows by its leading column, but not one holds `deleted_at`, so
     * every row found needs a heap visit to be tested — which is more
     * expensive than reading the table, and the planner was right to read the
     * table instead.
     *
     * **What made that worth an index rather than a note is that the cost was
     * the whole table's and not the tenant's.** #80 measured a sequential scan
     * reading 15,000 rows to count 9,697, so one large municipality slowed the
     * first list page of every *other* municipality on the deployment. The
     * partial index removes that coupling: the rows it holds are the tenant's
     * own, and the count is an index-only scan over them — `Heap Fetches: 0`,
     * because `deleted_at is null` is the index's own predicate and nothing is
     * left to recheck.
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
    index("residents_municipality_id_barangay_id_not_deleted_idx")
      .on(table.municipalityId, table.barangayId)
      .where(sql`${table.deletedAt} is null`),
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
     * There is deliberately no index for the sex, the civil status or the age
     * group. The first two divide a municipality into two and six, which the
     * planner is right to answer with a scan of the rows the tenant predicate
     * already narrowed to; the third is a range over `date_of_birth`, which
     * has its own index above. #80 is the ticket that checks the plans rather
     * than the guesses.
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
