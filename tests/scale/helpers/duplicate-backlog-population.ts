import { and, eq, isNull, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { duplicateCandidates, residents } from "@/db/schema";

/**
 * §44's backlog, at the size §48's "Potential duplicates" card has to count it
 * (#124, PRD §44, §48, §82, §83).
 *
 * `./registry-population.ts` is the population every other figure on the
 * dashboard is measured against, and it writes residents only. This card is
 * the one §48 figure that is **not** an aggregate of `@/modules/dashboard` —
 * it counts §44's pending candidates, over `duplicate_candidates` joined to
 * both of the residents each pair names, so it needs rows in a second table
 * before there is a plan to read (`src/modules/dashboard/index.ts` argues why
 * the count lives beside the queue it has to agree with).
 *
 * **Written straight to the table rather than through `detectDuplicates`**,
 * for the reason the registry's population is written straight to `residents`:
 * running detection over ten thousand people would take minutes, would measure
 * ADR-0007's normalization and §42's scoring rather than this count's plan,
 * and would raise whatever pairs the fixture's names happened to collide on —
 * which is not a number a measurement can be repeated against.
 *
 * **Pairs are drawn inside one barangay at a time**, which is both what
 * detection actually produces — two records of one person are nearly always
 * filed in the same unit — and what gives a barangay-scoped reader a backlog
 * of their own: `pairWithinScope` requires *both* residents to be in the
 * reader's barangay, so a fixture that paired across units would leave every
 * barangay reader's figure at zero and the predicate with nothing to narrow.
 *
 * **Only residents in circulation are paired**, because `pairInCirculation`
 * would drop the others at read time: a fixture that paired an archived record
 * would be writing rows no plan below ever sees.
 */

/**
 * How many pairs are written per municipality.
 *
 * §44 raises a candidate when a registration looks like somebody already in
 * the register, so a backlog is a fraction of a municipality rather than a
 * multiple of it — but it is a fraction that has to be big enough for the
 * planner to have a *choice* about how to reach the residents it joins. A
 * thousand pairs over ten thousand residents is a tenth, which is heavier than
 * a real municipality's and is chosen for exactly that reason: the plan that
 * matters at scale is the one for a backlog nobody has worked through.
 */
export const SCALE_DUPLICATE_PAIR_COUNT = 1_000;

/**
 * One pair in three is left `PENDING`; the rest are decided.
 *
 * §48's card counts the pending ones alone, so the decided rows are what make
 * `status = 'PENDING'` a predicate that *removes* something — the same reason
 * the registry's population puts a second municipality in the table. Without
 * them a count that had quietly stopped testing the status would return the
 * same number under the same plan.
 */
const PENDING_IN = 3;

export type DuplicateBacklogPopulation = {
  readonly municipalityId: string;
  readonly barangayIds: readonly string[];
  /** Issue #13 retains the same deterministic backlog distribution at larger scale. */
  readonly count?: number;
};

/**
 * Writes one municipality's backlog and leaves the table ready to be planned
 * against.
 *
 * The `VACUUM ANALYZE` at the end is `populateRegistry`'s and is not optional
 * for its first reason: a freshly loaded table has no statistics until
 * autovacuum notices, and a planner working from defaults will pick a join
 * order for a backlog it thinks holds a thousand rows however many are there.
 */
export async function populateDuplicateBacklog(
  db: SchemaDatabase,
  population: DuplicateBacklogPopulation,
): Promise<void> {
  const { municipalityId, barangayIds, count = SCALE_DUPLICATE_PAIR_COUNT } = population;

  if (barangayIds.length === 0) {
    throw new Error("a backlog needs at least one barangay to draw pairs from");
  }

  const perBarangay = Math.ceil(count / barangayIds.length);
  const rows: (typeof duplicateCandidates.$inferInsert)[] = [];

  for (const barangayId of barangayIds) {
    const candidates = await db
      .select({ id: residents.id })
      .from(residents)
      .where(
        and(
          eq(residents.municipalityId, municipalityId),
          eq(residents.barangayId, barangayId),
          eq(residents.status, "ACTIVE"),
          isNull(residents.deletedAt),
        ),
      )
      .orderBy(residents.id)
      .limit(perBarangay * 2);

    for (
      let n = 0;
      n + 1 < candidates.length && rows.length < count;
      n += 2
    ) {
      /*
        `duplicate_candidates_canonical_pair` refuses a row whose first id is
        not the smaller of the two, which is what makes the pair the row's
        identity rather than its direction (§44). The ids arrive in order
        above, so this is already true — it is sorted here anyway, because a
        fixture that depended on the `ORDER BY` above would break silently the
        day somebody removed it.
      */
      const [residentAId, residentBId] = [
        candidates[n]!.id,
        candidates[n + 1]!.id,
      ].sort();

      rows.push({
        municipalityId,
        residentAId: residentAId!,
        residentBId: residentBId!,
        /*
          Spread across §42's range rather than constant, so
          `duplicate_candidates_pending_queue_idx` has an order to offer and
          the planner has statistics on the column rather than one value.
        */
        score: 70 + (rows.length % 31),
        threshold: 70,
        signals: [],
        status: rows.length % PENDING_IN === 0 ? "PENDING" : "NOT_DUPLICATE",
      });
    }
  }

  /*
    A short backlog is refused here rather than left for the suite to notice
    (#124).

    The pairs are drawn from the residents each barangay actually holds in
    circulation, so a population with fewer of them — an uneven split across
    barangays, a heavier archived minority, a smaller `count` — under-fills
    quietly. The suite asserts the pair count, so it would fail; it would fail
    in a test about the *population* several steps away from the fixture that
    produced it, which is the failure worth converting into this one.
  */
  if (rows.length !== count) {
    throw new Error(
      `the backlog needs ${count} pairs and this ` +
        `population only yielded ${rows.length}: there are not enough ` +
        "residents in circulation across its barangays to pair",
    );
  }

  // Stay below PostgreSQL's bind-parameter limit for the production-size backlog.
  for (let offset = 0; offset < rows.length; offset += 1_000) {
    await db.insert(duplicateCandidates).values(rows.slice(offset, offset + 1_000));
  }
  await db.execute(sql`vacuum analyze ${duplicateCandidates}`);
}
