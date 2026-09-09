/**
 * Data scope: *which rows*, as opposed to *may this user act at all* (PRD §22,
 * CODING_STANDARDS 1.3).
 *
 * Pure on purpose, and separate from the Clerk-reading resolver: the rule that
 * decides most of §22 is one comparison, and CODING_STANDARDS 8.1 wants it
 * testable without a request or a database. Nothing here reads a header, a
 * claim or a row.
 */

/** Clerk's role keys (PRD §21.2). Instance-wide: every municipality shares them (§16.4). */
export const MUNICIPALITY_WIDE_ROLES = [
  "org:municipal_admin",
  "org:municipal_employee",
] as const;

export const BARANGAY_SCOPED_ROLES = [
  "org:barangay_admin",
  "org:barangay_employee",
] as const;

/**
 * The rows an actor may reach inside the tenant the hostname resolved.
 *
 * `MUNICIPALITY` is tenant-wide, not platform-wide: the `municipality_id`
 * predicate is still on every query (CODING_STANDARDS 1.2), and this only
 * answers whether a barangay predicate narrows it further.
 */
export type Scope =
  | { readonly kind: "MUNICIPALITY" }
  | { readonly kind: "BARANGAY"; readonly barangayId: string };

/**
 * The absent scope, modelled as `null` from the start.
 *
 * A barangay role holds no barangay until one is assigned in MICS (§22.1,
 * §56.1), and the assignment lives in the `users` mirror, which is Phase 5.
 * So an absent scope is the *normal* state of a barangay role today, not an
 * error — and it resolves to no access rather than to all access
 * (CODING_STANDARDS 1.4).
 */
export type MaybeScope = Scope | null;

const MUNICIPALITY_WIDE: ReadonlySet<string> = new Set(MUNICIPALITY_WIDE_ROLES);
const BARANGAY_SCOPED: ReadonlySet<string> = new Set(BARANGAY_SCOPED_ROLES);

/**
 * The scope a role and a barangay assignment resolve to.
 *
 * Every path that is not a recognised role holding the assignment it needs
 * returns `null`, including an unrecognised role: the role set is Clerk's
 * (§16.4), so a role this build has never heard of is untrusted input, and the
 * safe reading of it is no access (CODING_STANDARDS 1.4, 2.1).
 */
export function resolveScope(role: string | null, barangayId: string | null): MaybeScope {
  if (role !== null && MUNICIPALITY_WIDE.has(role)) {
    return { kind: "MUNICIPALITY" };
  }

  if (role !== null && BARANGAY_SCOPED.has(role) && barangayId !== null) {
    return { kind: "BARANGAY", barangayId };
  }

  return null;
}

/**
 * Whether a scope reaches a given barangay's rows.
 *
 * Takes the scope rather than reading one, so the whole rule is one pure
 * comparison. Both `null` cases deny: an absent scope reaches nothing
 * (CODING_STANDARDS 1.4), and a row whose `barangay_id` is null is not
 * "everyone's row" — comparing against a nullable value is the silent
 * match-everything the rule warns about.
 */
export function scopeAllowsBarangay(scope: MaybeScope, barangayId: string | null): boolean {
  if (scope === null || barangayId === null) {
    return false;
  }

  return scope.kind === "MUNICIPALITY" || scope.barangayId === barangayId;
}
