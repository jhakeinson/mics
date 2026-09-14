import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";
import { DASHBOARD_FLAG } from "@/modules/dashboard/capability";
import {
  ACTIVE_BARANGAYS_PROBE,
  ACTIVE_BARANGAYS_TITLE,
} from "@/app/dashboard/active-barangays";
import { AGE_GROUPS_PROBE } from "@/app/dashboard/age-groups";
import {
  BARANGAY_POPULATION_PROBE,
  BARANGAY_POPULATION_TITLE,
} from "@/app/dashboard/barangay-population";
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
import {
  PUROK_POPULATION_PROBE,
  PUROK_POPULATION_TITLE,
} from "@/app/dashboard/purok-population";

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
 * #122 adds the third thing this file asserts: the page composes *two*
 * dashboards out of one set of widgets. A barangay-scoped reader gets the nine
 * figures with a barangay counterpart and neither of the two that are about the
 * barangays, with no widget told which dashboard it is on and no selector
 * offered — the composition is the page's only decision, and the scope every
 * figure is computed under is `actorScoped`'s, which
 * `tests/integration/dashboard-barangay-scope.test.ts` proves over real rows.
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

vi.mock("@/app/dashboard/purok-population", (importOriginal) =>
  stubbed("purok population", "PurokPopulationWidget")(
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
    actorRole?: string;
  } = {},
): SessionResolution {
  return {
    kind: "RESOLVED",
    context: {
      municipalityId: "municipalityId" in options ? options.municipalityId! : SAN_ROQUE_ID,
      clerkUserId: "user_2clerk",
      organizationId: "org_2sanroque",
      actorId: null,
      // Named by the barangay cases (#122), which must be the role the scope
      // belongs to rather than a municipal one carrying a barangay predicate.
      actorRole: options.actorRole ?? "org:municipal_employee",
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

describe("§49's barangay dashboard is this page at a different scope (#122)", () => {
  /** The nine figures with a barangay counterpart, in the page's own order. */
  const BARANGAY_FIGURES = [
    "total residents",
    "age groups",
    // #123's own figure, in the slot the barangay chart takes on the
    // municipality's page — a swap rather than an addition, so the two
    // compositions stay the same length.
    "purok population",
    "age group distribution",
    "sex distribution",
    "civil status distribution",
    "new registrations",
    "recently updated",
    "archived records",
    "potential duplicates",
  ];

  const asBarangayReader = () => {
    session.resolve.mockResolvedValue(
      resolved({
        actorRole: "org:barangay_employee",
        scope: { kind: "BARANGAY", barangayId: BARANGAY_ONE },
      }),
    );
  };

  beforeEach(asBarangayReader);

  it("carries every widget with a barangay counterpart", async () => {
    await render();

    // Nine of them are the same nine components the municipality dashboard
    // mounts — the acceptance criterion stated as the list it is — and the
    // tenth is #123's, which is the one widget written for this dashboard and
    // is asserted as such below.
    expect(mounted()).toEqual(BARANGAY_FIGURES);
  });

  it("carries §49's population by purok, which the municipality's does not", async () => {
    await render();

    /*
      The first widget that is not the same figure at two scopes, and the reason
      is about the data rather than about the reader: a purok is free text below
      the barangay (§39) and nothing makes it unique, so every barangay in a
      municipality has a `Purok 1` and a municipality-wide fold would be one bar
      over thirty different places. The endpoint refuses that caller outright
      (`tests/integration/dashboard-purok.test.ts`); this is the composition
      half (§63, CODING_STANDARDS 1.6).

      It takes the width, as the barangay chart does on the other page: it is a
      row per purok rather than a number, and the span is the page's decision
      arriving as a prop.
    */
    const slot = slotProps.calls.find(({ title }) => title === PUROK_POPULATION_TITLE);

    expect(slot).toBeDefined();
    expect(slot!.className).toBe("sm:col-span-2 lg:col-span-3");
    // With a fallback of its own, so the card is the size it will settle at
    // rather than the one-line default.
    expect(slot!.fallback).toBeDefined();
  });

  it("hands it its own probe, and the barangay figures' probes stay inert", async () => {
    const markup = await render({ fail: PUROK_POPULATION_PROBE });

    // Thrown by the slot and not by the page, as every other probe is.
    expect(markup).toContain("Dashboard");
    expect(slotProps.calls.filter(({ failing }) => failing === true)).toHaveLength(1);
    expect(
      slotProps.calls.find(({ failing }) => failing === true)?.title,
    ).toBe(PUROK_POPULATION_TITLE);
  });

  it("offers neither figure that is about the barangays", async () => {
    await render();

    /*
      Absent rather than empty, and each assertion rules out one of the things
      it is not (§63). The component never ran, so there is no single-bar chart
      and no coverage count of one; its *slot* never ran either, so there is no
      card, no heading, no sentence under it and no skeleton.

      Asserted on the titles the page handed its slots rather than on the
      rendered markup: `DashboardWidget` is mocked here and drops `title`, so a
      `markup` search for a heading can never fail and would be a green line
      standing in for this one.
    */
    expect(mounted()).not.toContain("barangay population");
    expect(mounted()).not.toContain("active barangays");
    expect(slotProps.calls.map(({ title }) => title)).not.toContain(
      BARANGAY_POPULATION_TITLE,
    );
    expect(slotProps.calls.map(({ title }) => title)).not.toContain(
      ACTIVE_BARANGAYS_TITLE,
    );
    expect(slotProps.calls).toHaveLength(BARANGAY_FIGURES.length);
  });

  it("offers no barangay selector, because there is nothing to select", async () => {
    const markup = await render();

    /*
      No control of any kind: the scope is the resolved context's, so a page
      that offered one would be asking a reader to choose something the
      predicate ignores — and asking it in the one place §14 says a scope may
      never come from.

      **This is a claim about the page, and the markup here is only the
      page's.** Every widget is stubbed and the slot is mocked away, so what is
      searched below is the header, the grid and nothing else — which is where
      a selector would go, and is what this file is about. That no *widget*
      renders one is `tests/e2e/dashboard.spec.ts`'s, in a browser, over the
      real components.
    */
    expect(markup).not.toContain("<select");
    expect(markup).not.toContain("<form");
    expect(markup).not.toContain("combobox");

    // Nor does the reader's own barangay id reach the document or any slot,
    // which is what such a control would have to name.
    expect(markup).not.toContain(BARANGAY_ONE);
    expect(JSON.stringify(slotProps.calls)).not.toContain(BARANGAY_ONE);
  });

  it("names the reader's own scope in the sentence under the heading", async () => {
    expect(await render()).toContain("Your barangay&#x27;s register, in figures.");
  });

  it("gates the duplicates widget here exactly as on the municipality's", async () => {
    flags.available.mockImplementation(everythingBut(DUPLICATE_DETECTION_FLAG));

    await render();

    // One rule, and not a second reading of it for a second dashboard: a
    // barangay without `duplicate_detection` raises no candidates either, so
    // the card is absent here for the reason it is absent there (#121).
    expect(mounted()).toEqual(
      BARANGAY_FIGURES.filter((figure) => figure !== "potential duplicates"),
    );
    // The slot's own title, for the reason above: the mocked frame drops it,
    // so a search of the markup would pass whether the card was there or not.
    expect(slotProps.calls.map(({ title }) => title)).not.toContain(
      POTENTIAL_DUPLICATES_TITLE,
    );
    expect(gateCalls).toEqual([DASHBOARD_FLAG, DUPLICATE_DETECTION_FLAG]);
  });

  it("has no dashboard at all where the municipality has none", async () => {
    // The surface gate is the municipality's and knows nothing about scope: a
    // barangay of a tenant the rollout has not reached has no dashboard
    // either, and answers the same 404.
    flags.available.mockImplementation(everythingBut(DASHBOARD_FLAG));

    await expect(render()).rejects.toThrow(NOT_FOUND);
    expect(widgetProps.calls).toHaveLength(0);
  });

  it("refuses a barangay reader who lacks §21.3's permission", async () => {
    session.resolve.mockResolvedValue(
      resolved({
        actorRole: "org:barangay_employee",
        permissions: [],
        scope: { kind: "BARANGAY", barangayId: BARANGAY_ONE },
      }),
    );

    // The same refusal a municipal reader without it gets, and not a 404: the
    // permission is the page's one question and the scope decides composition,
    // not access.
    expect(await render()).toContain("This page is not available");
    expect(mounted()).toEqual([]);
  });

  it("hands the nine widgets the props the municipality's nine get — none", async () => {
    await render();

    // The whole of #122's claim in one assertion: not one of these components
    // was told which dashboard it is on, which barangay it is about, or that
    // its neighbours are missing. What differs between the two pages is the
    // scope the aggregate behind each figure was computed under, and that never
    // travels through this file.
    expect(widgetProps.calls.map(({ props }) => props)).toEqual(
      BARANGAY_FIGURES.map(() => ({})),
    );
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

  it("carries no purok figure, because a purok name is a barangay's (#123)", async () => {
    await render();

    // The mirror of the barangay dashboard's exclusions, and the same kind of
    // decision: a municipality-wide fold of a free-text field that is unique
    // only inside a barangay would be a false figure rather than a coarse one.
    // Absent rather than empty — no card, no heading, no skeleton (§63).
    expect(mounted()).not.toContain("purok population");
    expect(slotProps.calls.map(({ title }) => title)).not.toContain(
      PUROK_POPULATION_TITLE,
    );
  });

  it("leaves its probe inert, because the slot is not on this page", async () => {
    await render({ fail: PUROK_POPULATION_PROBE });

    // A probe names a slot, and a slot this composition does not render has
    // nothing to make throw — the same reading the two barangay probes get on
    // the barangay dashboard.
    expect(slotProps.calls.every(({ failing }) => failing === false)).toBe(true);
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
