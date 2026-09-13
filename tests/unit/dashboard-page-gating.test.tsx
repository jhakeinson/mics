import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";
import { ACTIVE_BARANGAYS_PROBE } from "@/app/dashboard/active-barangays";
import { AGE_GROUPS_PROBE } from "@/app/dashboard/age-groups";
import { BARANGAY_POPULATION_PROBE } from "@/app/dashboard/barangay-population";
import { DASHBOARD_FLAG } from "@/modules/dashboard/capability";
import { TOTAL_RESIDENTS_PROBE } from "@/app/dashboard/total-residents";
import {
  NEW_REGISTRATIONS_PROBE,
  RECENTLY_UPDATED_PROBE,
} from "@/app/dashboard/recent-activity";

/**
 * Tickets #116 and #120 (PRD §32, §33, §48, §63, §81): the server-rendered half
 * of §48's gating seam, and the page's own composition.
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

/** The props each widget's server component was handed, in call order. */
const widgetProps = vi.hoisted(() => ({
  calls: [] as Record<string, unknown>[],
  /** Which widget each of those calls was, so a slot can be named in a claim. */
  names: [] as string[],
}));

/**
 * A widget's server component, replaced by a synchronous stub that records what
 * the page handed it.
 *
 * Hoisted with the mocks that use it, because `vi.mock` is lifted above every
 * ordinary declaration in the file.
 */
const stubWidget = vi.hoisted(() => (name: string) => {
  function StubWidget(props: Record<string, unknown>) {
    widgetProps.calls.push(props);
    widgetProps.names.push(name);

    return <span>the figure</span>;
  }

  return StubWidget;
});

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
 * The widget, replaced by a synchronous stub. Two reasons: React's static
 * renderer cannot suspend on a real async server component, and what this file
 * is about is the page's decisions rather than the widget's — which
 * `tests/unit/dashboard-widget.test.tsx` owns.
 */
vi.mock("@/app/dashboard/total-residents", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return { ...actual, TotalResidentsWidget: stubWidget("total-residents") };
});

/** §48's age-group breakdown (ticket 117), stubbed for the same two reasons. */
vi.mock("@/app/dashboard/age-groups", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return { ...actual, AgeGroupsWidget: stubWidget("age-groups") };
});

/** §48's two barangay widgets (ticket 118), stubbed for the same two reasons. */
vi.mock("@/app/dashboard/active-barangays", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return { ...actual, ActiveBarangaysWidget: stubWidget("active-barangays") };
});

vi.mock("@/app/dashboard/barangay-population", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return { ...actual, BarangayPopulationWidget: stubWidget("barangay-population") };
});

/** §48's two activity figures (ticket 120), stubbed for the same two reasons. */
vi.mock("@/app/dashboard/recent-activity", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return {
    ...actual,
    NewRegistrationsWidget: stubWidget("new-registrations"),
    RecentlyUpdatedWidget: stubWidget("recently-updated"),
  };
});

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

/**
 * Every figure §48 has landed, in the order the page composes them.
 *
 * Pinned rather than counted, so a widget that stopped rendering is a failure
 * here and not a number that quietly went down by one — and so the probe's
 * per-slot claim below can name the slot it expects to fail.
 */
const WIDGETS = [
  "total-residents",
  "age-groups",
  "active-barangays",
  "barangay-population",
  "new-registrations",
  "recently-updated",
] as const;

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
  widgetProps.names.length = 0;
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
  it("renders every figure the phase has landed", async () => {
    const markup = await render();

    expect(markup).toContain("Dashboard");
    // The widgets are mounted; their own cards and headings are their business,
    // and `tests/unit/dashboard-widget.test.tsx` asserts them.
    expect(markup).toContain("the figure");
    expect(widgetProps.names).toEqual(WIDGETS);
  });

  it("states §48's window on both activity widgets (ticket 120)", async () => {
    await render();

    // The period is on the card the page composes, so a reader sees what the
    // figure covers before it has resolved — a count with an unstated period
    // is not something a consolidator can act on. The exact days are the
    // endpoint's answer and are asserted in
    // `tests/unit/dashboard-widget.test.tsx`.
    // Selected by the heading rather than by position, so a widget inserted
    // before these two does not silently move the assertion onto it.
    const activity = slotProps.calls.filter((slot) =>
      ["New registrations", "Recently updated"].includes(String(slot.title)),
    );

    expect(activity).toHaveLength(2);

    for (const slot of activity) {
      expect(String(slot.description)).toContain("30 days");
    }
  });

  it("presents neither activity figure as a share of the total", async () => {
    // The acceptance criterion, asserted where it can be: a resident registered
    // and then corrected inside the window is in both figures, so the three
    // numbers partition nothing. A percentage anywhere on these cards would
    // invite a denominator that does not exist.
    expect(await render()).not.toContain("%");

    for (const slot of slotProps.calls) {
      expect(String(slot.description)).not.toContain("%");
      expect(String(slot.description)).not.toMatch(/\bof (the )?total\b/i);
    }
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
    // seam in the wrong place — so the props carry no scope and no barangay.
    expect(widgetProps.names).toEqual(WIDGETS);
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
    // eight widgets after this one free of it.
    expect(widgetProps.calls[0]).toEqual({});
  });

  it("fails only the slot it names, whichever widget that is", async () => {
    // Each widget has its own boundary, so the probe has to reach one slot and
    // no other — the claim that a page of figures loses one card and keeps the
    // rest. `tests/e2e/dashboard.spec.ts` observes the catch itself.
    for (const [index, probe] of [
      TOTAL_RESIDENTS_PROBE,
      AGE_GROUPS_PROBE,
      ACTIVE_BARANGAYS_PROBE,
      BARANGAY_POPULATION_PROBE,
      NEW_REGISTRATIONS_PROBE,
      RECENTLY_UPDATED_PROBE,
    ].entries()) {
      expect(probe).toBe(WIDGETS[index]);

      slotProps.calls.length = 0;

      await render({ fail: probe });

      expect(slotProps.calls.map((slot) => slot.failing)).toEqual(
        slotProps.calls.map((_, slot) => slot === index),
      );
    }
  });

  it("leaves the ordinary address alone", async () => {
    await render();

    expect(slotProps.calls.every((slot) => slot.failing === false)).toBe(true);
  });

  it("ignores an address naming something that is not a widget", async () => {
    // CODING_STANDARDS 2.1: an unrecognised value is ignored rather than
    // rejected, so a hand-edited or stale address is the ordinary page.
    await render({ fail: "something-else" });

    expect(slotProps.calls.every((slot) => slot.failing === false)).toBe(true);
  });
});
