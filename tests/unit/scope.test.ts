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

  it("denies a row with no barangay rather than matching everything", () => {
    // The silent match-everything CODING_STANDARDS 1.4 warns about: a null
    // `barangay_id` is not "everyone's row".
    expect(scopeAllowsBarangay({ kind: "BARANGAY", barangayId: BARANGAY }, null)).toBe(false);
    expect(scopeAllowsBarangay({ kind: "MUNICIPALITY" }, null)).toBe(false);
  });
});
