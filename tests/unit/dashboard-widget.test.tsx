import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DashboardCountPayload } from "@/app/api/dashboard/payload";
import type { ServerFetchInit } from "@/lib/api/server-fetch";
import type { ApiResult } from "@/lib/api/result";
import type { ApiErrorPayload } from "@/lib/errors/contract";

/**
 * Ticket #116 (PRD §48, §63, §77, §85; ADR-0001, ADR-0004): a widget, as a
 * shape.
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
 */

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<DashboardCountPayload>>>(),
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
const { DashboardWidget } = await import("@/app/dashboard/widget");
const { WidgetErrorBoundary } = await import("@/app/dashboard/widget-boundary");
const { totalResidentsHref } = await import("@/app/dashboard/metric-links");

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

function counted(total: number): ApiResult<DashboardCountPayload> {
  return { ok: true, data: { total } };
}

function refused(
  code: ApiErrorPayload["code"],
  message: string,
): ApiResult<DashboardCountPayload> {
  return { ok: false, error: { code, message, correlationId: CORRELATION_ID } };
}

async function renderWidget(): Promise<string> {
  return renderToStaticMarkup(await TotalResidentsWidget());
}

beforeEach(() => {
  api.calls.length = 0;
  api.read.mockReset();
});

describe("the total-residents widget's read", () => {
  it("reads its own endpoint and nothing else", async () => {
    api.read.mockResolvedValue(counted(7));

    await renderWidget();

    // One endpoint, one aggregate. A widget that read a combined figures
    // endpoint would make the slowest metric the page's latency.
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.path).toBe("/api/dashboard/total-residents");
  });

  it("names the dashboard section, so a resident write reaches it (#113)", async () => {
    api.read.mockResolvedValue(counted(7));

    await renderWidget();

    // The section, not a tenant-prefixed tag: `serverApiFetch` turns these into
    // `t:<municipalityId>:dashboard` itself, so a tag naming another
    // municipality is not something this call site can spell (ADR-0004,
    // CODING_STANDARDS 1.2).
    expect(api.calls[0]!.init?.tags).toEqual(["dashboard"]);
  });

  it("is cached rather than re-queried on every render", async () => {
    api.read.mockResolvedValue(counted(7));

    await renderWidget();

    // `no-store` here would make nine widgets nine queries per page load and
    // would make #113's invalidation pointless. The entry is safe to keep
    // because ADR-0004's key is the verified scope key — see the widget's own
    // docstring for why the capability's state does not need to be in it.
    expect(api.calls[0]!.init?.cache).toBeUndefined();
  });
});

describe("what the widget renders", () => {
  it("shows the figure, linked at the records it counted", async () => {
    api.read.mockResolvedValue(counted(1234));

    const markup = await renderWidget();

    // Grouped for a reader, as §48's own example reads it — a presentation
    // decision, and not the payload's.
    expect(markup).toContain(new Intl.NumberFormat().format(1234));
    // Escaped as an attribute value, which is how the ampersands between the
    // list's parameters arrive in markup.
    expect(markup).toContain(`href="${totalResidentsHref().replaceAll("&", "&amp;")}"`);
  });

  it("shows a refusal in place of the figure, and nothing else", async () => {
    api.read.mockResolvedValue(refused("FORBIDDEN", "You cannot do that"));

    const markup = await renderWidget();

    expect(markup).toContain("You cannot do that");
    expect(markup).toContain(CORRELATION_ID);
  });

  it("renders the card's contents and never the card", async () => {
    api.read.mockResolvedValue(counted(7));

    // The frame is `DashboardWidget`'s, rendered once outside both boundaries.
    // A widget that carried its own copy of the heading would be a second
    // spelling for the loading, resolved and failed states to disagree over.
    expect(await renderWidget()).not.toContain(TOTAL_RESIDENTS_TITLE);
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
