import { describe, expect, it } from "vitest";

import {
  newRegistrationsHref,
  recentlyUpdatedHref,
  totalResidentsHref,
} from "@/app/dashboard/metric-links";
import { recentActivityWindow } from "@/modules/dashboard/recent-activity";
import {
  DEFAULT_RESIDENT_PAGE_SIZE,
  DEFAULT_RESIDENT_SORT,
  DEFAULT_RESIDENT_SORT_DIRECTION,
  RESIDENT_FILTER_FIELDS,
  residentFiltersApplied,
  residentListQuery,
} from "@/modules/residents/list-contract";

/**
 * Tickets #116 and #120 (PRD §48, §50, §50.1, §52): the mapping from a figure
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
