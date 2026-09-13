import { describe, expect, it } from "vitest";

import { residentFigureHref, totalResidentsHref } from "@/app/dashboard/metric-links";
import {
  DEFAULT_RESIDENT_PAGE_SIZE,
  DEFAULT_RESIDENT_SORT,
  DEFAULT_RESIDENT_SORT_DIRECTION,
  RESIDENT_FILTER_FIELDS,
  residentFiltersApplied,
  residentListQuery,
} from "@/modules/residents/list-contract";

/**
 * Ticket #116 (PRD §50, §50.1, §52, §66): the mapping from a figure to the
 * records it counted.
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

describe("the figure-to-list mapping at large", () => {
  it("writes the filters a figure stands for and no others", () => {
    // The shape every later widget uses: a figure says *which residents* in
    // §52's own vocabulary, and this turns that into §50's address.
    const query = asParsedByTheList(residentFigureHref({ ageGroup: "SENIOR" }));

    expect(query.ageGroup).toBe("SENIOR");
    expect(residentFiltersApplied(query)).toBe(true);

    for (const field of RESIDENT_FILTER_FIELDS) {
      if (field !== "ageGroup") {
        expect(query[field], field).toBeUndefined();
      }
    }
  });

  it("clears §52's filters rather than assuming the first page has none", () => {
    // `withoutResidentFilters` walks the contract's own field list, so a
    // filter §52 grows in a later ticket — or one the contract ever defaults
    // to a value — cannot leak into a figure's address without this file
    // being edited.
    const bare = asParsedByTheList(residentFigureHref());
    const withOne = asParsedByTheList(residentFigureHref({ sex: "FEMALE" }));

    expect(residentFiltersApplied(bare)).toBe(false);
    expect(withOne.sex).toBe("FEMALE");
    expect(withOne.barangayId).toBeUndefined();
  });

  it("is a function of its argument alone", () => {
    // No request, no clock, no context — so a server-rendered figure and a
    // test build the same address, and two renders of the same figure cannot
    // link at two different pages.
    expect(residentFigureHref({ sex: "MALE" })).toBe(residentFigureHref({ sex: "MALE" }));
    expect(totalResidentsHref()).toBe(residentFigureHref());
  });
});
