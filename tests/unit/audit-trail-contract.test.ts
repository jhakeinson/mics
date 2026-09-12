import { describe, expect, it } from "vitest";

import { auditTrailAddress, auditTrailParams } from "@/app/audit/query";
import {
  auditActorFilterValue,
  auditFiltersApplied,
  auditTrailQuery,
  AUDIT_FILTER_FIELDS,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  parseAuditActorFilter,
  withoutAuditFilters,
} from "@/modules/audit/list-contract";

/**
 * Tickets #106 and #107 (PRD §46, §50.1, §82, CODING_STANDARDS 2.1, 6.5): the
 * window **and the filters** live in the address, and a reload or a shared link
 * comes back as the same page of the same narrowing.
 *
 * Both halves of that are pure and are tested directly (CODING_STANDARDS 8.1):
 * the schema the address is read with, and the function the address is written
 * with. They are each other's inverse, which is what makes a link stable —
 * a page whose parse and print disagreed would move under a reader who pressed
 * reload, and a filter the printer forgot would stop narrowing the moment
 * somebody turned a page.
 */

describe("the window a viewer is asked for", () => {
  it("is the first page when the address carries nothing", () => {
    expect(auditTrailQuery.parse({})).toEqual({ limit: DEFAULT_PAGE_SIZE, offset: 0 });
  });

  it("reads the window a link carries", () => {
    expect(auditTrailQuery.parse({ limit: "50", offset: "100" })).toEqual({
      limit: 50,
      offset: 100,
    });
  });

  it("never throws, whatever the address holds", () => {
    // A hand-edited parameter, a stale link, a colleague's paste. An
    // investigation nobody can be locked out of by one of those is the point.
    for (const params of [
      { limit: "everything" },
      { limit: "-1" },
      { offset: "-40" },
      { limit: String(MAX_PAGE_SIZE + 1) },
      { limit: "1.5" },
      "not an object at all",
      null,
    ]) {
      expect(() => auditTrailQuery.parse(params)).not.toThrow();
    }
  });

  it("falls back to the first page rather than clamping to the ceiling", () => {
    // The answer every other unusable value gets here, and the payload echoes
    // back the window it used so a caller can see what they were served.
    expect(auditTrailQuery.parse({ limit: String(MAX_PAGE_SIZE + 1) }).limit).toBe(
      DEFAULT_PAGE_SIZE,
    );
  });

  it("names no municipality, in either direction", () => {
    /*
      zod strips what the schema does not name, so a tenant appended to the
      query string takes no part in the answer (§14, CODING_STANDARDS 1.1).

      A `barangayId` **is** named since ticket 107, and it is a filter rather
      than a scope: it survives the parse and is then `and`-ed inside the
      predicate the repository applies, so it can only cut into what the
      reader's scope already allows (§22.1, §61). The case below is where that
      distinction is asserted rather than assumed.
    */
    const parsed = auditTrailQuery.parse({
      limit: "10",
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
    });

    expect(parsed).toEqual({
      limit: 10,
      offset: 0,
      actor: undefined,
      action: undefined,
      entityType: undefined,
      barangayId: undefined,
      recordedFrom: undefined,
      recordedTo: undefined,
    });
  });
});

describe("the address a viewer is linked by", () => {
  it("round-trips, so a reload and a shared link return the same page", () => {
    const query = auditTrailQuery.parse({ limit: "25", offset: "75" });
    const address = new URL(`http://example.test/audit${auditTrailParams(query)}`);

    expect(auditTrailQuery.parse(Object.fromEntries(address.searchParams))).toEqual(query);
  });

  it("names the window it means, and leaves the first page bare of an offset", () => {
    // The page size is always spelled, because it is what the pager steps by
    // and §82's ceiling can make it differ from what was asked for; the offset
    // is not, so the first page's address is the shortest that names it.
    expect(auditTrailParams({ limit: DEFAULT_PAGE_SIZE, offset: 0 })).toBe(
      `?limit=${DEFAULT_PAGE_SIZE}`,
    );
  });
});

describe("the actor filter's two kinds", () => {
  it("round-trips a named person and a bare role", () => {
    for (const filter of [
      { kind: "USER", clerkUserId: "user_2abc" },
      { kind: "ROLE", role: "org:municipal_admin" },
    ] as const) {
      expect(parseAuditActorFilter(auditActorFilterValue(filter))).toEqual(filter);
    }
  });

  it("splits on the first separator, because a role key contains its own", () => {
    // `role:org:municipal_admin` is the `org:municipal_admin` role, not a
    // malformed anything — which is the whole reason the parse is written by
    // hand rather than as a `split(":")`.
    expect(parseAuditActorFilter("role:org:municipal_admin")).toEqual({
      kind: "ROLE",
      role: "org:municipal_admin",
    });
  });

  it("reads nothing this application did not write", () => {
    for (const value of ["", ":", "user:", ":user_2abc", "user_2abc", "nonsense:x"]) {
      expect(parseAuditActorFilter(value)).toBeNull();
    }
  });

  it("is absent rather than an error when the address carries a shape like those", () => {
    // The parse is total, so an unreadable actor is *no actor filter* and the
    // reader gets the trail rather than an error boundary
    // (CODING_STANDARDS 2.1).
    expect(auditTrailQuery.parse({ actor: "nonsense:x" }).actor).toBeUndefined();
    expect(auditTrailQuery.parse({ actor: "user:".padEnd(500, "x") }).actor).toBeUndefined();
  });
});

describe("the filters a viewer is narrowed by", () => {
  const NARROWED = {
    actor: "user:user_2abc",
    action: "resident.archived",
    entityType: "resident",
    barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
    recordedFrom: "2026-09-01",
    recordedTo: "2026-09-12",
  } as const;

  it("reads every one of them from the address", () => {
    expect(auditTrailQuery.parse(NARROWED)).toEqual({
      limit: DEFAULT_PAGE_SIZE,
      offset: 0,
      ...NARROWED,
    });
  });

  it("drops a value no writer produces rather than refusing the address", () => {
    const parsed = auditTrailQuery.parse({
      ...NARROWED,
      action: "resident.incinerated",
      entityType: "spaceship",
      barangayId: "not-a-uuid",
      // A day that does not exist. `z.iso.date()` checks the day as well as
      // the shape, so this is absent rather than rolled forward.
      recordedFrom: "2026-02-30",
    });

    expect(parsed.action).toBeUndefined();
    expect(parsed.entityType).toBeUndefined();
    expect(parsed.barangayId).toBeUndefined();
    expect(parsed.recordedFrom).toBeUndefined();
    // The readable fields beside them are untouched: a mangled parameter costs
    // its own filter and not the reader's whole narrowing.
    expect(parsed.recordedTo).toBe(NARROWED.recordedTo);
    expect(parsed.actor).toBe(NARROWED.actor);
  });

  it("travels in the address, so turning a page keeps the narrowing", () => {
    const query = auditTrailQuery.parse({ ...NARROWED, limit: "10", offset: "30" });
    const address = new URL(`http://example.test/audit${auditTrailParams(query)}`);

    expect(auditTrailQuery.parse(Object.fromEntries(address.searchParams))).toEqual(query);
  });

  it("writes nothing for a trail nobody has narrowed", () => {
    // The unfiltered trail has one address rather than one carrying six empty
    // parameters.
    expect(auditTrailParams(auditTrailQuery.parse({}))).toBe(`?limit=${DEFAULT_PAGE_SIZE}`);
  });

  it("resets the window when one of them changes", () => {
    // Page three of one narrowing is not page three of another, and on this
    // screen keeping the offset is how a re-filtered trail comes back looking
    // like there is nothing in it.
    const query = auditTrailQuery.parse({ limit: "10", offset: "30" });

    expect(auditTrailAddress(query, { action: "resident.archived" })).not.toContain("offset");
  });

  it("keeps them when the pager moves the window", () => {
    const query = auditTrailQuery.parse(NARROWED);
    const address = auditTrailAddress(query, { offset: 20 });

    expect(address).toContain("offset=20");
    expect(address).toContain("action=resident.archived");
  });

  it("is what `auditFiltersApplied` answers, field by field", () => {
    expect(auditFiltersApplied(auditTrailQuery.parse({}))).toBe(false);

    for (const field of AUDIT_FILTER_FIELDS) {
      const query = auditTrailQuery.parse({ [field]: NARROWED[field] });

      expect(
        auditFiltersApplied(query),
        `${field} must count as a narrowing`,
      ).toBe(true);
    }
  });

  it("clears all of them and the window together", () => {
    const query = auditTrailQuery.parse({ ...NARROWED, limit: "10", offset: "30" });
    const cleared = withoutAuditFilters(query);

    expect(auditFiltersApplied(cleared)).toBe(false);
    // The window goes back to the first page with them, and the page size —
    // which is not a filter — stays.
    expect(cleared).toEqual({ limit: 10, offset: 0 });
  });
});
