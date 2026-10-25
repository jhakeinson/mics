import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

import {
  TENANT_CACHE_SECTIONS,
  type TenantCacheSection,
} from "@/lib/api/tenant-cache";

/**
 * Ticket #113 (PRD §48, §49, ADR-0004): every write that can move a dashboard figure
 * names the `dashboard` section, and the set of writes that do is pinned rather
 * than discovered.
 *
 * This is a source pin, and deliberately so. `revalidateTenantCache` revalidates
 * the tenant-wide tag `t:<municipalityId>` on *every* call, whatever sections it
 * was given, so a `:dashboard`-tagged read is already reachable from every write
 * here through that tag alone. A behavioural test shaped as "write, then read,
 * and observe the new value" therefore passes with the section list and without
 * it, and proves nothing about the declaration. What can regress is the
 * declaration itself — a mutation added later that names `residents` alone —
 * and the only seam that can catch that is the spelling at the call site. The
 * integration suite asserts the tags each of these handlers actually emits;
 * this asserts that the list is complete.
 *
 * The failure it exists to prevent is silent: a missed write site produces no
 * error and no failing test, only a dashboard that sometimes disagrees with the
 * registry, in a way that reads like a query bug and is a cache bug.
 *
 * CODING_STANDARDS 8.5 governs the table below: a change to it is a deliberate
 * edit made in the same commit as the change it records, never a widening to
 * make a red test green.
 */

const API_ROOT = join(process.cwd(), "src", "app", "api");

function routeFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return routeFiles(path);
    }

    // `route.ts` *or* `route.tsx`, as `scope-key-required` and
    // `api-route-context` sweep for: a file claiming exhaustiveness cannot use
    // a narrower predicate than the sweeps it sits beside.
    return /^route\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/**
 * The sections one call site names, read from the source with comments removed.
 *
 * Comments are stripped because the ones above these calls explain which
 * sections are named and why, in prose that says "residents" and "dashboard" —
 * the pin is about what runs, not about what is explained.
 */
function declaredSections(source: string): { sections: string[][]; calls: number } {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const call = /revalidateTenantCache\(\s*\w+\s*(?:,\s*\[([^\]]*)\])?\s*\)/g;

  return {
    sections: [...code.matchAll(call)].map(([, sections]) =>
      (sections ?? "")
        .split(",")
        .map((section) => section.trim().replace(/^["']|["']$/g, ""))
        .filter((section) => section.length > 0),
    ),
    // Every invocation, however it is spelled. The pattern above reads one
    // shape — an identifier, then an optional array literal — and a call
    // written in another (a member expression, a named constant, an array
    // Prettier put a trailing comma after) would simply not match, dropping
    // the file out of `sites` and passing the exhaustiveness check below
    // green. That is the very regression this file exists to catch, so the
    // two counts are compared rather than trusted.
    calls: [...code.matchAll(/revalidateTenantCache\(/g)].length,
  };
}

/** Posix-spelled, so the table reads the same on any platform. */
const sites = routeFiles(API_ROOT)
  .map((file) => ({
    path: relative(process.cwd(), file).split(sep).join("/"),
    ...declaredSections(readFileSync(file, "utf8")),
  }))
  .filter(({ calls }) => calls > 0);

const sectionsAt = (path: string): string[][] =>
  sites.find((site) => site.path === path)?.sections ?? [];

/**
 * The writes that can move a figure the dashboard shows, and the sections each
 * one declares. Every resident mutation that exists today, plus the two writes
 * that move a figure without touching a resident row: §44's decision, which
 * settles a pair the potential-duplicates figure was counting, and §40's
 * thresholds, which re-derive every age group.
 *
 * Named one by one rather than asserted as a pattern over the directory: the
 * point of #113 is that the section is something each write *declares*, so a
 * new mutation has to be added here by a person who decided it belongs.
 */
const DASHBOARD_WRITES: { mutation: string; path: string; sections: TenantCacheSection[] }[] = [
  {
    mutation: "registration",
    path: "src/app/api/residents/route.ts",
    sections: ["residents", "dashboard"],
  },
  {
    mutation: "edit",
    path: "src/app/api/residents/[id]/route.ts",
    sections: ["residents", "dashboard"],
  },
  {
    mutation: "archive",
    path: "src/app/api/residents/[id]/archive/route.ts",
    sections: ["residents", "dashboard"],
  },
  {
    mutation: "restore",
    path: "src/app/api/residents/[id]/restore/route.ts",
    sections: ["residents", "dashboard"],
  },
  {
    // Both of the registry's sections and the queue's: a merge is every one of
    // those things at once.
    mutation: "merge",
    path: "src/app/api/duplicates/[id]/merge/route.ts",
    sections: ["residents", "duplicates", "dashboard"],
  },
  {
    /*
      §44's decision, which settles a pair and takes it off the review queue.
      It writes no resident row either, and it is here because §48's
      potential-duplicates figure counts exactly the pairs still waiting
      (#121): the queue's section so the list stops showing the pair, the
      dashboard's so the number beside it moves with it.

      #113 left this entry in the second list on purpose, naming it as the gap
      the widget's ticket would close. This is that ticket.
    */
    mutation: "duplicate decision",
    path: "src/app/api/duplicates/[id]/decision/route.ts",
    sections: ["duplicates", "dashboard"],
  },
  {
    // The other write here that touches no resident row. §40's age group is
    // derived from these two numbers on the way out (ADR-0020), so changing
    // them moves every age-group figure with nothing in the registry to show.
    mutation: "classification thresholds",
    path: "src/app/api/settings/thresholds/route.ts",
    sections: ["residents", "dashboard"],
  },
  /*
    §55's three barangay writes, which move §48's coverage figure and its
    population-by-barangay chart without touching a resident row (#118). Each
    names `dashboard` for a different reason: creating one adds a bar at zero
    and can raise the active count, activating or deactivating one moves the
    count by definition, and renaming one relabels a bar that is already drawn.

    #113 left all three in the second list on purpose, naming them as the gap
    the widget's ticket would close. This is that ticket. They still flush the
    tenant-wide tag as well — the roster is not one of ADR-0004's declared
    sections, and a barangay is named by screens beyond the dashboard.
  */
  {
    mutation: "barangay creation",
    path: "src/app/api/barangays/route.ts",
    sections: ["dashboard"],
  },
  {
    mutation: "barangay rename",
    path: "src/app/api/barangays/[id]/route.ts",
    sections: ["dashboard"],
  },
  {
    mutation: "barangay activation",
    path: "src/app/api/barangays/[id]/status/route.ts",
    sections: ["dashboard"],
  },
];

/**
 * The other tenant writes in the API: every one that invalidates the tenant's
 * cache and is outside #113's scope.
 *
 * A record of what is declared today, deliberately *not* a claim that none of
 * these can move a figure. #113 is scoped to the resident mutations and to the
 * threshold change, and it named two entries here as known to reach §48's
 * metrics and left for the ticket that builds the widget reading them. One of
 * the two has since moved into the table above — `duplicates/[id]/decision`,
 * when #121 built §48's potential-duplicates figure. What is left is:
 *
 * - `barangays` and `barangays/[id]/status` move §48's "Barangays" count and
 *   the population-by-barangay breakdown. They name no section at all, so
 *   ADR-0004's tenant-wide flush already reaches a dashboard read — which is
 *   why this is latent rather than a live staleness bug.
 *
 * So the assertion below is exhaustiveness only. An earlier draft asserted per
 * file that these name no `dashboard`, which pinned the gap above in place: it
 * would have failed a later, correct change with a message asserting the
 * opposite of the truth.
 */
const OTHER_TENANT_WRITES = [
  "src/app/api/branding/route.ts",
  // #137's hostname registration. It names no section and moves no §48
  // figure — the dashboard counts residents, barangays and duplicate
  // candidates, and where the tenant is *served* is none of those — but it
  // does change what `GET /api/domains` answers, so it takes ADR-0004's
  // tenant-wide flush like branding does.
  "src/app/api/domains/route.ts",
  // #138's on-demand DNS check, for the same reason and with the same flush:
  // verification moves `status`, `verified_at` and the recorded reason, which
  // are what `GET /api/domains` shows the administrator — and it moves no §48
  // figure, because proving a hostname changes nothing about who is on the
  // register.
  "src/app/api/domains/[id]/verify/route.ts",
  // #141's promotion. It names no section and moves no §48 figure — which
  // address a municipality calls theirs changes nothing about who is on the
  // register — but it changes `isPrimary` on two rows of what
  // `GET /api/domains` answers, and it changes which hostname `tenantOrigin`
  // composes the tenant's outward links from. Tenant-wide, like the rest.
  "src/app/api/domains/[id]/primary/route.ts",
  // #141's removal, for the same reason and with the same flush. It is the one
  // write in this phase that takes a hostname *out* of service, so the flush is
  // also what stops a cached read describing an address that has stopped
  // resolving.
  "src/app/api/domains/[id]/route.ts",
  "src/app/api/branding/assets/route.ts",
  "src/app/api/settings/duplicate-scoring/route.ts",
  "src/app/api/users/[id]/route.ts",
  "src/app/api/users/[id]/status/route.ts",
];

describe("the writes that move a dashboard figure", () => {
  // One assertion per mutation rather than one example taken to stand for the
  // set: a missed site is exactly the silent gap #113 exists to close, and a
  // single example would have been green with five of the six unchanged.
  it.each(DASHBOARD_WRITES)(
    "$mutation names $sections",
    ({ path, sections }) => {
      expect(sectionsAt(path)).toEqual([sections]);
    },
  );

  it("is the whole of what invalidates the section", () => {
    // The other direction: `dashboard` appears at these call sites and nowhere
    // else, so the table above is the list and not a sample of it.
    const naming = sites
      .filter(({ sections }) => sections.some((named) => named.includes("dashboard")))
      .map(({ path }) => path);

    expect(naming.sort()).toEqual(DASHBOARD_WRITES.map(({ path }) => path).sort());
  });
});

describe("the other tenant writes", () => {
  it("accounts for every one of them, so the list above is the whole list", () => {
    // Exhaustiveness, and the reason this file can be trusted as a tripwire: a
    // new route that invalidates the tenant's cache fails here until somebody
    // classifies it, rather than defaulting quietly into the second list.
    expect(sites.map(({ path }) => path).sort()).toEqual(
      [...DASHBOARD_WRITES.map(({ path }) => path), ...OTHER_TENANT_WRITES].sort(),
    );
  });

  it("is read from every call, whatever shape it is written in", () => {
    // The guard on the sweep itself. `sites` is built from a pattern that
    // reads one spelling of the call; a file whose call it failed to parse
    // would drop out of the list above and pass it green, which is the one
    // failure this file cannot afford to have.
    for (const { path, sections, calls } of sites) {
      expect(sections.length, `${path} has a call this sweep cannot read`).toBe(calls);
    }
  });
});

describe("every section a write names", () => {
  it("is one the cache declares", () => {
    // A section is matched exactly by Next's cache — there is no wildcard — so
    // a name misspelled at the write site would simply never match a read.
    for (const { path, sections } of sites) {
      for (const named of sections.flat()) {
        expect(TENANT_CACHE_SECTIONS, `${path} names an unknown section`).toContain(named);
      }
    }
  });
});
