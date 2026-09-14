import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DashboardCountPayload,
  DashboardWindowedCountPayload,
} from "@/app/api/dashboard/payload";
import type { ServerFetchInit } from "@/lib/api/server-fetch";
import type { ApiResult } from "@/lib/api/result";
import type { ApiErrorPayload } from "@/lib/errors/contract";

/**
 * Tickets #116 and #121 (PRD §44, §47, §48, §63, §77, §85; ADR-0001,
 * ADR-0004): a widget, as a shape.
 *
 * Three things are asserted here and nowhere else, because none of them is
 * visible to the integration suite — which exercises the route handler — or to
 * the browser suite, which sees only what was rendered:
 *
 * 1. **How the widget reads.** The path, the cache tags and the fact that the
 *    read is cached at all. The tenant prefix and ADR-0004's scope key are
 *    `serverApiFetch`'s own doing and are proved in
 *    `tests/unit/server-api-fetch.test.ts`; what belongs to the widget is
 *    naming the `dashboard` *section*, which is what makes #113's invalidation
 *    reach it.
 * 2. **That a refusal is rendered in place.** Both branches of `ApiResult`
 *    produce a card, so an endpoint that answers 403 costs this widget and no
 *    other.
 * 3. **What the error boundary shows, and what it does not.** Rendered from the
 *    fallback state directly, because React's server renderer does not invoke
 *    `getDerivedStateFromError` — a browser is the only place the catch itself
 *    can be observed, and `tests/e2e/dashboard.spec.ts` is where it is.
 *
 * #121's two widgets are asserted the same way and, where the claim is one
 * every widget makes, in the same table rather than in a third copy: what is
 * specific to a widget is its endpoint, its link and its wording, and what is
 * not should fail once for whichever of them broke it. Neither widget's
 * *gating* is here — that is the page's decision and
 * `tests/unit/dashboard-page-gating.test.tsx` owns it — and neither one's
 * figure is either, which is the route handler's and the integration suite's.
 */

type WidgetPayload = DashboardCountPayload | DashboardWindowedCountPayload;

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<WidgetPayload>>>(),
  calls: [] as { path: string; init: ServerFetchInit | undefined }[],
}));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string, init?: ServerFetchInit) => {
    api.calls.push({ path, init });

    return api.read();
  },
}));

const {
  TotalResidentsWidget,
  TOTAL_RESIDENTS_DESCRIPTION,
  TOTAL_RESIDENTS_TITLE,
} = await import("@/app/dashboard/total-residents");
const {
  ArchivedResidentsWidget,
  ARCHIVED_RESIDENTS_DESCRIPTION,
  ARCHIVED_RESIDENTS_TITLE,
} = await import("@/app/dashboard/archived-residents");
const {
  PotentialDuplicatesWidget,
  POTENTIAL_DUPLICATES_DESCRIPTION,
  POTENTIAL_DUPLICATES_TITLE,
} = await import("@/app/dashboard/potential-duplicates");
const { DashboardWidget } = await import("@/app/dashboard/widget");
const { WidgetErrorBoundary } = await import("@/app/dashboard/widget-boundary");
const {
  NewRegistrationsWidget,
  NEW_REGISTRATIONS_DESCRIPTION,
  NEW_REGISTRATIONS_TITLE,
  RecentlyUpdatedWidget,
  RECENTLY_UPDATED_DESCRIPTION,
  RECENTLY_UPDATED_TITLE,
} = await import("@/app/dashboard/recent-activity");
const {
  archivedResidentsHref,
  newRegistrationsHref,
  potentialDuplicatesHref,
  recentlyUpdatedHref,
  totalResidentsHref,
} = await import("@/app/dashboard/metric-links");
const { recentActivityWindow, RECENT_ACTIVITY_DAYS } = await import(
  "@/modules/dashboard/recent-activity"
);

/**
 * Every widget on §48's dashboard, with the three things that differ between
 * them: the endpoint it reads, the address its figure links at, and the
 * heading the slot draws around it.
 *
 * A table rather than three copies of the same file, because the claims below
 * are claims about *a widget* — one endpoint, the `dashboard` section, a
 * cached read, a refusal shown in place, no title of its own — and a widget
 * added in a later ticket should be one row here rather than a fourth copy of
 * them that can quietly omit one.
 */
const WIDGETS = [
  {
    figure: "total residents",
    render: TotalResidentsWidget,
    path: "/api/dashboard/total-residents",
    href: totalResidentsHref,
    title: TOTAL_RESIDENTS_TITLE,
    description: TOTAL_RESIDENTS_DESCRIPTION,
    label: "View these residents",
  },
  {
    figure: "archived records",
    render: ArchivedResidentsWidget,
    path: "/api/dashboard/archived-residents",
    href: archivedResidentsHref,
    title: ARCHIVED_RESIDENTS_TITLE,
    description: ARCHIVED_RESIDENTS_DESCRIPTION,
    label: "View archived records",
  },
  {
    figure: "potential duplicates",
    render: PotentialDuplicatesWidget,
    path: "/api/dashboard/potential-duplicates",
    href: potentialDuplicatesHref,
    title: POTENTIAL_DUPLICATES_TITLE,
    description: POTENTIAL_DUPLICATES_DESCRIPTION,
    label: "Review these pairs",
  },
] as const;

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

function counted(total: number): ApiResult<WidgetPayload> {
  return { ok: true, data: { total } };
}

function refused(
  code: ApiErrorPayload["code"],
  message: string,
): ApiResult<WidgetPayload> {
  return { ok: false, error: { code, message, correlationId: CORRELATION_ID } };
}

async function renderWidget(
  widget: (typeof WIDGETS)[number]["render"],
): Promise<string> {
  return renderToStaticMarkup(await widget());
}

beforeEach(() => {
  api.calls.length = 0;
  api.read.mockReset();
});

describe.each(WIDGETS)("the $figure widget's read", ({ render, path }) => {
  it("reads its own endpoint and nothing else", async () => {
    api.read.mockResolvedValue(counted(7));

    await renderWidget(render);

    // One endpoint, one aggregate. A widget that read a combined figures
    // endpoint would make the slowest metric the page's latency.
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.path).toBe(path);
  });

  it("names the dashboard section, so a write reaches it (#113, #121)", async () => {
    api.read.mockResolvedValue(counted(7));

    await renderWidget(render);

    /*
      The section, not a tenant-prefixed tag: `serverApiFetch` turns these into
      `t:<municipalityId>:dashboard` itself, so a tag naming another
      municipality is not something this call site can spell (ADR-0004,
      CODING_STANDARDS 1.2).

      `dashboard` and nothing else, including on the duplicates figure, which
      is what keeps one vocabulary on both sides of the invalidation: every
      dashboard read names this section and every write that can move a
      dashboard figure names it too — §44's decision included, since #121
      (`tests/unit/dashboard-invalidation.test.ts`). A widget that also named
      `duplicates` would be a second road that made that declaration
      unnecessary, and the pin keeping it honest pointless.
    */
    expect(api.calls[0]!.init?.tags).toEqual(["dashboard"]);
  });

  it("is cached rather than re-queried on every render", async () => {
    api.read.mockResolvedValue(counted(7));

    await renderWidget(render);

    // `no-store` here would make nine widgets nine queries per page load and
    // would make #113's invalidation pointless. The entry is safe to keep
    // because ADR-0004's key is the verified scope key — see each widget's own
    // docstring for why the capability's state does not need to be in it.
    expect(api.calls[0]!.init?.cache).toBeUndefined();
  });
});

describe.each(WIDGETS)("what the $figure widget renders", ({ render, href, label, title }) => {
  it("shows the figure, linked at the records it counted", async () => {
    api.read.mockResolvedValue(counted(1234));

    const markup = await renderWidget(render);

    // Grouped for a reader, as §48's own example reads it — a presentation
    // decision, and not the payload's.
    expect(markup).toContain(new Intl.NumberFormat().format(1234));
    // Escaped as an attribute value, which is how the ampersands between the
    // list's parameters arrive in markup.
    expect(markup).toContain(`href="${href().replaceAll("&", "&amp;")}"`);
    // What the number means to a reader who follows it — different per figure,
    // because "View these residents" under an archived count would be a link
    // that lied about where it went.
    expect(markup).toContain(label);
  });

  it("shows a refusal in place of the figure, and nothing else", async () => {
    api.read.mockResolvedValue(refused("FORBIDDEN", "You cannot do that"));

    const markup = await renderWidget(render);

    expect(markup).toContain("You cannot do that");
    expect(markup).toContain(CORRELATION_ID);
  });

  it("renders the card's contents and never the card", async () => {
    api.read.mockResolvedValue(counted(7));

    // The frame is `DashboardWidget`'s, rendered once outside both boundaries.
    // A widget that carried its own copy of the heading would be a second
    // spelling for the loading, resolved and failed states to disagree over.
    expect(await renderWidget(render)).not.toContain(title);
  });
});

describe("the widgets as a set", () => {
  it("gives each figure its own endpoint", () => {
    // One endpoint, one aggregate (`src/app/api/dashboard/payload.ts`). Two
    // widgets sharing a path would be two cards showing one number.
    const paths = WIDGETS.map(({ path }) => path);

    expect(new Set(paths).size).toBe(paths.length);
  });

  it("gives each figure its own heading and its own sentence", () => {
    // The slot draws these, so two widgets with one title would be two cards a
    // reader cannot tell apart — and the page composes them by name.
    const titles = WIDGETS.map(({ title }) => title);
    const descriptions = WIDGETS.map(({ description }) => description);

    expect(new Set(titles).size).toBe(titles.length);
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });
});

describe("the widget slot", () => {
  const SLOT = {
    title: TOTAL_RESIDENTS_TITLE,
    description: TOTAL_RESIDENTS_DESCRIPTION,
  };

  it("renders the heading once, around whatever the widget resolved to", () => {
    const markup = renderToStaticMarkup(
      DashboardWidget({ ...SLOT, children: "the figure" }),
    );

    expect(markup).toContain(TOTAL_RESIDENTS_TITLE);
    expect(markup).toContain(TOTAL_RESIDENTS_DESCRIPTION);
    expect(markup).toContain("the figure");
  });

  it("contains the probe's throw inside its own card", () => {
    const markup = renderToStaticMarkup(
      DashboardWidget({ ...SLOT, failing: true, children: "the figure" }),
    );

    /*
      The claim this can make without a browser: the throw does not escape the
      slot. Rendering returns markup rather than propagating, the card and its
      heading are still there, and the child never ran — so a page of nine of
      these loses one card and keeps eight.

      What it cannot make is the claim about the *error state*. React's server
      renderer does not invoke `getDerivedStateFromError`; it resolves the
      nearest suspense boundary to its fallback instead, which is why the
      skeleton is what appears here. The boundary's own markup is asserted below
      from its fallback state, and the two together — catch and card — are
      `tests/e2e/dashboard.spec.ts`'s, in a browser, because nowhere else can.
    */
    expect(markup).toContain(TOTAL_RESIDENTS_TITLE);
    expect(markup).toContain("skeleton");
    expect(markup).not.toContain("the figure");
  });

  it("renders the widget when nothing asked it to fail", () => {
    // CODING_STANDARDS 2.1's shape, and `/diagnostics?fail=…`'s: only the exact
    // widget key does anything, and every other address is the ordinary page.
    // `DashboardPage` is what compares them —
    // `tests/unit/dashboard-page-gating.test.tsx` asserts that comparison.
    const markup = renderToStaticMarkup(
      DashboardWidget({ ...SLOT, failing: false, children: "the figure" }),
    );

    expect(markup).toContain("the figure");
  });
});

describe("the widget error boundary", () => {
  it("takes React's digest off the error, when there is one", () => {
    expect(
      WidgetErrorBoundary.getDerivedStateFromError(
        Object.assign(new Error("boom"), { digest: "1a2b3c" }),
      ),
    ).toEqual({ digest: "1a2b3c", failed: true });

    // A `dev` build mints no digest, and an error thrown in the browser has
    // none either. The card must still render rather than showing "null".
    expect(WidgetErrorBoundary.getDerivedStateFromError(new Error("boom"))).toEqual({
      digest: null,
      failed: true,
    });
  });

  it("replaces the contents and says nothing about what threw", () => {
    const boundary = new WidgetErrorBoundary({ children: null });

    boundary.state = { digest: "1a2b3c", failed: true };

    const markup = renderToStaticMarkup(boundary.render());

    expect(markup).toContain("could not be loaded");
    // The reference an administrator can look up (§85, §86) — and nothing
    // else. A server-side error's `message` is internal detail
    // (CODING_STANDARDS 7.2).
    expect(markup).toContain("1a2b3c");
    expect(markup).not.toContain("boom");
  });

  it("passes its children through while nothing has thrown", () => {
    const boundary = new WidgetErrorBoundary({ children: "the figure" });

    expect(boundary.render()).toBe("the figure");
  });
});

/**
 * Ticket #120's two widgets: the same seam, with a window on it.
 *
 * What is asserted here and nowhere else is that the window a widget *shows*
 * and the window its link *carries* are both the one the endpoint answered
 * with — not a second reading of the clock. The counts themselves are
 * `tests/integration/dashboard-metrics.test.ts`'s.
 */

/** A window with two ends a reader can tell apart, and a month boundary in it. */
const WINDOW = recentActivityWindow("2026-09-14");

function countedWithin(total: number): ApiResult<WidgetPayload> {
  return { ok: true, data: { total, window: WINDOW } };
}

const ACTIVITY_WIDGETS = [
  {
    name: "new registrations",
    path: "/api/dashboard/new-registrations",
    render: () => NewRegistrationsWidget(),
    href: () => newRegistrationsHref(WINDOW),
    title: NEW_REGISTRATIONS_TITLE,
    description: NEW_REGISTRATIONS_DESCRIPTION,
  },
  {
    name: "recently updated",
    path: "/api/dashboard/recently-updated",
    render: () => RecentlyUpdatedWidget(),
    href: () => recentlyUpdatedHref(WINDOW),
    title: RECENTLY_UPDATED_TITLE,
    description: RECENTLY_UPDATED_DESCRIPTION,
  },
] as const;

describe.each(ACTIVITY_WIDGETS)("§48's $name widget", (widget) => {
  it("reads its own endpoint, and reads it fresh", async () => {
    api.read.mockResolvedValue(countedWithin(12));

    await renderToStaticMarkup(await widget.render());

    // One endpoint, one aggregate — which is what makes this card's suspense
    // boundary independent of the others'.
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.path).toBe(widget.path);
    expect(api.calls[0]!.init?.tags).toEqual(["dashboard"]);

    /*
      `no-store`, where the total-residents figure is cached, and this assertion
      is the difference. ADR-0004's key does not carry the *day*: a windowed
      figure goes stale with the clock rather than with a write, and no tag
      invalidates the passage of time — so a cached entry would keep serving a
      count, a printed window and a link belonging to a previous day in any
      municipality that happened not to write that week.
    */
    expect(api.calls[0]!.init?.cache).toBe("no-store");
  });

  it("takes no window from the caller", async () => {
    api.read.mockResolvedValue(countedWithin(12));

    await renderToStaticMarkup(await widget.render());

    // The period is the server's and is stated rather than chosen (§48). A
    // query string here would be a figure whose meaning the address decided.
    expect(api.calls[0]!.path).not.toContain("?");
  });

  it("states the window it was answered with, beside the number", async () => {
    api.read.mockResolvedValue(countedWithin(12));

    const markup = await renderToStaticMarkup(await widget.render());

    expect(markup).toContain(new Intl.NumberFormat().format(12));
    // The days the count was taken between, printed on the registry's own
    // calendar — not a sentence about thirty days that nothing holds to the
    // query. Both ends, and the year, so a shared screenshot is unambiguous.
    expect(markup).toContain("Aug 16");
    expect(markup).toContain("Sep 14");
    expect(markup).toContain("2026");
  });

  it("links at the list over that same window", async () => {
    api.read.mockResolvedValue(countedWithin(12));

    const markup = await renderToStaticMarkup(await widget.render());

    // Built from the payload's window rather than from the clock, so a figure
    // counted a moment before midnight cannot link at a different span than it
    // counted (`src/app/api/dashboard/payload.ts`).
    expect(markup).toContain(`href="${widget.href().replaceAll("&", "&amp;")}"`);
  });

  it("shows a refusal in place of the figure", async () => {
    api.read.mockResolvedValue(refused("FORBIDDEN", "You cannot do that"));

    const markup = await renderToStaticMarkup(await widget.render());

    expect(markup).toContain("You cannot do that");
    expect(markup).toContain(CORRELATION_ID);
  });

  it("renders the card's contents and never the card", async () => {
    api.read.mockResolvedValue(countedWithin(12));

    expect(await renderToStaticMarkup(await widget.render())).not.toContain(
      widget.title,
    );
  });

  it("is never presented as a share of the total", async () => {
    api.read.mockResolvedValue(countedWithin(12));

    const markup = await renderToStaticMarkup(await widget.render());

    /*
      The acceptance criterion. A resident registered and then corrected inside
      the window is counted by both figures, so the two do not partition the
      register and neither is a fraction of it — a percentage, a ratio or a bar
      against the total would invite a denominator that does not exist.
    */
    expect(markup).not.toContain("%");
    expect(markup).not.toMatch(/\bof\s+[\d,]+\b/);
    expect(widget.description).not.toContain("%");
  });

  it("names the window on the card, before the figure has resolved", async () => {
    // The heading and the sentence under it are rendered outside both
    // boundaries, so the period is readable while the count is still running —
    // which is what "the window is stated on the widget" means for a card that
    // is still a skeleton.
    expect(widget.description).toContain(`${RECENT_ACTIVITY_DAYS} days`);
  });
});
