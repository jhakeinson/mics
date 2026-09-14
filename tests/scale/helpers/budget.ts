/**
 * **§82's budget, as the four suites in this directory all measure it**
 * (#80, #105, #107, #124; PRD §82, §83).
 *
 * Every scale proof here asks the same two questions of every query it reads:
 * which index answered it, and did it stay inside the budget. The first is
 * `./query-plan.ts`'s. The second is this file, and until #124 it was nine
 * declarations restated in each of four test files — the same two ceilings,
 * the same factor, the same floor, the same median of the same sample count.
 * `./query-plan.ts` says where the line is: *"if a fourth caller appears, that
 * is the moment to promote this file and rewrite the inline copies against
 * it."* The fourth appeared.
 *
 * **What is deliberately *not* here is `OBSERVED`.** Each suite records its
 * own measured figures, because those are a property of the queries it
 * measures and of nothing else; what is shared is how a recorded figure
 * becomes a budget. A suite that imported its numbers from here would be a
 * suite whose baseline could be moved by a ticket that never read its plans.
 */

/**
 * §82's absolute ceiling for one statement, in milliseconds — the figure no
 * statement may exceed however fast the machine is.
 *
 * §82 asks for "tens of thousands" and "hundreds of thousands" of residents
 * and names no number, so a number had to be chosen and defended. On its own
 * it is far too loose to catch anything: the statements these suites measure
 * run in single-digit milliseconds, so a fiftyfold regression would pass it
 * untouched. `OBSERVED` in each suite is what makes the budget bite; this is
 * the floor under it.
 *
 * It is `EXPLAIN (ANALYZE)`'s own `Execution Time` — the database's share
 * alone, with the driver, the pool and drizzle excluded, and the figure a plan
 * change moves.
 */
export const DATABASE_MS = 50;

/**
 * The same ceiling for the wall clock of a whole repository call: every
 * statement it sends, the driver and the row mapping — what a page actually
 * waits for, and the noisier of the two.
 */
export const CALL_MS = 250;

/**
 * How far above a recorded figure a budget sits.
 *
 * An order of magnitude, not a percentage, because what these suites are for
 * is a plan that changed: the registry's search losing its GIN indexes was
 * measured at six times its plan, and a slower laptop is not. A tighter
 * multiple would fail on hardware rather than on regressions, and the whole
 * arrangement would be turned off.
 */
export const REGRESSION_FACTOR = 10;

/**
 * The smallest budget any measurement is held to.
 *
 * Most of these statements are sub-millisecond, and ten times a sub-
 * millisecond figure is still a budget in which scheduling noise is most of
 * the measurement. This keeps those held to something a busy machine can meet.
 */
export const JITTER_FLOOR_MS = 5;

/** The budget one measurement is held to: an order of magnitude above what it
 * was recorded at, never below the noise floor, and never above §82's own
 * ceiling. */
export function budgetFor(observedMs: number, ceilingMs: number): number {
  return Math.min(
    Math.max(observedMs * REGRESSION_FACTOR, JITTER_FLOOR_MS),
    ceilingMs,
  );
}

/**
 * How many times each measurement is taken, and how many of those are thrown
 * away.
 *
 * The median of the kept runs, not the mean: one scheduler hiccup should not
 * decide whether a query is within budget, and a median of nine is stable
 * enough to compare between runs while costing under a second.
 */
export const WARMUPS = 3;
export const SAMPLES = 9;

/** The middle of the kept samples — see `SAMPLES`. */
export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);

  return sorted[Math.floor(sorted.length / 2)]!;
}
