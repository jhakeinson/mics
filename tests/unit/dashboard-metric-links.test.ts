import { describe, expect, it } from "vitest";

import { ageGroupHref, totalResidentsHref } from "@/app/dashboard/metric-links";
import { AGE_GROUPS } from "@/modules/residents/classification";
import {
  DEFAULT_RESIDENT_PAGE_SIZE,
  DEFAULT_RESIDENT_SORT,
  DEFAULT_RESIDENT_SORT_DIRECTION,
  RESIDENT_FILTER_FIELDS,
  residentFiltersApplied,
  residentListQuery,
} from "@/modules/residents/list-contract";

/**
 * Tickets #116 and #117 (PRD §40, §48, §50, §50.1, §52): the mapping from a
 * figure to the records it counted.
 *
 * Pure, so it is proved without a database, a request or a browser
 * (CODING_STANDARDS 8.1). What the integration suite proves is that the *count*
 * is the registry's population; what this proves is that the *address* beside
 * it asks the registry for that same population — the two halves of "a figure
 * and the list it links to cannot disagree".
 *
 * Every assertion below is made by parsing the produced address back through
 * `residentListQuery`, which is the schema the route handler and the list page
 * both parse. That is deliberate: asserting on the query string as text would
 * pass while the list read it as something else, and the only reading that
 * matters is the list's own.
 */

/** The address as §50's list parses it — the route handler's own parse. */
function asParsedByTheList(href: string) {
  const url = new URL(href, "http://sanroque.localhost");

  expect(url.pathname).toBe("/residents");

  return residentListQuery.parse(Object.fromEntries(url.searchParams));
}

describe("the total-residents figure's address", () => {
  it("opens §50's list", () => {
    expect(totalResidentsHref().startsWith("/residents?")).toBe(true);
  });

  it("applies none of §52's filters", () => {
    const query = asParsedByTheList(totalResidentsHref());

    /*
      The whole agreement between the number and the page. §52's absent
      lifecycle filter is `residentLifecycle(undefined)`, which *is*
      `residentsInCirculation()` — the fragment `countResidentsInCirculation`
      composes with `actorScoped`. So an unfiltered address lists exactly the
      rows the figure counted.

      `status: "ACTIVE"` would be the tempting mistake and is checked for by
      name below: it is a *narrower* set than "in circulation", because §47's
      archived records are out of the count and so are §44's merged ones, but
      `ACTIVE` also excludes nothing else the count includes. A figure linking
      at it would show fewer rows than it counted on any municipality that has
      ever archived a record.
    */
    expect(residentFiltersApplied(query)).toBe(false);

    for (const field of RESIDENT_FILTER_FIELDS) {
      expect(query[field], field).toBeUndefined();
    }
  });

  it("lands on the registry's ordinary first page", () => {
    const query = asParsedByTheList(totalResidentsHref());

    // A reader who clicked a number gets the list as a navigation would have
    // given it to them, and not page three of some other ordering.
    expect(query.sort).toBe(DEFAULT_RESIDENT_SORT);
    expect(query.direction).toBe(DEFAULT_RESIDENT_SORT_DIRECTION);
    expect(query.limit).toBe(DEFAULT_RESIDENT_PAGE_SIZE);
    expect(query.offset).toBe(0);
  });

  it("carries no municipality, and gains nothing from one being appended", () => {
    // The tenant is the hostname's and the rows are the actor's scope's (§14,
    // §22.1, §61). zod strips what the schema does not name, so a figure that
    // *tried* to name a municipality would be naming something that takes no
    // part in the answer — which is why one link serves every reader.
    expect(totalResidentsHref()).not.toContain("municipality");

    const parsed = residentListQuery.parse({
      ...Object.fromEntries(
        new URL(totalResidentsHref(), "http://sanroque.localhost").searchParams,
      ),
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
      barangayId: undefined,
    });

    expect(parsed).not.toHaveProperty("municipalityId");
  });
});

describe("the mapping itself", () => {
  it("is a function of nothing at all", () => {
    // No request, no clock, no context — so a server-rendered figure and a test
    // build the same address, and two renders of the same figure cannot link at
    // two different pages.
    expect(totalResidentsHref()).toBe(totalResidentsHref());
  });
});

describe("an age-group figure's address (#117)", () => {
  it("opens §50's list filtered to that group and nothing else", () => {
    for (const ageGroup of AGE_GROUPS) {
      const query = asParsedByTheList(ageGroupHref(ageGroup));

      /*
        The whole agreement between an age-group figure and the page it opens.
        The count is `residentsInCirculation()` under the caller's scope,
        narrowed by `birthDateRangeForAgeGroup`; §52's `ageGroup` filter is that
        same range over that same fragment, resolved against the same
        thresholds and the same day. So one filter and no other is what makes
        the list's total the figure — a `status` here, or a stray `barangayId`,
        would open a strictly narrower set than the number counted.
      */
      expect(query.ageGroup, ageGroup).toBe(ageGroup);

      for (const field of RESIDENT_FILTER_FIELDS) {
        if (field !== "ageGroup") {
          expect(query[field], `${ageGroup}/${field}`).toBeUndefined();
        }
      }
    }
  });

  it("carries the group and never the dates of birth behind it", () => {
    // §40's boundaries are a function of the municipality's thresholds and of
    // today, and an address holding two dates would be a frozen copy of both:
    // it would stop meaning "the senior citizens" the moment a threshold moved
    // or the day turned over, while still looking like a link to them.
    for (const ageGroup of AGE_GROUPS) {
      expect(ageGroupHref(ageGroup)).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    }
  });

  it("lands on the registry's ordinary first page", () => {
    const query = asParsedByTheList(ageGroupHref("SENIOR"));

    expect(query.sort).toBe(DEFAULT_RESIDENT_SORT);
    expect(query.direction).toBe(DEFAULT_RESIDENT_SORT_DIRECTION);
    expect(query.limit).toBe(DEFAULT_RESIDENT_PAGE_SIZE);
    expect(query.offset).toBe(0);
  });

  it("gives each group its own address, and the total a different one again", () => {
    const addresses = AGE_GROUPS.map(ageGroupHref);

    expect(new Set(addresses).size).toBe(AGE_GROUPS.length);
    expect(addresses).not.toContain(totalResidentsHref());

    // Filtered, where the total's is not: `residentFiltersApplied` is what the
    // list reads to tell an empty registry from a filter that matched nobody,
    // so a group's address must say it is narrowing something.
    for (const ageGroup of AGE_GROUPS) {
      expect(residentFiltersApplied(asParsedByTheList(ageGroupHref(ageGroup)))).toBe(
        true,
      );
    }
  });

  it("is a function of its argument alone", () => {
    expect(ageGroupHref("MINOR")).toBe(ageGroupHref("MINOR"));
  });
});
