import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DashboardCountPayload,
  DashboardDistributionPayload,
} from "@/app/api/dashboard/payload";
import type { ApiResult } from "@/lib/api/result";
import type { ServerFetchInit } from "@/lib/api/server-fetch";
import type { ApiErrorPayload } from "@/lib/errors/contract";

/**
 * Ticket #118 (PRD §47, §48, §50, §52, §55, §63, §85; ADR-0001, ADR-0004,
 * ADR-0025): §48's two barangay widgets, as shapes.
 *
 * A file beside `tests/unit/dashboard-widget.test.tsx` rather than more of it,
 * because these two widgets read two *different* endpoints and the single
 * `serverApiFetch` stub there answers the same value to every path. Here the
 * stub answers by path, which is also what lets the "reads its own endpoint and
 * nothing else" claim be made about each of them.
 *
 * What is asserted here and nowhere else:
 *
 * 1. **How each widget reads** — its own path, cached, naming the `dashboard`
 *    section so #113's invalidation reaches it. The tenant prefix and
 *    ADR-0004's scope key are `serverApiFetch`'s own and are proved in
 *    `tests/unit/server-api-fetch.test.ts`.
 * 2. **That every entry of the distribution is rendered as a link**, including
 *    the ones at zero, and that the address is the pure mapping module's — the
 *    acceptance criterion that a figure and the list it opens agree.
 * 3. **That the coverage figure links nowhere**, which is a decision about
 *    §21.3 rather than an omission (`./active-barangays.tsx` argues it).
 * 4. **That a refusal is rendered in place**, so an endpoint that answers 403
 *    costs its own card and no other (§63, §85).
 *
 * The *bars* are deliberately not here. A `ResponsiveContainer` measures the
 * DOM before recharts draws anything, so the server renders the chart to an
 * empty wrapper — `tests/unit/chart-primitive.test.tsx` says so about #115's
 * primitive, and it is why the links are markup beside the chart rather than
 * anchors inside its SVG. The palette the chart declares *is* observable in
 * that markup, and is asserted below.
 */

const api = vi.hoisted(() => ({
  /** What each path answers with, keyed by the path the widget asks for. */
  responses: new Map<string, ApiResult<unknown>>(),
  calls: [] as { path: string; init: ServerFetchInit | undefined }[],
}));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: async (path: string, init?: ServerFetchInit) => {
    api.calls.push({ path, init });

    const response = api.responses.get(path);

    if (response === undefined) {
      throw new Error(`no stubbed response for ${path}`);
    }

    return response;
  },
}));

const { ActiveBarangaysWidget, ACTIVE_BARANGAYS_TITLE } = await import(
  "@/app/dashboard/active-barangays"
);
const { BarangayPopulationWidget, BARANGAY_POPULATION_TITLE } = await import(
  "@/app/dashboard/barangay-population"
);
const { barangayResidentsHref } = await import("@/app/dashboard/metric-links");

const ACTIVE_BARANGAYS_PATH = "/api/dashboard/active-barangays";
const POPULATION_PATH = "/api/dashboard/residents-by-barangay";

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const BARANGAY_ONE = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";
const POBLACION = "0192f0e1-4c2a-7f3b-8a11-0000000000b2";
const SAN_ISIDRO = "0192f0e1-4c2a-7f3b-8a11-0000000000b3";

/**
 * A distribution as the endpoint answers it: largest first, and with the
 * barangay that has registered nobody still on it.
 */
const DISTRIBUTION: DashboardDistributionPayload = {
  entries: [
    { barangayId: POBLACION, name: "Poblacion", total: 1234 },
    { barangayId: BARANGAY_ONE, name: "Barangay 1", total: 12 },
    { barangayId: SAN_ISIDRO, name: "San Isidro", total: 0 },
  ],
};

function answers(path: string, result: ApiResult<unknown>): void {
  api.responses.set(path, result);
}

function counted(total: number): ApiResult<DashboardCountPayload> {
  return { ok: true, data: { total } };
}

function refused(
  code: ApiErrorPayload["code"],
  message: string,
): ApiResult<never> {
  return { ok: false, error: { code, message, correlationId: CORRELATION_ID } };
}

/** The `href` as it arrives in markup, where `&` is escaped as an attribute. */
function asAttribute(href: string): string {
  return href.replaceAll("&", "&amp;");
}

async function renderCoverage(): Promise<string> {
  return renderToStaticMarkup(await ActiveBarangaysWidget());
}

async function renderPopulation(): Promise<string> {
  return renderToStaticMarkup(await BarangayPopulationWidget());
}

beforeEach(() => {
  api.calls.length = 0;
  api.responses.clear();
  answers(ACTIVE_BARANGAYS_PATH, counted(38));
  answers(POPULATION_PATH, { ok: true, data: DISTRIBUTION });
});

describe("how each widget reads (ADR-0001, ADR-0004, #113)", () => {
  it.each([
    ["the coverage figure", renderCoverage, ACTIVE_BARANGAYS_PATH],
    ["the distribution", renderPopulation, POPULATION_PATH],
  ])("%s reads its own endpoint and nothing else", async (_name, render, path) => {
    await render();

    // One endpoint, one aggregate, one card. A widget that read a combined
    // figures endpoint would make the slowest metric the page's latency and
    // the first failing one the page's error.
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.path).toBe(path);
  });

  it.each([
    ["the coverage figure", renderCoverage],
    ["the distribution", renderPopulation],
  ])("%s names the dashboard section and is cached", async (_name, render) => {
    await render();

    // The section, not a tenant-prefixed tag: `serverApiFetch` turns these into
    // `t:<municipalityId>:dashboard` itself, so a tag naming another
    // municipality is not something this call site can spell (ADR-0004,
    // CODING_STANDARDS 1.2).
    expect(api.calls[0]!.init?.tags).toEqual(["dashboard"]);
    // `no-store` would make #113's invalidation pointless.
    expect(api.calls[0]!.init?.cache).toBeUndefined();
  });
});

describe("§48's coverage figure (#118)", () => {
  it("shows the number of active barangays", async () => {
    expect(await renderCoverage()).toContain(new Intl.NumberFormat().format(38));
  });

  it("links nowhere, because §21.3 gives its reader no roster to open", async () => {
    // `org:barangay:read` is held by neither employee role, and both hold the
    // `org:report:read` this page requires — so a link at `/settings/barangays`
    // would be a link at a refusal. Not an omission: `./active-barangays.tsx`
    // and `WidgetFigure` both argue it.
    expect(await renderCoverage()).not.toContain("<a");
  });

  it("renders the card's contents and never the card", async () => {
    expect(await renderCoverage()).not.toContain(ACTIVE_BARANGAYS_TITLE);
  });

  it("shows a refusal in place of the figure", async () => {
    answers(ACTIVE_BARANGAYS_PATH, refused("FORBIDDEN", "You cannot do that"));

    const markup = await renderCoverage();

    expect(markup).toContain("You cannot do that");
    expect(markup).toContain(CORRELATION_ID);
  });
});

describe("§48's distribution (#118)", () => {
  it("renders one entry per barangay, in the order the aggregate gave", async () => {
    const markup = await renderPopulation();

    const positions = DISTRIBUTION.entries.map((entry) =>
      markup.indexOf(`>${entry.name}<`),
    );

    // Every one present…
    expect(positions.every((position) => position >= 0)).toBe(true);
    // …and largest first, which is the order the repository imposed and this
    // component does not re-sort. Re-sorting here would be a second opinion
    // about "largest" for the chart and the list to disagree over.
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("keeps the barangay that has registered nobody, at zero", async () => {
    const markup = await renderPopulation();

    // The acceptance criterion, and the whole reason the aggregate is a LEFT
    // JOIN: a unit reporting nothing is the entry a consolidator is looking
    // for, and a missing row reads as a unit that does not exist.
    expect(markup).toContain(">San Isidro<");
    expect(markup).toContain(asAttribute(barangayResidentsHref(SAN_ISIDRO)));
  });

  it("links every entry at §50's list filtered to that barangay", async () => {
    const markup = await renderPopulation();

    for (const entry of DISTRIBUTION.entries) {
      // Computed by the pure mapping module out of §50's own contract, so the
      // rows an entry opens are the rows it counted
      // (`tests/unit/dashboard-metric-links.test.ts` proves that half).
      expect(markup, entry.name).toContain(
        `href="${asAttribute(barangayResidentsHref(entry.barangayId))}"`,
      );
    }
  });

  it("writes each entry's figure beside it, grouped for a reader", async () => {
    const markup = await renderPopulation();

    expect(markup).toContain(new Intl.NumberFormat().format(1234));
    expect(markup).toContain(">0<");
  });

  it("declares the chart's series against a platform token (ADR-0025, #115)", async () => {
    const markup = await renderPopulation();

    // The config came from `buildChartConfig`, which is the only producer of
    // the branded reference a `ChartConfig`'s colour requires — so the series
    // resolves to the platform's `--chart-1` and cannot resolve to the
    // municipality's branding. The bars themselves are a browser's to draw.
    expect(markup).toContain("--color-total: var(--chart-1);");
  });

  it("says so plainly when the answer is empty, without naming the tenant", async () => {
    answers(POPULATION_PATH, { ok: true, data: { entries: [] } });

    const markup = await renderPopulation();

    // A card showing nothing is indistinguishable from one that failed. Phrased
    // about what is *in view* rather than about the municipality, because the
    // aggregate is scope-shaped: a reader whose scope reaches no barangay row
    // must not be told anything about the tenant (§15, CODING_STANDARDS 7.2).
    expect(markup).toContain("No barangays are in view");
    expect(markup).not.toContain("This municipality");
  });

  it("renders the card's contents and never the card", async () => {
    // The `aria-label` names the same figure the card's heading does, which is
    // the list being the chart's accessible equivalent rather than a second
    // section — so the title appears as an attribute and not as a heading.
    expect(await renderPopulation()).not.toContain(`>${BARANGAY_POPULATION_TITLE}<`);
  });

  it("shows a refusal in place of the chart, and draws nothing", async () => {
    answers(POPULATION_PATH, refused("FORBIDDEN", "You cannot do that"));

    const markup = await renderPopulation();

    expect(markup).toContain("You cannot do that");
    expect(markup).toContain(CORRELATION_ID);
    expect(markup).not.toContain("data-chart");
  });
});
