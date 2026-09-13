import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";
import { DASHBOARD_FLAG } from "@/modules/dashboard/capability";
import { TOTAL_RESIDENTS_PROBE, TOTAL_RESIDENTS_TITLE } from "@/app/dashboard/total-residents";
import { AGE_GROUPS_PROBE, AGE_GROUPS_TITLE } from "@/app/dashboard/age-groups";

/**
 * Tickets #116 and #117 (PRD §32, §33, §48, §63, §81): the server-rendered half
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
 * rather than of how it happens to be behaving today. Since #117 there are two
 * widgets, and the claims below are written over *both* rather than over the
 * first — a probe that failed every slot, or a gate that let one widget render
 * for a reader the other refused, would pass an assertion made about one.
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
const widgetProps = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));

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

  return {
    ...actual,
    TotalResidentsWidget: (props: Record<string, unknown>) => {
      widgetProps.calls.push(props);

      return <span>the figure</span>;
    },
  };
});

/**
 * §48's second widget, stubbed for the same two reasons (#117). Every widget
 * the page composes has to be replaced here: a real async server component
 * suspends, and React's static renderer cannot resolve one.
 */
vi.mock("@/app/dashboard/age-groups", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return {
    ...actual,
    AgeGroupsWidget: (props: Record<string, unknown>) => {
      widgetProps.calls.push(props);

      return <span>the age groups</span>;
    },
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

/** The slot the page gave a named figure, found by the title it rendered it under. */
function slotFor(title: string): Record<string, unknown> {
  const slot = slotProps.calls.find((props) => props.title === title);

  expect(slot, title).toBeDefined();

  return slot!;
}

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
  it("renders every one of §48's widgets", async () => {
    const markup = await render();

    expect(markup).toContain("Dashboard");
    // The widgets are mounted; their own cards and headings are their business,
    // and `tests/unit/dashboard-widget.test.tsx` asserts them.
    expect(markup).toContain("the figure");
    expect(markup).toContain("the age groups");
    expect(widgetProps.calls).toHaveLength(2);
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
    expect(widgetProps.calls).toHaveLength(2);
    expect(JSON.stringify(widgetProps.calls)).not.toContain(BARANGAY_ONE);
  });

  it("gives every figure its own slot, and none of them a figure of its own", async () => {
    await render();

    // The page awaits nothing and resolves nothing: each widget is a child of
    // its own `DashboardWidget`, which is where the suspense and error
    // boundaries are. A figure added to this page by `Promise.all` would show
    // up here as a slot without a child, or as fewer slots than widgets.
    expect(slotProps.calls).toHaveLength(widgetProps.calls.length);

    for (const title of [TOTAL_RESIDENTS_TITLE, AGE_GROUPS_TITLE]) {
      expect(slotFor(title).children).toBeDefined();
    }

    // Every widget is handed nothing at all — no scope, no basis, no figure.
    expect(widgetProps.calls).toEqual([{}, {}]);
  });

  it("gives the age-group card a fallback shaped like the figures it will hold", async () => {
    await render();

    // Three skeleton rows and not the single-figure default, so the card does
    // not change height when its counts arrive (#117).
    expect(slotFor(AGE_GROUPS_TITLE).fallback).toBeDefined();
    expect(slotFor(TOTAL_RESIDENTS_TITLE).fallback).toBeUndefined();
  });
});

describe("the failure probe (§85)", () => {
  it("is handed to the slot rather than thrown by the page", async () => {
    const markup = await render({ fail: TOTAL_RESIDENTS_PROBE });

    // Thrown here it would unwind into `src/app/error.tsx` and prove the
    // opposite of what it is for: the throw has to happen inside a widget's own
    // boundary, with the rest of the page already rendered.
    expect(markup).toContain("Dashboard");
    expect(slotFor(TOTAL_RESIDENTS_TITLE).failing).toBe(true);
    // And the widget itself carries no probe at all — which is what keeps the
    // widgets after this one free of it.
    expect(widgetProps.calls[0]).toEqual({});
  });

  it("fails the named widget's slot and no other", async () => {
    // The claim the probe exists to let a browser make: one card's contents are
    // replaced while every sibling renders its own figure. A probe that failed
    // every slot would prove nothing about containment (#117).
    await render({ fail: AGE_GROUPS_PROBE });

    expect(slotFor(AGE_GROUPS_TITLE).failing).toBe(true);
    expect(slotFor(TOTAL_RESIDENTS_TITLE).failing).toBe(false);
  });

  it("leaves the ordinary address alone", async () => {
    await render();

    for (const slot of slotProps.calls) {
      expect(slot.failing, String(slot.title)).toBe(false);
    }
  });

  it("ignores an address naming something that is not a widget", async () => {
    // CODING_STANDARDS 2.1: an unrecognised value is ignored rather than
    // rejected, so a hand-edited or stale address is the ordinary page.
    await render({ fail: "something-else" });

    for (const slot of slotProps.calls) {
      expect(slot.failing, String(slot.title)).toBe(false);
    }
  });
});
