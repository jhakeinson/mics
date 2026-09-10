import { describe, expect, it } from "vitest";

import {
  BARANGAY_SCOPED_ROLES,
  MUNICIPALITY_WIDE_ROLES,
  resolveScope,
  scopeAllowsBarangay,
  type MaybeScope,
} from "@/lib/auth/scope";

/**
 * Data scope (PRD §22). Pure, so the rule the platform's row-level safety
 * rests on is tested without a database or a request (CODING_STANDARDS 8.1).
 */

const BARANGAY = "0192f0e1-4c2a-7f3b-8a11-000000000012";
const OTHER_BARANGAY = "0192f0e1-4c2a-7f3b-8a11-000000000013";

describe("resolveScope", () => {
  it.each(MUNICIPALITY_WIDE_ROLES)("gives %s the whole tenant", (role) => {
    expect(resolveScope(role, null)).toEqual({ kind: "MUNICIPALITY" });
  });

  it.each(BARANGAY_SCOPED_ROLES)("narrows %s to its assigned barangay", (role) => {
    expect(resolveScope(role, BARANGAY)).toEqual({ kind: "BARANGAY", barangayId: BARANGAY });
  });

  it.each(BARANGAY_SCOPED_ROLES)(
    "gives %s no scope at all until a barangay is assigned (CODING_STANDARDS 1.4)",
    (role) => {
      // §56.1: a newly accepted member holds a role and no barangay. That is
      // the normal state, and it resolves to no access rather than all access.
      expect(resolveScope(role, null)).toBeNull();
    },
  );

  it("gives an unrecognised role no scope", () => {
    // The role set is Clerk's (§16.4), so a role this build never heard of is
    // untrusted input and the safe reading is no access.
    expect(resolveScope("org:auditor_general", BARANGAY)).toBeNull();
    expect(resolveScope("", BARANGAY)).toBeNull();
  });

  it("gives a session with no role no scope", () => {
    expect(resolveScope(null, BARANGAY)).toBeNull();
  });
});

describe("scopeAllowsBarangay", () => {
  it("denies everything when the scope is absent", () => {
    expect(scopeAllowsBarangay(null, BARANGAY)).toBe(false);
    expect(scopeAllowsBarangay(null, null)).toBe(false);
  });

  it("lets a municipality-wide scope reach any barangay in the tenant", () => {
    const scope: MaybeScope = { kind: "MUNICIPALITY" };

    expect(scopeAllowsBarangay(scope, BARANGAY)).toBe(true);
    expect(scopeAllowsBarangay(scope, OTHER_BARANGAY)).toBe(true);
  });

  it("lets a barangay scope reach its own barangay and no other (§22)", () => {
    const scope: MaybeScope = { kind: "BARANGAY", barangayId: BARANGAY };

    expect(scopeAllowsBarangay(scope, BARANGAY)).toBe(true);
    expect(scopeAllowsBarangay(scope, OTHER_BARANGAY)).toBe(false);
  });

  it("denies a barangay scope a row with no barangay, rather than matching everything", () => {
    // The silent match-everything CODING_STANDARDS 1.4 warns about: a null
    // `barangay_id` is not "everyone's row", so neither barangay reaches it.
    expect(scopeAllowsBarangay({ kind: "BARANGAY", barangayId: BARANGAY }, null)).toBe(false);
    expect(scopeAllowsBarangay({ kind: "BARANGAY", barangayId: OTHER_BARANGAY }, null)).toBe(false);
  });

  it("lets a municipality-wide scope reach a row with no barangay (#63)", () => {
    // Changed deliberately, and the reason is in the function's own header
    // (CODING_STANDARDS 8.5). This used to answer `false`, which disagreed with
    // the predicate the query actually runs: `actorScoped` adds no barangay
    // narrowing for a municipality-wide scope, so the municipality's own rows
    // — the ones carrying no `barangay_id` — are returned. Denying them here
    // was a false refusal waiting for its first caller, not a safe default, and
    // §78's "municipal employee → municipality residents ✓" is the row it would
    // have broken.
    expect(scopeAllowsBarangay({ kind: "MUNICIPALITY" }, null)).toBe(true);
  });
});

/**
 * The same rule as a grid rather than as a handful of examples (#63).
 *
 * §78's matrix is a matrix, and the cases above read each cell of it one at a
 * time — which is how a cell goes missing. Here the actors and the rows are
 * enumerated and every combination is asserted against an answer written out by
 * hand, so a scope kind or a row shape added later has no cell to hide in.
 */
describe("the scope grid, enumerated (§22, §78)", () => {
  /** An actor, named by the role and assignment `resolveScope` derives it from. */
  const ACTORS = [
    {
      name: "a municipal administrator",
      scope: resolveScope("org:municipal_admin", null),
    },
    {
      name: "a municipal employee",
      scope: resolveScope("org:municipal_employee", null),
    },
    {
      name: "a barangay administrator assigned to Barangay 1",
      scope: resolveScope("org:barangay_admin", BARANGAY),
    },
    {
      name: "a barangay employee assigned to Barangay 2",
      scope: resolveScope("org:barangay_employee", OTHER_BARANGAY),
    },
    {
      name: "a barangay employee with no barangay assigned",
      scope: resolveScope("org:barangay_employee", null),
    },
  ] as const;

  /** A row, named by the `barangay_id` it carries. */
  const ROWS = [
    { name: "a row of Barangay 1", barangayId: BARANGAY },
    { name: "a row of Barangay 2", barangayId: OTHER_BARANGAY },
    // The row §22.1 and CODING_STANDARDS 1.4 are really about: it belongs to
    // the municipality and to no barangay.
    { name: "a row belonging to no barangay", barangayId: null },
  ] as const;

  /**
   * Which actors reach which rows. Written out rather than computed from
   * `scopeAllowsBarangay`, because a table derived from the function under test
   * agrees with it however it changes (CODING_STANDARDS 8.4).
   */
  const REACHES: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {
    "a municipal administrator": {
      "a row of Barangay 1": true,
      "a row of Barangay 2": true,
      "a row belonging to no barangay": true,
    },
    "a municipal employee": {
      "a row of Barangay 1": true,
      "a row of Barangay 2": true,
      "a row belonging to no barangay": true,
    },
    "a barangay administrator assigned to Barangay 1": {
      "a row of Barangay 1": true,
      "a row of Barangay 2": false,
      "a row belonging to no barangay": false,
    },
    "a barangay employee assigned to Barangay 2": {
      "a row of Barangay 1": false,
      "a row of Barangay 2": true,
      "a row belonging to no barangay": false,
    },
    "a barangay employee with no barangay assigned": {
      "a row of Barangay 1": false,
      "a row of Barangay 2": false,
      "a row belonging to no barangay": false,
    },
  };

  const CELLS = ACTORS.flatMap((actor) =>
    ROWS.map((row) => ({
      name: `${actor.name} reaches ${row.name}: ${REACHES[actor.name]?.[row.name]}`,
      scope: actor.scope,
      barangayId: row.barangayId,
      expected: REACHES[actor.name]?.[row.name],
    })),
  );

  it("is a complete grid, and not an empty one", () => {
    // `it.each([])` registers nothing and reports success, so the count is
    // asserted before the cells run — a grid that lost a dimension must fail
    // rather than fall silent.
    expect(ACTORS.length).toBeGreaterThan(0);
    expect(ROWS.length).toBeGreaterThan(0);
    expect(CELLS.length).toBe(ACTORS.length * ROWS.length);
    expect(CELLS.filter((cell) => cell.expected === undefined)).toEqual([]);

    // Both directions of the nullable comparison are in the grid: an absent
    // scope, and a row with no barangay.
    expect(ACTORS.some((actor) => actor.scope === null)).toBe(true);
    expect(ROWS.some((row) => row.barangayId === null)).toBe(true);
  });

  it.each(CELLS)("$name", ({ scope, barangayId, expected }) => {
    expect(scopeAllowsBarangay(scope, barangayId)).toBe(expected);
  });

  it("gives the absent scope no row at all, whatever the row carries", () => {
    // Stated once more as a property rather than as three cells: the danger
    // CODING_STANDARDS 1.4 names is an empty scope read as an unrestricted one,
    // and it must not depend on which row is asked about.
    const absent = resolveScope("org:barangay_admin", null);

    expect(absent).toBeNull();
    expect(ROWS.map((row) => scopeAllowsBarangay(absent, row.barangayId))).toEqual(
      ROWS.map(() => false),
    );
  });
});
