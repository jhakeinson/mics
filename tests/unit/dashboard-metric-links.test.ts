import { describe, expect, it } from "vitest";

import {
  ageGroupHref,
  archivedResidentsHref,
  barangayAgeGroupResidentsHref,
  barangayResidentsHref,
  civilStatusResidentsHref,
  newRegistrationsHref,
  potentialDuplicatesHref,
  recentlyUpdatedHref,
  sexResidentsHref,
  totalResidentsHref,
} from "@/app/dashboard/metric-links";
import { recentActivityWindow } from "@/modules/dashboard/recent-activity";
import { AGE_GROUPS } from "@/modules/residents/classification";
import { CIVIL_STATUSES, RESIDENT_SEXES } from "@/modules/residents/contract";
import {
  DEFAULT_RESIDENT_PAGE_SIZE,
  DEFAULT_RESIDENT_SORT,
  DEFAULT_RESIDENT_SORT_DIRECTION,
  RESIDENT_FILTER_FIELDS,
  residentFiltersApplied,
  residentListQuery,
  type ResidentFilterField,
} from "@/modules/residents/list-contract";
import { duplicateQueueQuery } from "@/modules/duplicates/review-contract";

/**
 * Tickets #116, #117, #118, #119, #120 and #121 (PRD §39, §40, §44, §47, §48,
 * §50, §50.1, §52): the mapping from a figure to the records it counted.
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

/** The window a figure was answered with, and the window its link must carry. */
const WINDOW = recentActivityWindow("2026-09-14");

describe("§48's activity figures' addresses (#120)", () => {
  it("open §50's list over the figure's own window", () => {
    const registrations = asParsedByTheList(newRegistrationsHref(WINDOW));

    // §52's registration-date filter, over `created_at` — the column the
    // aggregate counted. Both ends, because a link written as "everything
    // since" would drift the moment it was shared.
    expect(registrations.registeredFrom).toBe(WINDOW.from);
    expect(registrations.registeredTo).toBe(WINDOW.to);

    const updates = asParsedByTheList(recentlyUpdatedHref(WINDOW));

    expect(updates.updatedFrom).toBe(WINDOW.from);
    expect(updates.updatedTo).toBe(WINDOW.to);
  });

  it("narrows on the figure's own column and on nothing else", () => {
    // The agreement between each number and its page: the count applies the
    // window to one timestamp column, so the address must not carry the other's
    // filter — "registered in the window" and "updated in the window" are two
    // questions, and an address carrying both would answer neither.
    const registrations = asParsedByTheList(newRegistrationsHref(WINDOW));

    expect(registrations.updatedFrom).toBeUndefined();
    expect(registrations.updatedTo).toBeUndefined();

    const updates = asParsedByTheList(recentlyUpdatedHref(WINDOW));

    expect(updates.registeredFrom).toBeUndefined();
    expect(updates.registeredTo).toBeUndefined();
  });

  it("applies none of §52's other filters", () => {
    for (const href of [newRegistrationsHref(WINDOW), recentlyUpdatedHref(WINDOW)]) {
      const query = asParsedByTheList(href);

      for (const field of RESIDENT_FILTER_FIELDS) {
        if (field.startsWith("registered") || field.startsWith("updated")) continue;

        expect(query[field], field).toBeUndefined();
      }

      /*
        `status` in particular, which is the same mistake `totalResidentsHref`
        is checked for above. The aggregates compose `residentsInCirculation()`,
        which is §52's *absent* lifecycle filter — `ACTIVE` is narrower, and a
        figure linking at it would show fewer rows than it counted on any
        municipality that has ever archived a record.
      */
      expect(query.status).toBeUndefined();
    }
  });

  it("lands on the registry's ordinary first page", () => {
    for (const href of [newRegistrationsHref(WINDOW), recentlyUpdatedHref(WINDOW)]) {
      const query = asParsedByTheList(href);

      expect(query.sort).toBe(DEFAULT_RESIDENT_SORT);
      expect(query.direction).toBe(DEFAULT_RESIDENT_SORT_DIRECTION);
      expect(query.limit).toBe(DEFAULT_RESIDENT_PAGE_SIZE);
      expect(query.offset).toBe(0);
    }
  });

  it("is a function of the window it is given and of nothing else", () => {
    // No clock in the mapping: the window arrives from the endpoint that
    // counted the figure, so a number taken a moment before midnight cannot
    // link at the window the next call to the clock would have produced.
    expect(newRegistrationsHref(WINDOW)).toBe(newRegistrationsHref(WINDOW));

    const later = recentActivityWindow("2026-09-15");

    expect(newRegistrationsHref(later)).not.toBe(newRegistrationsHref(WINDOW));
  });

  it("overlaps the other figure's address on purpose", () => {
    // A resident registered and then corrected inside the window is listed by
    // both addresses, because the two figures ask two questions rather than
    // partitioning one. The two addresses therefore differ in which column they
    // filter and not in a way that makes their row sets disjoint.
    expect(newRegistrationsHref(WINDOW)).not.toBe(recentlyUpdatedHref(WINDOW));
    expect(newRegistrationsHref(WINDOW).startsWith("/residents?")).toBe(true);
    expect(recentlyUpdatedHref(WINDOW).startsWith("/residents?")).toBe(true);
  });

  it("carries no municipality either", () => {
    // One link serves every reader: the tenant is the hostname's and the rows
    // are the actor's scope's (§14, §22.1, §61), exactly as for the total.
    expect(newRegistrationsHref(WINDOW)).not.toContain("municipality");
    expect(recentlyUpdatedHref(WINDOW)).not.toContain("municipality");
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
});

/**
 * §49's two registry distributions, whose segments link by the column's own
 * value (#119).
 *
 * A generic function rather than a `describe.each` over a tuple of the two:
 * each distribution's address writer takes *its own* value type, and a
 * `describe.each` would union them into a parameter of `never` that only a cast
 * gets past — which would be a cast in the one place the types are the claim.
 * The claim is that a value set, its labels and its addresses agree, and it is
 * made here by a function that will not compile if they do not.
 *
 * Walked over the *declared tuple* rather than over a value or two written
 * here: the acceptance criterion is that every declared value is a segment, so
 * every declared value has to have a checkable address — including the ones a
 * seeded municipality would never hold.
 */
function describeSegmentAddresses<Value extends string>(
  distribution: string,
  values: readonly Value[],
  href: (value: Value) => string,
  field: ResidentFilterField,
): void {
  describe(`a ${distribution} segment's address (#119)`, () => {
    it("opens §50's list filtered to that value and nothing else", () => {
      for (const value of values) {
        const query = asParsedByTheList(href(value));

        // The whole agreement between a segment and the page it opens: the
        // count is `residentsInCirculation()` under the caller's scope grouped
        // by the column, and §52's filter is `eq(column, value)` over that same
        // fragment. One filter and no other is what makes the list's total the
        // segment's figure.
        expect(query[field], value).toBe(value);

        for (const other of RESIDENT_FILTER_FIELDS) {
          if (other !== field) {
            expect(query[other], `${value}/${other}`).toBeUndefined();
          }
        }
      }
    });

    it("leaves the lifecycle filter absent, so the list totals what the bar measured", () => {
      // §52's absent lifecycle filter *is* `residentsInCirculation()`, which is
      // the predicate the `GROUP BY` ran under. `status: "ACTIVE"` would list
      // fewer rows than the segment counted on any municipality that has
      // archived a record.
      for (const value of values) {
        expect(asParsedByTheList(href(value)).status, value).toBeUndefined();
      }
    });

    it("gives every declared value its own address, and none of them the total's", () => {
      const addresses = values.map(href);

      // Distinct, because two segments sharing an address would be two figures
      // opening one list — which is the drift this mapping exists to prevent.
      expect(new Set(addresses).size).toBe(values.length);
      expect(addresses).not.toContain(totalResidentsHref());

      for (const address of addresses) {
        expect(residentFiltersApplied(asParsedByTheList(address)), address).toBe(true);
      }
    });

    it("lands on the registry's ordinary first page", () => {
      const query = asParsedByTheList(href(values[0]!));

      expect(query.sort).toBe(DEFAULT_RESIDENT_SORT);
      expect(query.direction).toBe(DEFAULT_RESIDENT_SORT_DIRECTION);
      expect(query.limit).toBe(DEFAULT_RESIDENT_PAGE_SIZE);
      expect(query.offset).toBe(0);
    });

    it("is a function of its argument alone", () => {
      expect(href(values[0]!)).toBe(href(values[0]!));
    });
  });
}

describeSegmentAddresses("sex", RESIDENT_SEXES, sexResidentsHref, "sex");
describeSegmentAddresses(
  "civil status",
  CIVIL_STATUSES,
  civilStatusResidentsHref,
  "civilStatus",
);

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

/**
 * #129's crossed address: one barangay and one of §40's three groups.
 *
 * The two per-barangay demographic reports are the first figures on any surface
 * that are a count under *two* of §52's filters, so the claim this section
 * makes is the one the file's header makes about every other figure — the
 * address asks the registry for exactly the rows the figure counted — with the
 * extra half that neither filter goes missing and no third one appears.
 */
describe("a per-barangay age-group cell's address (#129)", () => {
  it("opens §50's list filtered to that barangay and that group, and to nothing else", () => {
    for (const ageGroup of AGE_GROUPS) {
      const query = asParsedByTheList(
        barangayAgeGroupResidentsHref(BARANGAY_ONE, ageGroup),
      );

      expect(query.barangayId, ageGroup).toBe(BARANGAY_ONE);
      expect(query.ageGroup, ageGroup).toBe(ageGroup);

      // Exactly two filters and no third: a filter §52 grows later cannot
      // start narrowing this address unnoticed, which is what building on the
      // cleared query buys.
      for (const field of RESIDENT_FILTER_FIELDS) {
        if (field === "barangayId" || field === "ageGroup") continue;

        expect(query[field], `${ageGroup}/${field}`).toBeUndefined();
      }
    }
  });

  it("leaves the lifecycle filter absent, so the list totals what the cell counted", () => {
    // §52's absent lifecycle filter *is* `residentsInCirculation()`, which is
    // what `residentsByAgeGroupAndBarangay` composed with `actorScoped` on the
    // joined side of its `LEFT JOIN`.
    const query = asParsedByTheList(barangayAgeGroupResidentsHref(BARANGAY_ONE, "MINOR"));

    expect(query.status).toBeUndefined();
  });

  it("carries the group and never the boundary dates it implies", () => {
    // An address carrying two dates would be a frozen copy of §40's arithmetic
    // that stopped meaning "the minors" the moment a threshold moved or the day
    // turned over (ADR-0020). A reader who shares this link next year shares
    // the group.
    for (const ageGroup of AGE_GROUPS) {
      expect(
        barangayAgeGroupResidentsHref(BARANGAY_ONE, ageGroup),
        ageGroup,
      ).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    }
  });

  it("names a barangay and never a municipality", () => {
    expect(barangayAgeGroupResidentsHref(BARANGAY_ONE, "SENIOR")).not.toContain(
      "municipality",
    );
  });

  it("is a different address from either filter on its own", () => {
    const crossed = barangayAgeGroupResidentsHref(BARANGAY_ONE, "MINOR");

    expect(crossed).not.toBe(barangayResidentsHref(BARANGAY_ONE));
    expect(crossed).not.toBe(ageGroupHref("MINOR"));
    // And narrowing something, which is what the list reads to tell an empty
    // registry from a filter that matched nobody — the sentence a barangay with
    // no minors at all lands on.
    expect(residentFiltersApplied(asParsedByTheList(crossed))).toBe(true);
  });

  it("gives every barangay-and-group pairing its own address", () => {
    const barangays = [BARANGAY_ONE, "2f3b6b7e-5f43-4f3a-9f6c-3f0b6f2a1c55"];
    const addresses = barangays.flatMap((barangay) =>
      AGE_GROUPS.map((ageGroup) => barangayAgeGroupResidentsHref(barangay, ageGroup)),
    );

    expect(new Set(addresses).size).toBe(addresses.length);
  });

  it("is a function of its arguments alone", () => {
    expect(barangayAgeGroupResidentsHref(BARANGAY_ONE, "MINOR")).toBe(
      barangayAgeGroupResidentsHref(BARANGAY_ONE, "MINOR"),
    );
  });
});
