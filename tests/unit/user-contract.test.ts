import { describe, expect, it } from "vitest";

import { ORGANIZATION_ROLES } from "@/lib/auth/scope";
import {
  barangayApplies,
  DEFAULT_USER_PAGE_SIZE,
  isUserAssignmentField,
  MAX_USER_PAGE_SIZE,
  UNASSIGNED_BARANGAY,
  userAssignmentInput,
  userListQuery,
  userStatusInput,
  USER_SORTS,
} from "@/modules/users/contract";
import { ROLE_LABELS, roleLabel } from "@/app/settings/users/labels";
import { nextDirection, userListSearch } from "@/app/settings/users/query";

/**
 * §56's boundary, and the pure rules behind its screen (#61).
 *
 * All of it is pure — a zod parse, a predicate, a URL built from a parsed query
 * — so none of it needs a database (CODING_STANDARDS 8.1). What the rules do to
 * real rows is `tests/integration/user-administration.test.ts`.
 */

const BARANGAY_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000a1";

describe("the assignment contract (§56.1)", () => {
  it("takes a role and a barangay together, both required", () => {
    expect(
      userAssignmentInput.parse({ role: "org:barangay_admin", barangayId: BARANGAY_ID }),
    ).toEqual({ role: "org:barangay_admin", barangayId: BARANGAY_ID });

    // A patch naming only one half would make the screen decide whether an
    // unsent barangay meant "leave it" or "clear it", and §56.1's whole point
    // is that there is one answer to give.
    expect(userAssignmentInput.safeParse({ role: "org:barangay_admin" }).success).toBe(
      false,
    );
  });

  it("reads null as clearing the assignment, not as omitting it", () => {
    expect(
      userAssignmentInput.parse({ role: "org:barangay_employee", barangayId: null }),
    ).toEqual({ role: "org:barangay_employee", barangayId: null });
  });

  it("refuses a role outside §21.2's closed set", () => {
    expect(
      userAssignmentInput.safeParse({ role: "org:super_admin", barangayId: null }).success,
    ).toBe(false);
    // A role this build has never heard of is untrusted input, and
    // `resolveScope` already reads one as no access — so it must not reach a
    // Clerk write either (CODING_STANDARDS 2.1).
    expect(userAssignmentInput.safeParse({ role: "admin", barangayId: null }).success).toBe(
      false,
    );
  });

  it("refuses a barangay id that is not a UUID before it reaches a query", () => {
    expect(
      userAssignmentInput.safeParse({ role: "org:barangay_admin", barangayId: "1; drop" })
        .success,
    ).toBe(false);
  });
});

describe("whether a barangay applies to a role (§22.1)", () => {
  it("is true of exactly the barangay-scoped roles", () => {
    expect(barangayApplies("org:barangay_admin")).toBe(true);
    expect(barangayApplies("org:barangay_employee")).toBe(true);
    expect(barangayApplies("org:municipal_admin")).toBe(false);
    expect(barangayApplies("org:municipal_employee")).toBe(false);
  });

  it("is false of a role it has never heard of", () => {
    // The safe reading of an unrecognised role, matching `resolveScope`'s: it
    // gets no barangay rather than an unchecked one.
    expect(barangayApplies("org:something_new")).toBe(false);
  });
});

describe("the status contract (§56.2)", () => {
  it("takes the column's two states and nothing else", () => {
    expect(userStatusInput.parse({ status: "INACTIVE" })).toEqual({ status: "INACTIVE" });
    expect(userStatusInput.safeParse({ status: "ARCHIVED" }).success).toBe(false);
    expect(userStatusInput.safeParse({ status: "" }).success).toBe(false);
  });
});

describe("the list query (§56, §82)", () => {
  it("defaults to the first page of the whole list, ordered by role", () => {
    expect(userListQuery.parse({})).toEqual({
      sort: "role",
      direction: "asc",
      limit: DEFAULT_USER_PAGE_SIZE,
      offset: 0,
    });
  });

  it("keeps the page inside §82's ceiling", () => {
    expect(userListQuery.safeParse({ limit: String(MAX_USER_PAGE_SIZE + 1) }).success).toBe(
      false,
    );
    expect(userListQuery.safeParse({ limit: "0" }).success).toBe(false);
    expect(userListQuery.safeParse({ offset: "-1" }).success).toBe(false);
  });

  it("tells no barangay filter apart from a filter for no barangay (§56.1)", () => {
    expect(userListQuery.parse({}).barangayId).toBeUndefined();
    expect(userListQuery.parse({ barangayId: UNASSIGNED_BARANGAY }).barangayId).toBe(
      UNASSIGNED_BARANGAY,
    );
  });

  it("refuses a sort key that is not a column, so none reaches an ORDER BY", () => {
    expect(userListQuery.safeParse({ sort: "clerkUserId" }).success).toBe(false);
    expect(userListQuery.safeParse({ sort: "role; drop table users" }).success).toBe(false);
  });

  it("drops a municipality a caller appends (§14, CODING_STANDARDS 1.1)", () => {
    const parsed = userListQuery.parse({
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000009",
      role: "org:municipal_admin",
    });

    expect(parsed).not.toHaveProperty("municipalityId");
    expect(parsed.role).toBe("org:municipal_admin");
  });
});

describe("the screen's state in the URL (CODING_STANDARDS 6.5)", () => {
  const base = userListQuery.parse({});

  it("carries the filters and the sort into every link", () => {
    const search = userListSearch(
      { ...base, role: "org:barangay_admin", status: "ACTIVE" },
      { sort: "status" },
    );
    const params = new URLSearchParams(search);

    expect(params.get("role")).toBe("org:barangay_admin");
    expect(params.get("status")).toBe("ACTIVE");
    expect(params.get("sort")).toBe("status");
  });

  it("resets the window when a filter or the sort changes", () => {
    // Page three of one filter is not page three of another, and keeping the
    // offset is how a narrowed list comes back empty and looks broken.
    const search = userListSearch({ ...base, offset: 40 }, { status: "INACTIVE" });

    expect(new URLSearchParams(search).get("offset")).toBeNull();
  });

  it("honours an offset the caller asked for", () => {
    expect(new URLSearchParams(userListSearch(base, { offset: 20 })).get("offset")).toBe(
      "20",
    );
  });

  it("flips the current column and starts a new one ascending", () => {
    expect(nextDirection({ ...base, sort: "role", direction: "asc" }, "role")).toBe("desc");
    expect(nextDirection({ ...base, sort: "role", direction: "desc" }, "role")).toBe("asc");
    expect(nextDirection({ ...base, sort: "role", direction: "desc" }, "status")).toBe(
      "asc",
    );
  });
});

describe("what a refusal may be about", () => {
  it("recognises this form's own inputs and nothing else", () => {
    expect(isUserAssignmentField("role")).toBe(true);
    expect(isUserAssignmentField("barangayId")).toBe(true);
    // A key from a newer deployment is untrusted input like any other body
    // (CODING_STANDARDS 2.1).
    expect(isUserAssignmentField("status")).toBe(false);
    expect(isUserAssignmentField("municipalityId")).toBe(false);
  });
});

describe("the screen's vocabulary (§56, §91)", () => {
  it("labels every one of §21.2's roles", () => {
    for (const role of ORGANIZATION_ROLES) {
      expect(ROLE_LABELS[role]).toBeTruthy();
      expect(roleLabel(role)).toBe(ROLE_LABELS[role]);
    }
  });

  it("shows an unrecognised role as its key rather than as nothing (§16.4)", () => {
    expect(roleLabel("org:regional_observer")).toBe("org:regional_observer");
  });

  it("offers a sort for each of §56's columns", () => {
    expect([...USER_SORTS]).toEqual(["role", "barangay", "status", "joined"]);
  });
});
