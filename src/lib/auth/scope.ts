/**
 * Data scope: *which rows*, as opposed to *may this user act at all* (PRD §22,
 * CODING_STANDARDS 1.3).
 *
 * Pure on purpose, and separate from the Clerk-reading resolver: the rule that
 * decides most of §22 is one comparison, and CODING_STANDARDS 8.1 wants it
 * testable without a request or a database. Nothing here reads a header, a
 * claim or a row.
 */

/**
 * The tenant's administrator (PRD §21.2), named rather than spelled at each
 * call site.
 *
 * It earns a constant because §56.2's last-seat guard is a comparison against
 * this role in particular: a municipality whose every `municipal_admin` has
 * been deactivated has nobody who can invite one back, and the guard that
 * refuses that has to name the role it is counting.
 */
export const MUNICIPAL_ADMIN_ROLE = "org:municipal_admin";

/** Clerk's role keys (PRD §21.2). Instance-wide: every municipality shares them (§16.4). */
export const MUNICIPALITY_WIDE_ROLES = [
  MUNICIPAL_ADMIN_ROLE,
  "org:municipal_employee",
] as const;

export const BARANGAY_SCOPED_ROLES = [
  "org:barangay_admin",
  "org:barangay_employee",
] as const;

/**
 * Every role §21.2 declares, as one closed list.
 *
 * It exists for §27's role targeting, which is the one place a role arrives as
 * *input* rather than as something Clerk asserted: §36's administration lets a
 * super administrator name the roles a flag is on for, and that name has to be
 * checked against something at the boundary (CODING_STANDARDS 2.4). Rejecting
 * a role nobody holds is the kinder answer — `resolveScope` already reads an
 * unrecognised role as no access, so targeting one would be configuration that
 * silently denies everybody and looks like a bug in the flag.
 *
 * Derived from the two scope lists rather than restated, so a role added to
 * §21.2 becomes targetable without anyone remembering this line.
 */
export const ORGANIZATION_ROLES = [
  ...MUNICIPALITY_WIDE_ROLES,
  ...BARANGAY_SCOPED_ROLES,
] as const;

export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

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
 * §56.1), and the assignment lives on the actor's `users` row. A newly accepted
 * member therefore has a role and no barangay, so an absent scope is an ordinary
 * state rather than an error — and it resolves to no access rather than to all
 * access (CODING_STANDARDS 1.4).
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
 * Whether a scope reaches a row bearing a given `barangay_id`.
 *
 * Takes the scope rather than reading one, so the whole rule is one pure
 * comparison. It is the predicate `actorScoped` in `src/db/tenant-scope.ts`
 * builds, said in TypeScript rather than in SQL, and the two have to agree:
 * one is what a query filters by and the other is what a caller with a row
 * already in hand asks. Where they disagree, one of them is a hole
 * (#63).
 *
 * The three answers, and why each is the answer:
 *
 * An **absent scope** reaches nothing. A barangay role holds no barangay until
 * one is assigned (§56.1), and that resolves to no access rather than to all
 * access (CODING_STANDARDS 1.4).
 *
 * A **municipality-wide scope** reaches every row of the tenant, including one
 * carrying no barangay at all — the municipality's own records, which is what a
 * null `barangay_id` means on a tenant-owned table. Denying it would be a false
 * refusal rather than a safe one: `actorScoped` adds no barangay predicate for
 * this scope, so the query already returns the row, and a caller checking this
 * function instead would hide a municipality's records from its own staff
 * (§22, §78's "municipal employee → municipality residents ✓"). The tenant
 * predicate is still on the query either way (CODING_STANDARDS 1.2); this
 * answers only whether a barangay narrows it further.
 *
 * A **barangay scope** reaches its own barangay and nothing else — and a null
 * `barangay_id` is *not* its own. That is the silent match-everything
 * CODING_STANDARDS 1.4 warns about: the row belongs to the municipality and to
 * no barangay, so it is reachable by neither barangay actor, and comparing it
 * against a nullable value would hand it to both.
 */
export function scopeAllowsBarangay(scope: MaybeScope, barangayId: string | null): boolean {
  if (scope === null) {
    return false;
  }

  if (scope.kind === "MUNICIPALITY") {
    return true;
  }

  return barangayId !== null && scope.barangayId === barangayId;
}
