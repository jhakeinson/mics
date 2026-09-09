import { describe, expect, it } from "vitest";

import {
  SCOPE_KEY_PARAM,
  computeScopeKey,
  readScopeKey,
  scopeKeyRefusalError,
  verifyScopeKey,
  withScopeKey,
  type ScopeIdentity,
} from "@/lib/api/scope-key";

/**
 * ADR-0004's key, tested as what it is: a hash and a comparison, with no
 * request, no Clerk and no database in sight (CODING_STANDARDS 8.1).
 *
 * The properties worth asserting are not "the hash equals this string" — that
 * would break on a rename of nothing (CODING_STANDARDS 8.4) — but that the key
 * separates every identity a response varies by, and that a key which is not
 * the request's own is refused.
 */

const SAN_ROQUE = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const EXAMPLE_CITY = "0192f0e1-4c2a-7f3b-8a11-000000000002";
const BARANGAY_ONE = "0192f0e1-4c2a-7f3b-8a11-000000000011";
const BARANGAY_TWO = "0192f0e1-4c2a-7f3b-8a11-000000000012";

const reader: ScopeIdentity = {
  municipalityId: SAN_ROQUE,
  actorRole: "org:municipal_employee",
  permissions: ["org:audit:read", "org:resident:read"],
  scope: { kind: "MUNICIPALITY" },
};

const url = (query = "") => `https://sanroque.example.gov.ph/api/audit-logs${query}`;

const read = (query = "") => ({ method: "GET", url: url(query) });

describe("computeScopeKey", () => {
  it("is stable for one identity, so a second render hits the same cache entry", () => {
    expect(computeScopeKey(reader)).toBe(computeScopeKey({ ...reader }));
  });

  it("is opaque: neither the municipality, the role nor the barangay is legible", () => {
    const key = computeScopeKey({
      ...reader,
      actorRole: "org:barangay_employee",
      scope: { kind: "BARANGAY", barangayId: BARANGAY_ONE },
    });

    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(key).not.toContain(SAN_ROQUE);
    expect(key).not.toContain(BARANGAY_ONE);
    expect(key).not.toMatch(/barangay/i);
  });

  it.each([
    ["another municipality", { ...reader, municipalityId: EXAMPLE_CITY }],
    ["no municipality at all", { ...reader, municipalityId: null }],
    ["another role", { ...reader, actorRole: "org:municipal_admin" }],
    ["no role", { ...reader, actorRole: null }],
    ["a barangay scope", { ...reader, scope: { kind: "BARANGAY", barangayId: BARANGAY_ONE } }],
    ["no scope", { ...reader, scope: null }],
    ["another set of permissions", { ...reader, permissions: ["org:resident:read"] }],
    ["no permissions at all", { ...reader, permissions: [] }],
  ] satisfies [string, ScopeIdentity][])("differs for %s", (_case, other) => {
    expect(computeScopeKey(other)).not.toBe(computeScopeKey(reader));
  });

  it("does not depend on the order Clerk lists the permissions in", () => {
    expect(
      computeScopeKey({ ...reader, permissions: ["org:resident:read", "org:audit:read"] }),
    ).toBe(computeScopeKey({ ...reader, permissions: ["org:audit:read", "org:resident:read"] }));
  });

  it("separates two barangays of the same municipality (§22, CODING_STANDARDS 1.2)", () => {
    const inOne = computeScopeKey({
      ...reader,
      actorRole: "org:barangay_employee",
      scope: { kind: "BARANGAY", barangayId: BARANGAY_ONE },
    });
    const inTwo = computeScopeKey({
      ...reader,
      actorRole: "org:barangay_employee",
      scope: { kind: "BARANGAY", barangayId: BARANGAY_TWO },
    });

    expect(inOne).not.toBe(inTwo);
  });

  it("does not let one field's value spill into the next", () => {
    // Without a separator the two would canonicalise to the same string, and
    // one scope would read the other's cached rows.
    expect(
      computeScopeKey({ ...reader, municipalityId: "a", actorRole: "b|c", scope: null }),
    ).not.toBe(
      computeScopeKey({ ...reader, municipalityId: "a|b", actorRole: "c", scope: null }),
    );
  });
});

describe("withScopeKey", () => {
  it("appends the key without disturbing the read's own parameters", () => {
    const target = withScopeKey(url("?limit=25&offset=50"), computeScopeKey(reader));

    expect(target.searchParams.get("limit")).toBe("25");
    expect(target.searchParams.get("offset")).toBe("50");
    expect(target.searchParams.get(SCOPE_KEY_PARAM)).toBe(computeScopeKey(reader));
  });

  it("replaces a key the path arrived with, rather than adding a second", () => {
    const target = withScopeKey(url(`?${SCOPE_KEY_PARAM}=borrowed`), computeScopeKey(reader));

    expect(target.searchParams.getAll(SCOPE_KEY_PARAM)).toEqual([computeScopeKey(reader)]);
  });
});

describe("readScopeKey", () => {
  it("returns a sentinel rather than throwing on a read that carries none", () => {
    expect(readScopeKey(url())).toBeNull();
  });
});

describe("verifyScopeKey", () => {
  it("accepts the key the identity computes", () => {
    expect(verifyScopeKey(reader, read(`?${SCOPE_KEY_PARAM}=${computeScopeKey(reader)}`))).toEqual({
      kind: "MATCH",
    });
  });

  it("refuses a read that carries no key: the parameter is required (ADR-0004)", () => {
    expect(verifyScopeKey(reader, read())).toEqual({ kind: "ABSENT" });
  });

  it("refuses a key borrowed from another scope, which is the whole point", () => {
    const borrowed = computeScopeKey({ ...reader, municipalityId: EXAMPLE_CITY });

    expect(verifyScopeKey(reader, read(`?${SCOPE_KEY_PARAM}=${borrowed}`))).toEqual({
      kind: "MISMATCH",
    });
  });

  it("refuses an invented key", () => {
    expect(verifyScopeKey(reader, read(`?${SCOPE_KEY_PARAM}=deadbeef`))).toEqual({
      kind: "MISMATCH",
    });
  });

  it("requires one of a HEAD, whose response is cached like a GET's", () => {
    expect(verifyScopeKey(reader, { method: "head", url: url() })).toEqual({ kind: "ABSENT" });
  });

  it("does not require one of a write, whose response is never cached", () => {
    expect(verifyScopeKey(reader, { method: "POST", url: url() })).toEqual({
      kind: "NOT_REQUIRED",
    });
  });

  it("still refuses a write that carries somebody else's key", () => {
    const borrowed = computeScopeKey({ ...reader, scope: null });

    expect(
      verifyScopeKey(reader, { method: "POST", url: url(`?${SCOPE_KEY_PARAM}=${borrowed}`) }),
    ).toEqual({ kind: "MISMATCH" });
  });
});

describe("scopeKeyRefusalError", () => {
  it("reports a forgery exactly as it reports an absent key", () => {
    const absent = scopeKeyRefusalError("ABSENT");
    const mismatch = scopeKeyRefusalError("MISMATCH");

    // Same contract failure, so nothing on the wire tells the two apart — a
    // borrowed key buys no information either (CODING_STANDARDS 7.2).
    expect(mismatch.code).toBe(absent.code);
    expect(absent.code).toBe("VALIDATION_FAILED");
  });

  it("tells the operator which of the two happened", () => {
    expect(scopeKeyRefusalError("ABSENT").logFields).toEqual({
      refusalReason: "SCOPE_KEY_ABSENT",
    });
    expect(scopeKeyRefusalError("MISMATCH").logFields).toEqual({
      refusalReason: "SCOPE_KEY_MISMATCH",
    });
  });
});
