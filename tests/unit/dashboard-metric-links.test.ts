import { describe, expect, it } from "vitest";

import {
  archivedResidentsHref,
  potentialDuplicatesHref,
  totalResidentsHref,
} from "@/app/dashboard/metric-links";
import {
  DEFAULT_RESIDENT_PAGE_SIZE,
  DEFAULT_RESIDENT_SORT,
  DEFAULT_RESIDENT_SORT_DIRECTION,
  RESIDENT_FILTER_FIELDS,
  residentFiltersApplied,
  residentListQuery,
} from "@/modules/residents/list-contract";
import { duplicateQueueQuery } from "@/modules/duplicates/review-contract";

/**
 * Tickets #116 and #121 (PRD §44, §47, §48, §50, §50.1, §52): the mapping from
 * a figure to the records it counted.
 *
 * Pure, so it is proved without a database, a request or a browser
 * (CODING_STANDARDS 8.1). What the integration suite proves is that the *count*
 * is the registry's population; what this proves is that the *address* beside
 * it asks the registry for that same population — the two halves of "a figure
 * and the list it links to cannot disagree".
 *
 * Every assertion below is made by parsing the produced address back through
 * the schema its *destination* parses — `residentListQuery` for the two figures
 * that open §50's list, `duplicateQueueQuery` for the one that opens §44's
 * queue. That is deliberate: asserting on the query string as text would pass
 * while the screen read it as something else, and the only reading that matters
 * is that screen's own.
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

describe("the archived-records figure's address (#121)", () => {
  it("opens §50's list filtered to §47's withdrawn records", () => {
    const query = asParsedByTheList(archivedResidentsHref());

    /*
      The agreement between this number and this page, one lifecycle arm along
      from the total's. §52's `ARCHIVED` filter is `residentLifecycle("ARCHIVED")`,
      which *is* `residentsArchived()` — the fragment `countArchivedResidents`
      composes with `actorScoped`. Asserted through the list's own parse, so a
      value the list would drop or read as something else fails here.
    */
    expect(query.status).toBe("ARCHIVED");
  });

  it("applies no filter but that one", () => {
    const query = asParsedByTheList(archivedResidentsHref());

    // Every other §52 filter cleared, walked from the contract's own list: a
    // filter added later cannot start narrowing this address unnoticed, which
    // would make the figure and the page disagree with nobody able to say
    // which was right.
    for (const field of RESIDENT_FILTER_FIELDS) {
      if (field === "status") continue;

      expect(query[field], field).toBeUndefined();
    }
  });

  it("lands on the registry's ordinary first page", () => {
    const query = asParsedByTheList(archivedResidentsHref());

    expect(query.sort).toBe(DEFAULT_RESIDENT_SORT);
    expect(query.direction).toBe(DEFAULT_RESIDENT_SORT_DIRECTION);
    expect(query.limit).toBe(DEFAULT_RESIDENT_PAGE_SIZE);
    expect(query.offset).toBe(0);
  });

  it("is not the unfiltered list", () => {
    // The mistake this whole file exists to catch, stated directly: the two
    // figures link at two different sets, so a copied function body that
    // forgot its filter fails here rather than shipping a card whose number
    // and page disagree.
    expect(archivedResidentsHref()).not.toBe(totalResidentsHref());
    expect(residentFiltersApplied(asParsedByTheList(archivedResidentsHref()))).toBe(true);
  });
});

describe("the potential-duplicates figure's address (#121)", () => {
  it("opens §44's review queue and not the registry", () => {
    // A candidate is a *pair*, and §50's list has no address for one. A figure
    // linking at the residents table would land a reader on rows they would
    // then have to match up by eye — which is the work the queue has done.
    expect(potentialDuplicatesHref()).toBe("/duplicates");
  });

  it("carries no query string, because the queue has no filter vocabulary", () => {
    // `duplicateQueueQuery` is a window and nothing else — the queue *is* the
    // filter — so "the pairs still awaiting a decision" is the whole of what
    // the bare path means, and there is nothing left for a parameter to say.
    const url = new URL(potentialDuplicatesHref(), "http://sanroque.localhost");

    expect(url.search).toBe("");

    // And the bare path is the first page, because every field of the contract
    // carries its own fallback: a written-out window would differ in text from
    // the same page reached by a navigation while meaning the same thing.
    expect(duplicateQueueQuery.parse(Object.fromEntries(url.searchParams))).toEqual(
      duplicateQueueQuery.parse({}),
    );
  });

  it("names no municipality and no barangay", () => {
    // Which pairs a reader sees falls out of the scope applied to the pair's
    // two residents in SQL, never out of the address (§22.1, §61) — so one
    // link serves a barangay clerk and a municipal reader alike.
    expect(potentialDuplicatesHref()).not.toContain("municipality");
    expect(potentialDuplicatesHref()).not.toContain("barangay");
  });
});

describe("the mapping itself", () => {
  // No request, no clock, no context — so a server-rendered figure and a test
  // build the same address, and two renders of the same figure cannot link at
  // two different pages.
  it.each([
    ["total residents", totalResidentsHref],
    ["archived records", archivedResidentsHref],
    ["potential duplicates", potentialDuplicatesHref],
  ])("%s is a function of nothing at all", (_name, href) => {
    expect(href()).toBe(href());
  });
});
