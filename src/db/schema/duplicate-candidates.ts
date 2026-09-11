import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

import { municipalities } from "./municipalities";
import { residents } from "./residents";
import { users } from "./users";

/**
 * §42's matching, stored as the thing a human decides about: a **pair** of
 * residents, the score that raised it, the signals that produced the score,
 * and the judgement somebody recorded against it (PRD §41, §42, §44, §58;
 * #92).
 *
 * A pair and not a flag on a resident, because a duplicate is never a
 * property of one record — "Juan Dela Cruz is a duplicate" is not a statement
 * anybody can act on, and §44's four states are decisions about two records
 * together. That also makes the identity of the thing under review the pair
 * itself, which is what the canonical ordering below exists to enforce.
 *
 * Scoped by `municipality_id` like every other tenant table (§61,
 * CODING_STANDARDS 1.2), and more strongly than by that column alone: the two
 * resident references are **composite** foreign keys carrying the
 * municipality, so a row pairing two residents of different municipalities —
 * or one whose `municipality_id` disagrees with the residents it names — is
 * refused by PostgreSQL rather than by a repository that remembered to check
 * (§15, §19 of #92's acceptance criteria). Cross-municipality detection is
 * explicitly out of the MVP's scope, and this is the table saying so.
 */

/** §44's four states, in the PRD's own vocabulary (CODING_STANDARDS 9.3). */
export const duplicateCandidateStatus = pgEnum("duplicate_candidate_status", [
  "PENDING",
  "CONFIRMED_DUPLICATE",
  "NOT_DUPLICATE",
  "MERGED",
]);

export type DuplicateCandidateStatus =
  (typeof duplicateCandidateStatus.enumValues)[number];

/**
 * The two states #92's create path writes, named so a repository spells
 * neither of them as a string literal.
 *
 * `as const` and not only `satisfies`: `satisfies` checks the value against
 * §44's set but still lets the declaration widen to `string`, and a widened
 * constant is one Drizzle refuses against the enum column — which is the
 * compile error that would push a writer back to the literal these exist to
 * replace.
 */
/** The state a pair is raised in: nobody has looked at it yet (§44). */
export const DUPLICATE_CANDIDATE_PENDING = "PENDING" as const satisfies DuplicateCandidateStatus;
/** The judgement §7's story 4 records: two real people who happen to match. */
export const DUPLICATE_CANDIDATE_NOT_DUPLICATE =
  "NOT_DUPLICATE" as const satisfies DuplicateCandidateStatus;
/**
 * §44's confirmation: these two records are one person, and the consolidation
 * is still to do (#95, #96).
 *
 * The state a merge is performed *from* and the only one it may be performed
 * from, which is why the constant is here rather than spelled at the two call
 * sites that need it: the review writes it and the merge reads it, and a
 * literal in either would be the comparison that survives the value being
 * renamed.
 */
export const DUPLICATE_CANDIDATE_CONFIRMED_DUPLICATE =
  "CONFIRMED_DUPLICATE" as const satisfies DuplicateCandidateStatus;
/**
 * The state a candidate leaves the register in once the two records behind it
 * have been consolidated (§44, §53; #96).
 *
 * Reached by performing a merge and never by asserting one — `DUPLICATE_DECISIONS`
 * in `@/modules/duplicates/review-contract` deliberately excludes it — and
 * written to two different sets of rows by one transaction: the candidate the
 * merge was taken against, and every other pending candidate naming the record
 * that was absorbed, which would otherwise sit on the queue pointing at a row
 * no list will show (`mergeDuplicateCandidate`).
 */
export const DUPLICATE_CANDIDATE_MERGED =
  "MERGED" as const satisfies DuplicateCandidateStatus;

/**
 * The states a candidate can be moved *to*: §44's four, less the one it is
 * raised in.
 *
 * Derived rather than listed, so a fifth state added to the enum above is one
 * `markDuplicateCandidateDecided` accepts without anybody editing a tuple —
 * and `PENDING` is excluded because "undecide this pair" is not a transition
 * anybody takes: it would erase the reviewer and the time off a settled row.
 */
export type DuplicateCandidateDecided = Exclude<DuplicateCandidateStatus, "PENDING">;

export const duplicateCandidates = pgTable(
  "duplicate_candidates",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),

    /**
     * The tenant, and the predicate on every read and write of this table.
     * `cascade` like the residents it pairs: a candidate belonging to a
     * municipality that no longer exists is a candidate for nothing. §46's
     * trail of the decisions taken on it is `restrict` and does not go with
     * it.
     */
    municipalityId: uuid("municipality_id")
      .notNull()
      .references(() => municipalities.id, { onDelete: "cascade" }),

    /**
     * The pair, in the canonical order the `CHECK` below enforces:
     * `resident_a_id` is always the smaller of the two ids.
     *
     * **Enforced by the table rather than by convention**, which is the whole
     * point. Detection can raise the same two records from either direction —
     * registering B finds A, and a later re-detection of A finds B — and a
     * pair stored in two directions is a pair that can hold two contradictory
     * decisions, warn twice about the same people, and appear twice in §44's
     * queue. A convention in a repository is a rule the next writer of this
     * table has to know; a constraint is one they cannot get wrong.
     *
     * `duplicatePair` in `src/modules/duplicates/pair.ts` is the one place the
     * ordering is applied, and it is pure so the direction-independence is
     * unit-testable without a database (CODING_STANDARDS 8.1).
     *
     * The references are composite — `(municipality_id, resident_*_id)`
     * against `residents (municipality_id, id)` — so the tenant of the pair
     * and the tenant of each record it names are the same fact, checked by the
     * database. See the table's own comment above.
     *
     * `cascade`: a resident row is never hard-deleted (CODING_STANDARDS 4.5),
     * so this fires only when the municipality goes, and taking the candidate
     * with it is right.
     */
    residentAId: uuid("resident_a_id").notNull(),
    residentBId: uuid("resident_b_id").notNull(),

    /**
     * §42's similarity score, and the threshold that was in force when it was
     * taken.
     *
     * Whole numbers, because the score is a sum of the weights that fired and
     * exact integer arithmetic is what makes "this signal moved the score by
     * its documented weight" checkable rather than approximately true —
     * `src/modules/duplicates/configuration.ts` argues each weight.
     *
     * The threshold is stored beside the score rather than looked up when the
     * row is read, and that is #98's doing in advance: the weights and the
     * cutoff become settings-backed, so a score recorded last month means
     * nothing next to whatever the cutoff happens to be today. A reviewer
     * reading §44's queue is entitled to know what the number was measured
     * against at the time.
     */
    score: integer("score").notNull(),
    threshold: integer("threshold").notNull(),

    /**
     * Which signals fired and what each contributed — §42's "explain the
     * reasons for a match", stored rather than recomputed.
     *
     * Stored, because the explanation has to survive the weights changing
     * (#98) and the records themselves being corrected: a reviewer opening a
     * candidate next month must read why it was raised, not why it would be
     * raised now. Recomputing would quietly rewrite history the moment either
     * moved.
     *
     * `jsonb` and a list rather than a column per signal: §42's signal set is
     * the thing this phase expects to tune, and a column per signal would make
     * adding one a migration. The shape is
     * `[{ "signal": "NAME_EXACT", "contribution": 45 }, …]`, declared as
     * `DuplicateSignalMatch` in `src/modules/duplicates/contract.ts`, which is
     * also what the dialog (#93) and the queue (#95) read.
     */
    signals: jsonb("signals").notNull(),

    /** When the pair was raised, which is not when it was decided. */
    detectedAt: timestamp("detected_at", { withTimezone: true })
      .notNull()
      .defaultNow(),

    status: duplicateCandidateStatus("status").notNull().default("PENDING"),

    /**
     * Who decided, and when — both null while the status is `PENDING`, and
     * both written together when it stops being.
     *
     * `set null` on the actor for the reason every other attributed column in
     * this schema carries it: a decision taken by somebody who has since left
     * the system is still a decision that was taken, and §46's trail holds the
     * detail of it (§46, `residents.created_by`).
     *
     * A `NOT_DUPLICATE` written by the create path carries both: #92's
     * acceptance criteria ask for the actor and the time against every pair a
     * clerk dismissed, and a decision with nobody's name on it is not one.
     */
    decidedBy: uuid("decided_by").references(() => users.id, {
      onDelete: "set null",
    }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    /**
     * The two composite references, which is where "a candidate cannot reach
     * another municipality's resident" stops being a rule and becomes a fact
     * (#92, §15, §61).
     *
     * `(municipality_id, resident_a_id)` against
     * `residents (municipality_id, id)` rather than `resident_a_id` against
     * `residents (id)`: the second would let a row name this municipality and
     * a resident of another one, and nothing but application code would
     * notice. The first is unsatisfiable for such a row. It is the same
     * argument the `CHECK` below makes about the ordering — a constraint is a
     * rule the next writer of this table cannot get wrong.
     *
     * They need `residents_municipality_id_id_key`, which is declared on
     * `residents` for this and says so.
     */
    foreignKey({
      name: "duplicate_candidates_resident_a_fk",
      columns: [table.municipalityId, table.residentAId],
      foreignColumns: [residents.municipalityId, residents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "duplicate_candidates_resident_b_fk",
      columns: [table.municipalityId, table.residentBId],
      foreignColumns: [residents.municipalityId, residents.id],
    }).onDelete("cascade"),
    /**
     * The canonical ordering, as a constraint (§44; #92).
     *
     * `<` and not `<>`: it is the *ordering* that makes the pair's identity
     * direction-independent, and a check that only refused a self-pair would
     * leave `(A, B)` and `(B, A)` as two rows the unique index below cannot
     * see are the same two people. It refuses a self-pair too, which is the
     * other row this table must never hold — a resident is not a duplicate of
     * themselves.
     */
    check(
      "duplicate_candidates_canonical_pair",
      sql`${table.residentAId} < ${table.residentBId}`,
    ),
    /**
     * One row per pair per tenant. With the check above, this is what makes
     * the pair the row's identity: there is no second direction to store it
     * in, so a re-detection updates the pair it already has rather than
     * raising a second one.
     */
    unique("duplicate_candidates_municipality_id_pair_key").on(
      table.municipalityId,
      table.residentAId,
      table.residentBId,
    ),
    /**
     * §44's queue: a municipality's pending candidates, worst first. Tenant
     * first like every index in this schema, because the tenant predicate is
     * on every query (§61).
     */
    index("duplicate_candidates_municipality_id_status_idx").on(
      table.municipalityId,
      table.status,
    ),
    /**
     * **The index the create path's own read is answered from.** Detection
     * asks, for each resident it is about to warn about, whether this pair has
     * already been decided at all — §7's story 10, "a candidate marked
     * not-a-duplicate stays quiet", widened by #95 to every judgement §44
     * records. That question is asked from both
     * sides of the pair, because which of the two ids is the smaller is an
     * accident of how they were minted, so both columns are indexed.
     *
     * The unique constraint above already serves the `resident_a_id` side as
     * a prefix; this is the other one.
     */
    index("duplicate_candidates_municipality_id_resident_b_id_idx").on(
      table.municipalityId,
      table.residentBId,
    ),
    /**
     * **The order §44's queue is read in, as an index** (#95).
     *
     * The queue's only ordering is the highest score first, because that is
     * the order the work is worth doing in, with the candidate's own id as the
     * tie-break so a page boundary cannot show a row twice or skip one. Stated
     * here so that ordering is the index's rather than a sort of the
     * municipality's whole backlog — at §82's scale the alternative is reading
     * every pending candidate to answer for twenty of them.
     *
     * **Partial, on `PENDING`**, which is what makes it the queue's index
     * rather than the table's. A decided candidate is never listed again, so
     * the settled rows — which is what this table mostly becomes — are simply
     * not in it; the index stays the size of the *backlog* rather than of the
     * history, and the predicate matching the query exactly is what lets
     * PostgreSQL use it at all.
     *
     * It does not replace `..._status_idx` above, which answers "how has this
     * municipality's matching been decided" across every state.
     *
     * **`nullsFirst()` is load-bearing and is not about nulls.** `score` is
     * `notNull`, so there are none — but PostgreSQL's pathkeys carry the nulls
     * ordering, and drizzle's `.desc()` alone emits `DESC NULLS LAST` while a
     * bare `ORDER BY score DESC` means `DESC NULLS FIRST`. The two do not match,
     * so the planner cannot take the ordering from the index and sorts the
     * whole backlog instead — the index still used, the sort still paid, and
     * nothing failing to say so. Spelled here rather than by appending
     * `NULLS LAST` to the query, because the query's ordering is the one a
     * reader should be able to state without knowing about this file.
     */
    index("duplicate_candidates_pending_queue_idx")
      .on(table.municipalityId, table.score.desc().nullsFirst(), table.id)
      .where(sql`${table.status} = 'PENDING'`),
  ],
);

export type DuplicateCandidate = typeof duplicateCandidates.$inferSelect;
export type NewDuplicateCandidate = typeof duplicateCandidates.$inferInsert;
