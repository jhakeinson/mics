/**
 * Recognising Postgres' unique violation, so a constraint the schema states
 * can be reported as the conflict it is rather than as a driver error and a
 * 500 (CODING_STANDARDS 7.1).
 *
 * Shared by the repositories that rely on a UNIQUE constraint as their last
 * word — `psgc_code` and `clerk_org_id` on `municipalities` (#29),
 * `hostname` on `municipality_domains` (§12, #31) — because a second copy of
 * the SQLSTATE and the `cause`-walking below would be the copy that stops
 * recognising a wrapped error.
 */

/** Postgres' `unique_violation`. */
const UNIQUE_VIOLATION = "23505";

/**
 * Walks the `cause` chain, because Drizzle wraps a driver error in a
 * `DrizzleQueryError` and the SQLSTATE is on the error underneath.
 */
function driverError(thrown: unknown): { code?: unknown; constraint?: unknown } | null {
  for (let error = thrown; error !== undefined && error !== null; ) {
    if ((error as { code?: unknown }).code === UNIQUE_VIOLATION) {
      return error as { code?: unknown; constraint?: unknown };
    }

    error = (error as { cause?: unknown }).cause;
  }

  return null;
}

export function isUniqueViolation(thrown: unknown): boolean {
  return driverError(thrown) !== null;
}

/**
 * Which constraint was violated, when the driver said. For the log: a table
 * with more than one unique index — `municipality_domains` has two (§12,
 * §60) — otherwise reports both conflicts identically to an operator, and the
 * caller is deliberately told nothing either way (CODING_STANDARDS 7.2).
 */
export function uniqueViolationConstraint(thrown: unknown): string | null {
  const constraint = driverError(thrown)?.constraint;

  return typeof constraint === "string" ? constraint : null;
}
