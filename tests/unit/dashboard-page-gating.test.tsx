import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";
import { DASHBOARD_FLAG } from "@/modules/dashboard/capability";
import { ACTIVE_BARANGAYS_PROBE } from "@/app/dashboard/active-barangays";
import { AGE_GROUPS_PROBE, AGE_GROUPS_TITLE } from "@/app/dashboard/age-groups";
import { BARANGAY_POPULATION_PROBE } from "@/app/dashboard/barangay-population";
import {
  TOTAL_RESIDENTS_PROBE,
  TOTAL_RESIDENTS_TITLE,
} from "@/app/dashboard/total-residents";

/**
 * Ticket #116 (PRD §32, §33, §48, §63, §81): the server-rendered half of §48's
 * gating seam, and the page's own composition.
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
 * The capability key is imported from `./capability` rather than spelled again,
 * so a page that gated on a different flag than the endpoint fails here.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const flags = vi.hoisted(() => ({
  available: vi.fn<() => Promise<FeatureFlagEvaluation | null>>(),
}));

const gateCalls = vi.hoisted(() => [] as unknown[]);

/**
 * The props each widget's server component was handed, in call order, with the
 * widget's own name beside them — three widgets now, so "which one" is part of
 * every assertion (ticket 118).
 */
const widgetProps = vi.hoisted(
  () => ({ calls: [] as { widget: string; props: Record<string, unknown> }[] }),
);

/** The props each widget *slot* was handed — the page's own decisions. */
const slotProps = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/modules/feature-flags", () => ({
  availableFeature: (...args: unknown[]) => {
    gateCalls.push(args[1]);

    return flags.available();
  },
}));

/**
 * Each widget, replaced by a synchronous stub. Two reasons: React's static
 * renderer cannot suspend on a real async server component, and what this file
 * is about is the page's decisions rather than any widget's — which
 * `tests/unit/dashboard-widget.test.tsx` and
 * `tests/unit/dashboard-barangay-widgets.test.tsx` own.
 *
 * Every widget the page composes is stubbed, and it has to be: an unstubbed one
 * suspends on its own `serverApiFetch` and fails the render, which would read
 * as a gating defect rather than as a missing mock.
 */
function stubWidget(widget: string) {
  function StubWidget(props: Record<string, unknown>) {
    widgetProps.calls.push({ widget, props });

    return <span>the figure</span>;
  }

  StubWidget.displayName = `Stub(${widget})`;

  return StubWidget;
}

vi.mock("@/app/dashboard/total-residents", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  TotalResidentsWidget: stubWidget("total-residents"),
}));

vi.mock("@/app/dashboard/age-groups", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  AgeGroupsWidget: stubWidget("age-groups"),
}));

vi.mock("@/app/dashboard/active-barangays", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ActiveBarangaysWidget: stubWidget("active-barangays"),
}));

vi.mock("@/app/dashboard/barangay-population", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  BarangayPopulationWidget: stubWidget("barangay-population"),
}));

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

/** The widgets §48's grid composes, in the page's own order (ticket 118). */
const WIDGETS = [
  "total-residents",
  "age-groups",
  "active-barangays",
  "barangay-population",
];

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const BARANGAY_ONE = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";

const EVALUATION: FeatureFlagEvaluation = {
  key: DASHBOARD_FLAG,
  enabled: true,
  config: null,
};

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
  flags.available.mockResolvedValue(EVALUATION);
});

describe("a municipality the dashboard has not been rolled out to", () => {
  it("has no dashboard at all", async () => {
    flags.available.mockResolvedValue(null);

    await expect(render()).rejects.toThrow(NOT_FOUND);

    // Absent rather than empty: no markup for a figure was produced, so there
    // is nothing greyed out and nothing to say "ask your administrator" (§63).
    expect(widgetProps.calls).toHaveLength(0);
  });

  it("gates on `dashboard` and not on the registry's `new_dashboard`", async () => {
    await render();

    // The key the endpoint gates on, asked by the page. `new_dashboard` means
    // §29's redesign and is a different rollout entirely.
    expect(gateCalls).toEqual([DASHBOARD_FLAG]);
    expect(gateCalls).not.toContain("new_dashboard");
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
  it("renders every widget it composes", async () => {
    const markup = await render();

    expect(markup).toContain("Dashboard");
    // Each widget is mounted; its own card and heading are its business, and
    // the widget suites assert them.
    expect(markup).toContain("the figure");
    // By name and in the page's own order, so a widget dropped from the grid
    // fails here rather than silently leaving the dashboard (ticket 118).
    expect(widgetProps.calls.map((call) => call.widget)).toEqual(WIDGETS);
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
    expect(widgetProps.calls).toHaveLength(0);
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
    // barangay, the distribution's included: its entries are the barangays the
    // caller's scope reaches, decided by `actorScopedBarangays` and not here.
    expect(widgetProps.calls).toHaveLength(WIDGETS.length);
    expect(JSON.stringify(widgetProps.calls)).not.toContain(BARANGAY_ONE);
  });
});

describe("the failure probe (§85)", () => {
  it("is handed to the slot rather than thrown by the page", async () => {
    const markup = await render({ fail: TOTAL_RESIDENTS_PROBE });

    // Thrown here it would unwind into `src/app/error.tsx` and prove the
    // opposite of what it is for: the throw has to happen inside a widget's own
    // boundary, with the rest of the page already rendered.
    expect(markup).toContain("Dashboard");
    expect(slotProps.calls[0]?.failing).toBe(true);
    // And the widget itself carries no probe at all — which is what keeps the
    // widgets after this one free of it.
    expect(widgetProps.calls[0]?.props).toEqual({});
  });

  it("gives the age-group card a fallback shaped like the figures it will hold", async () => {
    await render();

    const slotOf = (title: string) =>
      slotProps.calls.find((call) => call.title === title);

    // Three skeleton rows and not the single-figure default, so the card does
    // not change height when its counts arrive (#117). The headline figures
    // take the default, which is the one number they are.
    expect(slotOf(AGE_GROUPS_TITLE)?.fallback).toBeDefined();
    expect(slotOf(TOTAL_RESIDENTS_TITLE)?.fallback).toBeUndefined();
  });

  it.each([
    ["total-residents", TOTAL_RESIDENTS_PROBE],
    ["age-groups", AGE_GROUPS_PROBE],
    ["active-barangays", ACTIVE_BARANGAYS_PROBE],
    ["barangay-population", BARANGAY_POPULATION_PROBE],
  ])("makes only the named widget's own slot throw: %s", async (widget, probe) => {
    // One card fails and every sibling renders, which is what a boundary per
    // widget buys and what the probe exists to demonstrate (§85).
    await render({ fail: probe });

    expect(slotProps.calls.map((call) => call.failing)).toEqual(
      WIDGETS.map((candidate) => candidate === widget),
    );
  });

  it("leaves the ordinary address alone", async () => {
    await render();

    expect(slotProps.calls.every((call) => call.failing === false)).toBe(true);
  });

  it("ignores an address naming something that is not a widget", async () => {
    // CODING_STANDARDS 2.1: an unrecognised value is ignored rather than
    // rejected, so a hand-edited or stale address is the ordinary page.
    await render({ fail: "something-else" });

    expect(slotProps.calls.every((call) => call.failing === false)).toBe(true);
  });
});
