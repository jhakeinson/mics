import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";
import { DASHBOARD_FLAG } from "@/modules/dashboard/capability";
import { ACTIVE_BARANGAYS_PROBE } from "@/app/dashboard/active-barangays";
import { AGE_GROUPS_PROBE } from "@/app/dashboard/age-groups";
import { BARANGAY_POPULATION_PROBE } from "@/app/dashboard/barangay-population";
import {
  AGE_GROUP_DISTRIBUTION_PROBE,
  CIVIL_STATUS_DISTRIBUTION_PROBE,
  SEX_DISTRIBUTION_PROBE,
} from "@/app/dashboard/distributions";
import {
  NEW_REGISTRATIONS_PROBE,
  RECENTLY_UPDATED_PROBE,
} from "@/app/dashboard/recent-activity";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates/capability";
import { TOTAL_RESIDENTS_PROBE } from "@/app/dashboard/total-residents";
import { ARCHIVED_RESIDENTS_PROBE } from "@/app/dashboard/archived-residents";
import {
  POTENTIAL_DUPLICATES_PROBE,
  POTENTIAL_DUPLICATES_TITLE,
} from "@/app/dashboard/potential-duplicates";

/**
 * Tickets #116 and #121 (PRD §32, §33, §44, §48, §63, §81): the server-rendered
 * half of §48's gating seam, and the page's own composition.
 *
 * A municipality the rollout has not reached has *no dashboard* — the page
 * renders nothing and calls `notFound`, which is a 404 — rather than a page of
 * greyed-out cards advertising a capability the tenant does not have. The page
 * is an async function of the request, so that is readable without a browser;
 * `tests/e2e/dashboard.spec.ts` then proves the same thing over two real
 * hostnames, and `tests/integration/dashboard-metrics.test.ts` proves the
 * endpoint refuses whatever the page decided (CODING_STANDARDS 1.6).
 *
 * The second thing asserted here is the composition: the page awaits no figure
 * of its own and hands each widget to `DashboardWidget`, which is what makes
 * "one slow or failing metric cannot take the page down" a property of the file
 * rather than of how it happens to be behaving today.
 *
 * The capability keys are imported from the modules' `./capability` files
 * rather than spelled again, so a page that gated on a different flag than the
 * endpoint fails here.
 *
 * #121 adds a second gate one level down and this file is where it is proved:
 * `duplicate_detection` decides whether *one widget* is on the page, so with it
 * off the potential-duplicates card is absent — no markup for it, not an empty
 * card and not a zero — while the ungated archived-records card beside it
 * renders. What that flag does *not* do is grant anything, which is the route
 * handler's claim and `tests/integration/dashboard-metrics.test.ts`'s.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

/**
 * Per key, since #121: the page asks two flags and they decide different
 * things, so a stub answering both the same way could not tell "no dashboard"
 * from "a dashboard without the duplicates widget".
 */
const flags = vi.hoisted(() => ({
  available: vi.fn<(key: string) => Promise<FeatureFlagEvaluation | null>>(),
}));

const gateCalls = vi.hoisted(() => [] as unknown[]);

/**
 * The props each widget's server component was handed, in call order, with the
 * widget that was handed them — which is what makes "this card is absent" an
 * assertion rather than an absence of assertions.
 */
const widgetProps = vi.hoisted(
  () => ({ calls: [] as { figure: string; props: Record<string, unknown> }[] }),
);

/** The props each widget *slot* was handed — the page's own decisions. */
const slotProps = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/modules/feature-flags", () => ({
  availableFeature: (...args: unknown[]) => {
    gateCalls.push(args[1]);

    return flags.available(args[1] as string);
  },
}));

/**
 * Each widget, replaced by a synchronous stub. Two reasons: React's static
 * renderer cannot suspend on a real async server component, and what this file
 * is about is the page's decisions rather than the widget's — which
 * `tests/unit/dashboard-widget.test.tsx` owns.
 *
 * The constants beside each component are *not* stubbed: the titles and the
 * probe keys are what the page composes with, so a widget renamed without the
 * page following it should fail here rather than be papered over.
 */
function stubbed(figure: string, component: string) {
  return async (importOriginal: () => Promise<Record<string, unknown>>) => ({
    ...(await importOriginal()),
    [component]: (props: Record<string, unknown>) => {
      widgetProps.calls.push({ figure, props });

      return <span>the {figure} figure</span>;
    },
  });
}

vi.mock("@/app/dashboard/total-residents", (importOriginal) =>
  stubbed("total residents", "TotalResidentsWidget")(
    importOriginal as () => Promise<Record<string, unknown>>,
  ),
);

vi.mock("@/app/dashboard/age-groups", (importOriginal) =>
  stubbed("age groups", "AgeGroupsWidget")(
    importOriginal as () => Promise<Record<string, unknown>>,
  ),
);

vi.mock("@/app/dashboard/active-barangays", (importOriginal) =>
  stubbed("active barangays", "ActiveBarangaysWidget")(
    importOriginal as () => Promise<Record<string, unknown>>,
  ),
);

vi.mock("@/app/dashboard/barangay-population", (importOriginal) =>
  stubbed("barangay population", "BarangayPopulationWidget")(
    importOriginal as () => Promise<Record<string, unknown>>,
  ),
);

/**
 * #119's three distributions, stubbed together because they live in one module
 * — the same arrangement as ticket 120's two activity figures below.
 */
vi.mock("@/app/dashboard/distributions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return {
    ...actual,
    AgeGroupDistributionWidget: (props: Record<string, unknown>) => {
      widgetProps.calls.push({ figure: "age group distribution", props });

      return <span>the age group distribution figure</span>;
    },
    SexDistributionWidget: (props: Record<string, unknown>) => {
      widgetProps.calls.push({ figure: "sex distribution", props });

      return <span>the sex distribution figure</span>;
    },
    CivilStatusDistributionWidget: (props: Record<string, unknown>) => {
      widgetProps.calls.push({ figure: "civil status distribution", props });

      return <span>the civil status distribution figure</span>;
    },
  };
});

vi.mock("@/app/dashboard/recent-activity", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return {
    ...actual,
    NewRegistrationsWidget: (props: Record<string, unknown>) => {
      widgetProps.calls.push({ figure: "new registrations", props });

      return <span>the new registrations figure</span>;
    },
    RecentlyUpdatedWidget: (props: Record<string, unknown>) => {
      widgetProps.calls.push({ figure: "recently updated", props });

      return <span>the recently updated figure</span>;
    },
  };
});

vi.mock("@/app/dashboard/archived-residents", (importOriginal) =>
  stubbed("archived records", "ArchivedResidentsWidget")(
    importOriginal as () => Promise<Record<string, unknown>>,
  ),
);

vi.mock("@/app/dashboard/potential-duplicates", (importOriginal) =>
  stubbed("potential duplicates", "PotentialDuplicatesWidget")(
    importOriginal as () => Promise<Record<string, unknown>>,
  ),
);

/**
 * The slot, replaced so the props the *page* decided are inspectable —
 * `failing` in particular, which is the whole of the probe's reach into this
 * file. The real slot's composition is `tests/unit/dashboard-widget.test.tsx`'s.
 */
vi.mock("@/app/dashboard/widget", () => ({
  DashboardWidget: (props: Record<string, unknown>) => {
    slotProps.calls.push(props);

    return <>{props.children as ReactNode}</>;
  },
}));

/**
 * `notFound()` throws in Next and unwinds the render. Replaced with a throw of
 * our own so a page that reached it is distinguishable from a page that
 * returned markup.
 */
const NOT_FOUND = "NEXT_NOT_FOUND";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error(NOT_FOUND);
  },
}));

const DashboardPage = (await import("@/app/dashboard/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const BARANGAY_ONE = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";

const evaluation = (key: string): FeatureFlagEvaluation => ({
  key: key as FeatureFlagEvaluation["key"],
  enabled: true,
  config: null,
});

/** Every capability this page asks about, available. */
const everything = async (key: string) => evaluation(key);

/** Every capability but the named one. */
const everythingBut = (absent: string) => async (key: string) =>
  key === absent ? null : evaluation(key);

/** The figures whose widgets were mounted, in the page's own order. */
const mounted = (): string[] => widgetProps.calls.map(({ figure }) => figure);

/** A signed-in member of the hostname's municipality, with §21.3's grants. */
function resolved(
  options: {
    municipalityId?: string | null;
    permissions?: string[];
    scope?: MaybeScope;
  } = {},
): SessionResolution {
  return {
    kind: "RESOLVED",
    context: {
      municipalityId: "municipalityId" in options ? options.municipalityId! : SAN_ROQUE_ID,
      clerkUserId: "user_2clerk",
      organizationId: "org_2sanroque",
      actorId: null,
      actorRole: "org:municipal_employee",
      permissions: options.permissions ?? ["org:report:read"],
      // `in` rather than `??`, because `null` is the meaningful value here: a
      // barangay role with no barangay assigned yet (§56.1) has an absent
      // scope, and it must not be coalesced into a municipality-wide one.
      scope: "scope" in options ? options.scope! : { kind: "MUNICIPALITY" },
      correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
      ipAddress: null,
      userAgent: null,
    },
  };
}

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  return renderToStaticMarkup(
    await DashboardPage({
      params: Promise.resolve({}),
      searchParams: Promise.resolve(searchParams),
    } as Parameters<typeof DashboardPage>[0]),
  );
}

beforeEach(() => {
  gateCalls.length = 0;
  widgetProps.calls.length = 0;
  slotProps.calls.length = 0;
  session.resolve.mockReset();
  flags.available.mockReset();
  session.resolve.mockResolvedValue(resolved());
  flags.available.mockImplementation(everything);
});

describe("a municipality the dashboard has not been rolled out to", () => {
  it("has no dashboard at all", async () => {
    flags.available.mockImplementation(everythingBut(DASHBOARD_FLAG));

    await expect(render()).rejects.toThrow(NOT_FOUND);

    // Absent rather than empty: no markup for a figure was produced, so there
    // is nothing greyed out and nothing to say "ask your administrator" (§63).
    expect(widgetProps.calls).toHaveLength(0);
  });

  it("gates on `dashboard` and not on the registry's `new_dashboard`", async () => {
    await render();

    // The keys the endpoints gate on, asked by the page, and no others:
    // `dashboard` for the surface and `duplicate_detection` for the one widget
    // that carries a capability of its own (#121). `new_dashboard` means §29's
    // redesign and is a different rollout entirely.
    expect(gateCalls).toEqual([DASHBOARD_FLAG, DUPLICATE_DETECTION_FLAG]);
    expect(gateCalls).not.toContain("new_dashboard");
  });

  it("asks nothing further once the dashboard itself is absent", async () => {
    flags.available.mockImplementation(everythingBut(DASHBOARD_FLAG));

    await expect(render()).rejects.toThrow(NOT_FOUND);

    // A municipality without the surface has no widget to have a capability,
    // so the second key is never evaluated — and a visitor refused the page
    // learns nothing about which *other* rollouts this tenant has
    // (CODING_STANDARDS 7.2).
    expect(gateCalls).toEqual([DASHBOARD_FLAG]);
  });

  it("answers the same 404 to a visitor whose session resolved to nothing", async () => {
    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "UNAUTHENTICATED" });

    await expect(render()).rejects.toThrow(NOT_FOUND);

    // The gate was never reached, so nothing about this municipality's rollout
    // was evaluated for somebody who is not a member of it
    // (CODING_STANDARDS 7.2).
    expect(gateCalls).toHaveLength(0);
  });

  it("answers the same 404 on the platform's own hostname", async () => {
    // A resolved context with no tenant (§8.1, §20.2), which is what the
    // platform's own hostname produces.
    session.resolve.mockResolvedValue(
      resolved({ municipalityId: null, permissions: [], scope: null }),
    );

    await expect(render()).rejects.toThrow(NOT_FOUND);
  });
});

describe("a municipality that has the dashboard", () => {
  it("renders every widget whose capability it has", async () => {
    const markup = await render();

    expect(markup).toContain("Dashboard");
    // The widgets are mounted; their own cards and headings are their
    // business, and `tests/unit/dashboard-widget.test.tsx` asserts them.
    expect(mounted()).toEqual([
      "total residents",
      "age groups",
      "active barangays",
      "barangay population",
      "age group distribution",
      "sex distribution",
      "civil status distribution",
      "new registrations",
      "recently updated",
      "archived records",
      "potential duplicates",
    ]);
  });

  it("awaits no figure of its own", async () => {
    // The page composes and does not resolve: every widget is handed to
    // `DashboardWidget`, which owns the suspense boundary and the error
    // boundary, so the header reaches the browser before any count returns.
    const source = await import("node:fs").then(({ readFileSync }) =>
      readFileSync("src/app/dashboard/page.tsx", "utf8"),
    );

    expect(source).not.toContain("serverApiFetch");
    expect(source).toContain("<DashboardWidget");
  });

  it("refuses the actor who holds neither half of §21.3's pairing", async () => {
    session.resolve.mockResolvedValue(resolved({ permissions: [] }));

    const markup = await render();

    // Not a 404: a member of this municipality already knows it exists, so
    // telling them their account cannot read its figures discloses nothing —
    // and it is a more useful answer than nine identical error cards.
    expect(markup).toContain("This page is not available");
    expect(mounted()).toEqual([]);
  });

  it("refuses an actor whose role reaches no rows (CODING_STANDARDS 1.4)", async () => {
    // A barangay role with no barangay assigned yet (§56.1). Both halves of
    // the pairing are asked, and the endpoint would refuse this caller too —
    // which is why the page must not offer them a figure.
    session.resolve.mockResolvedValue(resolved({ scope: null }));

    expect(await render()).toContain("This page is not available");
  });

  it("renders for a barangay-scoped reader without telling the widget so", async () => {
    session.resolve.mockResolvedValue(
      resolved({ scope: { kind: "BARANGAY", barangayId: BARANGAY_ONE } }),
    );

    await render();

    // The scope is the repository's, applied in SQL from the resolved context.
    // A widget that had to be told which dashboard it was on would have the
    // seam in the wrong place — so no widget's props carry a scope or a
    // barangay.
    expect(widgetProps.calls).not.toHaveLength(0);
    expect(JSON.stringify(widgetProps.calls)).not.toContain(BARANGAY_ONE);
  });
});

describe("the widget that carries a capability of its own (§33, §63; #121)", () => {
  it("is absent on a municipality without `duplicate_detection`", async () => {
    flags.available.mockImplementation(everythingBut(DUPLICATE_DETECTION_FLAG));

    const markup = await render();

    /*
      Absent, and each of these assertions rules out one of the things it is
      not. The component never ran, so there is no figure and no empty state;
      its slot never ran either, so there is no card, no heading, no sentence
      under it and no skeleton — nothing for a reader to be told to ask their
      administrator about (§63).

      A zero would be the tempting alternative and is the one this is about:
      a municipality that has not adopted detection raises no candidates, so
      the honest answer is that nobody is looking, not that there is nothing
      to find.
    */
    expect(mounted()).toEqual([
      "total residents",
      "age groups",
      "active barangays",
      "barangay population",
      "age group distribution",
      "sex distribution",
      "civil status distribution",
      "new registrations",
      "recently updated",
      "archived records",
    ]);
    expect(markup).not.toContain(POTENTIAL_DUPLICATES_TITLE);
    expect(slotProps.calls).toHaveLength(10);
  });

  it("leaves the ungated widgets on the page beside it", async () => {
    flags.available.mockImplementation(everythingBut(DUPLICATE_DETECTION_FLAG));

    const markup = await render();

    // One widget's capability is one widget's. The archived figure carries no
    // flag at all — every tenant archives — so a rollout that has not reached
    // this municipality costs it exactly one card.
    expect(markup).toContain("Dashboard");
    expect(markup).toContain("the archived records figure");
  });

  it("is the dashboard's own gate that decides the page, not this one", async () => {
    // The two flags are not interchangeable: with `duplicate_detection` off
    // the page is still a page. A municipality is not denied its dashboard for
    // declining §44's detection.
    flags.available.mockImplementation(everythingBut(DUPLICATE_DETECTION_FLAG));

    await expect(render()).resolves.toContain("Dashboard");
  });
});

describe("the failure probe (§85)", () => {
  /**
   * Each widget's own probe key, and the slot it is expected to land in — the
   * page's order, which is also the grid's.
   */
  const PROBES = [
    { figure: "total residents", probe: TOTAL_RESIDENTS_PROBE, slot: 0 },
    { figure: "age groups", probe: AGE_GROUPS_PROBE, slot: 1 },
    { figure: "active barangays", probe: ACTIVE_BARANGAYS_PROBE, slot: 2 },
    { figure: "barangay population", probe: BARANGAY_POPULATION_PROBE, slot: 3 },
    { figure: "age group distribution", probe: AGE_GROUP_DISTRIBUTION_PROBE, slot: 4 },
    { figure: "sex distribution", probe: SEX_DISTRIBUTION_PROBE, slot: 5 },
    {
      figure: "civil status distribution",
      probe: CIVIL_STATUS_DISTRIBUTION_PROBE,
      slot: 6,
    },
    { figure: "new registrations", probe: NEW_REGISTRATIONS_PROBE, slot: 7 },
    { figure: "recently updated", probe: RECENTLY_UPDATED_PROBE, slot: 8 },
    { figure: "archived records", probe: ARCHIVED_RESIDENTS_PROBE, slot: 9 },
    { figure: "potential duplicates", probe: POTENTIAL_DUPLICATES_PROBE, slot: 10 },
  ];

  it.each(PROBES)(
    "$figure is handed to its own slot rather than thrown by the page",
    async ({ probe, slot }) => {
      const markup = await render({ fail: probe });

      // Thrown here it would unwind into `src/app/error.tsx` and prove the
      // opposite of what it is for: the throw has to happen inside a widget's
      // own boundary, with the rest of the page already rendered.
      expect(markup).toContain("Dashboard");
      expect(slotProps.calls[slot]?.failing).toBe(true);
      // And in *that* widget's slot alone, so a probe is one card and not the
      // grid.
      expect(slotProps.calls.filter(({ failing }) => failing === true)).toHaveLength(1);
      // The widgets themselves carry no probe at all — which is what keeps the
      // widgets after these free of it.
      expect(widgetProps.calls.map(({ props }) => props)).toEqual(
        widgetProps.calls.map(() => ({})),
      );
    },
  );

  it("leaves the ordinary address alone", async () => {
    await render();

    expect(slotProps.calls.every(({ failing }) => failing === false)).toBe(true);
  });

  it("ignores an address naming something that is not a widget", async () => {
    // CODING_STANDARDS 2.1: an unrecognised value is ignored rather than
    // rejected, so a hand-edited or stale address is the ordinary page.
    await render({ fail: "something-else" });

    expect(slotProps.calls.every(({ failing }) => failing === false)).toBe(true);
  });
});
