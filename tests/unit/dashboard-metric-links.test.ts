import { describe, expect, it } from "vitest";

import {
  barangayResidentsHref,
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

/**
 * Tickets #116 and #118 (PRD §48, §50, §50.1, §52): the mapping from a figure
 * to the records it counted.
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

const BARANGAY_ONE = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";
const POBLACION = "0192f0e1-4c2a-7f3b-8a11-0000000000b2";

describe("a barangay entry's address (#118)", () => {
  it("opens §50's list filtered to that barangay, and to nothing else", () => {
    const query = asParsedByTheList(barangayResidentsHref(BARANGAY_ONE));

    // The one filter this entry is a count under, read back through the
    // schema the list itself parses.
    expect(query.barangayId).toBe(BARANGAY_ONE);

    for (const field of RESIDENT_FILTER_FIELDS) {
      if (field === "barangayId") continue;

      expect(query[field], field).toBeUndefined();
    }
  });

  it("leaves the lifecycle filter absent, so the list totals what the bar measured", () => {
    // The same agreement the total-residents link rests on, and the reason it
    // matters here too: §52's absent lifecycle filter *is*
    // `residentsInCirculation()`, which is what the grouped aggregate composed
    // with `actorScoped` on the joined side. `status: "ACTIVE"` would list
    // fewer rows than the entry counted on any municipality that has archived
    // a record.
    expect(asParsedByTheList(barangayResidentsHref(BARANGAY_ONE)).status).toBeUndefined();
  });

  it("lands on the registry's ordinary first page", () => {
    const query = asParsedByTheList(barangayResidentsHref(BARANGAY_ONE));

    expect(query.sort).toBe(DEFAULT_RESIDENT_SORT);
    expect(query.direction).toBe(DEFAULT_RESIDENT_SORT_DIRECTION);
    expect(query.limit).toBe(DEFAULT_RESIDENT_PAGE_SIZE);
    expect(query.offset).toBe(0);
  });

  it("names a barangay and never a municipality", () => {
    // The tenant is the hostname's (§14) and the rows are the actor's scope's
    // (§22.1, §61). An entry carries *which* residents, never *whose* — which
    // is what lets one address serve the municipal reader who clicked it and
    // the barangay reader whose own entry it is.
    expect(barangayResidentsHref(BARANGAY_ONE)).not.toContain("municipality");
  });

  it("is a function of its barangay and of nothing else", () => {
    expect(barangayResidentsHref(BARANGAY_ONE)).toBe(barangayResidentsHref(BARANGAY_ONE));
    expect(barangayResidentsHref(BARANGAY_ONE)).not.toBe(
      barangayResidentsHref(POBLACION),
    );
  });

  it("adds no vocabulary of its own to §52", () => {
    // Every parameter it writes is one the contract names — so the list needs
    // no second reading of "which residents", and the two cannot drift apart
    // (`residentListParams` walks `RESIDENT_FILTER_FIELDS`).
    const known = new Set<string>([
      ...RESIDENT_FILTER_FIELDS,
      "q",
      "sort",
      "direction",
      "limit",
      "offset",
    ]);

    for (const [name] of new URL(
      barangayResidentsHref(BARANGAY_ONE),
      "http://sanroque.localhost",
    ).searchParams) {
      expect(known.has(name), name).toBe(true);
    }
  });
});
