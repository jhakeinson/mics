/**
 * §27's role targeting, and where it is stored.
 *
 * §29 puts "optional role/user targeting" below the municipality override, and
 * §28 gives a flag row exactly one place to keep anything that is not
 * `enabled` — its `config`. So targeting is a reserved key inside that JSON
 * rather than a column: a column would have to be added again for every
 * targeting dimension §27 lists (role, user, environment), and the row already
 * carries a JSON document whose shape the flag owns.
 *
 * ADR-0009 records that decision and the one that goes with it — targeting
 * only ever subtracts. Pure, and free of the database and the OpenFeature SDK:
 * this shape is read during evaluation and written by §36's administration
 * (#51), and both have to agree about it. One definition, so they cannot.
 */

/** The reserved key. A feature's own configuration may use any other. */
export const ROLE_TARGETING_KEY = "roles";

/**
 * The roles a flag is on for, or `null` when the row targets no role at all.
 *
 * `null` and "an empty list" are different answers and both are reachable:
 * absent means §27's targeting was never configured, so the layer below stands
 * for everybody, while `[]` means the flag is on for nobody — which is how a
 * capability is staged before its first role is admitted.
 *
 * A sentinel rather than a throw, and a sentinel for every malformed shape
 * (CODING_STANDARDS 2.1): the column is JSONB written by an earlier release or
 * by hand, so a `roles` that is not an array of strings is an expected
 * condition. It reads as "no targeting configured", which is the reading that
 * cannot silently narrow a capability away from the staff who have it today —
 * and it can never widen one either, because targeting only subtracts
 * (ADR-0009).
 */
export function parseRoleTargeting(config: unknown): readonly string[] | null {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return null;
  }

  const roles = (config as Record<string, unknown>)[ROLE_TARGETING_KEY];

  if (!Array.isArray(roles) || !roles.every((role) => typeof role === "string")) {
    return null;
  }

  return roles;
}

/**
 * Whether an actor's role passes the targeting a flag declares.
 *
 * An actor with no role at all fails targeting whenever any is configured. A
 * role is `null` for a session that has not been reconciled to an organization
 * (§20.1) and for the platform hostname, and admitting those to a
 * role-targeted capability would be reading an absent value as a permissive
 * one — the mistake CODING_STANDARDS 1.4 is about.
 */
export function roleIsTargeted(roles: readonly string[], role: string | null): boolean {
  return role !== null && roles.includes(role);
}
