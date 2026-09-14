import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DashboardPurokPayload } from "@/app/api/dashboard/payload";
import type { ApiResult } from "@/lib/api/result";
import type { ServerFetchInit } from "@/lib/api/server-fetch";
import type { ApiErrorPayload } from "@/lib/errors/contract";

/**
 * Ticket #123 (PRD §39, §49, §50, §63, §85; ADR-0001, ADR-0004, ADR-0025):
 * §49's population-by-purok widget, as a shape.
 *
 * What is asserted here and nowhere else:
 *
 * 1. **How it reads** — its own endpoint, cached, naming the `dashboard`
 *    section so #113's invalidation reaches it. The tenant prefix and
 *    ADR-0004's scope key are `serverApiFetch`'s own and are proved in
 *    `tests/unit/server-api-fetch.test.ts`.
 * 2. **That the group with no purok recorded is named in words**, and that the
 *    words are the *widget's* rather than the payload's — the endpoint answers
 *    `null`, which is a fact about the column, and a sentence a reader
 *    understands is a decision about vocabulary.
 * 3. **That nothing on the card is a link.** The acceptance criterion, and the
 *    one that would be easiest to undo by copying the distribution beside it:
 *    every other widget on this page renders anchors, and this one must not,
 *    because §50's list has no purok filter to open.
 * 4. **That a refusal is rendered in place**, so an endpoint that answers 403
 *    costs its own card and no other (§63, §85).
 *
 * The *bars* are deliberately not here. A `ResponsiveContainer` measures the
 * DOM before recharts draws anything, so the server renders the chart to an
 * empty wrapper — `tests/unit/chart-primitive.test.tsx` says so about #115's
 * primitive. The palette the chart declares *is* observable in that markup and
 * is asserted below. Whether the aggregate behind the payload folds correctly
 * is SQL and is `tests/integration/dashboard-purok.test.ts`'s.
 */

const api = vi.hoisted(() => ({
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

const {
  PurokPopulationWidget,
  PUROK_POPULATION_TITLE,
  UNRECORDED_PUROK_LABEL,
} = await import("@/app/dashboard/purok-population");
const { PurokPopulationSkeleton } = await import(
  "@/app/dashboard/purok-population-chart"
);

const PUROK_PATH = "/api/dashboard/residents-by-purok";

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

/**
 * A barangay's puroks as the endpoint answers them: largest first, the group
 * with none recorded ordered among them by its own size, and the label a
 * spelling the register holds rather than the fold.
 */
const PUROKS: DashboardPurokPayload = {
  entries: [
    { purok: "purok 3", name: "Purok 3", total: 1234 },
    { purok: "san roque", name: "San Roque", total: 87 },
    { purok: null, name: null, total: 42 },
    { purok: "sitio ilaya", name: "Sitio Ilaya", total: 0 },
  ],
};

function answers(result: ApiResult<unknown>): void {
  api.responses.set(PUROK_PATH, result);
}

function refused(code: ApiErrorPayload["code"], message: string): ApiResult<never> {
  return { ok: false, error: { code, message, correlationId: CORRELATION_ID } };
}

async function render(): Promise<string> {
  return renderToStaticMarkup(await PurokPopulationWidget());
}

beforeEach(() => {
  api.calls.length = 0;
  api.responses.clear();
  answers({ ok: true, data: PUROKS });
});

describe("how the widget reads (ADR-0001, ADR-0004, #113)", () => {
  it("reads its own endpoint and nothing else", async () => {
    await render();

    // One endpoint, one aggregate, one card. It queries no database of its own
    // either, which is what puts the §21.3 permission, the §22.1 scope and the
    // §33 gate on the handler in front of this card too.
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.path).toBe(PUROK_PATH);
  });

  it("names the dashboard section and is cached", async () => {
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

describe("§49's distribution by purok (#123)", () => {
  it("renders one row per purok, in the order the aggregate gave", async () => {
    const markup = await render();

    const positions = ["Purok 3", "San Roque", UNRECORDED_PUROK_LABEL, "Sitio Ilaya"].map(
      (label) => markup.indexOf(`>${label}<`),
    );

    // Every one present…
    expect(positions.every((position) => position >= 0)).toBe(true);
    // …and in the aggregate's own order, which this component does not re-sort.
    // Re-sorting here would be a second opinion about "largest" for the chart
    // and the list to disagree over.
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("labels each bar with a spelling the register holds, not the fold", async () => {
    const markup = await render();

    // `name` and never `purok`: the fold is the grouping key, and a row reading
    // `san roque` would be the grouping rule on screen.
    expect(markup).toContain(">San Roque<");
    expect(markup).not.toContain(">san roque<");
  });

  it("writes each figure beside its purok, grouped for a reader", async () => {
    const markup = await render();

    expect(markup).toContain(new Intl.NumberFormat().format(1234));
    // A purok the register holds but nobody currently lives in is still a row,
    // at zero — this component filters nothing the aggregate returned.
    expect(markup).toContain(">0<");
  });

  it("declares the chart's series against a platform token (ADR-0025, #115)", async () => {
    const markup = await render();

    // The config came from `buildChartConfig`, which is the only producer of
    // the branded reference a `ChartConfig`'s colour requires — so the series
    // resolves to the platform's `--chart-1` and cannot resolve to the
    // municipality's branding. The bars themselves are a browser's to draw.
    expect(markup).toContain("--color-total: var(--chart-1);");
  });

  it("renders the card's contents and never the card", async () => {
    // The `aria-label` names the same figure the card's heading does, which is
    // the list being the chart's accessible equivalent rather than a second
    // section — so the title appears as an attribute and not as a heading.
    expect(await render()).not.toContain(`>${PUROK_POPULATION_TITLE}<`);
  });

  it("shows a refusal in place of the figures", async () => {
    answers(refused("FORBIDDEN", "You cannot do that"));

    const markup = await render();

    expect(markup).toContain("You cannot do that");
    expect(markup).toContain(CORRELATION_ID);
  });

  it("says so plainly when the barangay has nobody, without naming the tenant", async () => {
    answers({ ok: true, data: { entries: [] } });

    const markup = await render();

    // A card showing nothing is indistinguishable from one that failed. Phrased
    // about the reader's own barangay, which is the only scope this endpoint
    // answers — it discloses nothing about the municipality (§15,
    // CODING_STANDARDS 7.2).
    expect(markup).toContain("Your barangay has no residents");
    expect(markup).not.toContain("This municipality");
  });
});

describe("residents with no purok recorded are a stated group (§39; #123)", () => {
  it("names the group in words rather than showing a gap", async () => {
    const markup = await render();

    // The payload says `null`, which is a fact about the column. The sentence
    // is the widget's, and it is what makes the group readable as a figure a
    // captain acts on rather than as a missing label.
    expect(markup).toContain(`>${UNRECORDED_PUROK_LABEL}<`);
    expect(markup).toContain(new Intl.NumberFormat().format(42));
  });

  it("phrases it about the record and not about the resident", async () => {
    // "No purok recorded" is a statement about what the register holds. "No
    // purok" would be a claim about where these people live, which nobody has
    // established and which is often false — §39 makes the field optional
    // precisely because plenty of addresses were simply never asked.
    expect(UNRECORDED_PUROK_LABEL).toBe("No purok recorded");
  });

  it("renders it as a row like any other, not as a warning", async () => {
    const markup = await render();

    // It is not an error state and must not be drawn as one: those residents
    // are as registered as anybody else, and the figure is a fact about the
    // register rather than a warning about it.
    expect(markup).not.toContain("role=\"alert\"");
    expect(markup).not.toContain("destructive");
  });

  it("still names it when it is the only group there is", async () => {
    answers({ ok: true, data: { entries: [{ purok: null, name: null, total: 9 }] } });

    const markup = await render();

    // The data-quality case this widget exists for: a barangay that has
    // recorded no purok at all reads as a figure, not as an empty card.
    expect(markup).toContain(`>${UNRECORDED_PUROK_LABEL}<`);
    expect(markup).not.toContain("Your barangay has no residents");
  });
});

describe("the entries carry no link (§50; #123)", () => {
  it("renders no anchor at all", async () => {
    const markup = await render();

    /*
      The acceptance criterion, and the one most easily undone by copying the
      distribution beside this file: every other widget on the dashboard renders
      an anchor per entry, and this one must not. §50's list has no purok filter
      and this phase adds none, so an address here would either invent a filter
      language for one widget or open a list that ignores the thing clicked —
      and for this reader the list is already narrowed to their barangay.
    */
    expect(markup).not.toContain("<a ");
    expect(markup).not.toContain("href=");
  });

  it("names no resident-list address anywhere in the markup", async () => {
    const markup = await render();

    // Not even as text: a `/residents?...` in the document would be an address
    // a reader could copy, which is the same promise made a worse way.
    expect(markup).not.toContain("/residents");
  });

  it("still reads the figures out beside their labels", async () => {
    const markup = await render();

    // Carrying no link is not carrying no information. The list is the chart's
    // accessible equivalent and the only place the numbers are written, because
    // the value axis is hidden.
    expect(markup).toContain(`aria-label="${PUROK_POPULATION_TITLE}"`);
    expect(markup).toContain(">Purok 3<");
  });
});

describe("the card is the size it will settle at (§77)", () => {
  /**
   * The class list of the element holding the rows, in either half of the card.
   *
   * Read off the rendered markup rather than asserted as a string written here,
   * because what has to match is the *two of them against each other* — a
   * literal would go on passing while both drifted together, which is the one
   * failure this is for.
   */
  function listClasses(markup: string): string | null {
    return markup.match(/class="((?:(?!").)*divide-y(?:(?!").)*)"/)?.[1] ?? null;
  }

  it("lays the fallback's rows out exactly as the settled rows", async () => {
    const settled = listClasses(await render());
    const loading = listClasses(
      renderToStaticMarkup(<PurokPopulationSkeleton rows={4} />),
    );

    /*
      A fallback whose rows are spaced differently from the rows that replace
      them makes the card change height the moment the figures arrive — which is
      the reflow the whole suspense fallback exists to avoid, and which is
      invisible in a unit test that only counts rows. `divide-y` and no `gap` on
      both sides is what keeps a row the same height in each.

      The plot's height is `plotHeight`'s in both halves and is a function, so it
      cannot drift; the list was the half that could.
    */
    expect(settled).not.toBeNull();
    expect(loading).toBe(settled);
    expect(loading).not.toMatch(/\bgap-\d/);
  });

  it("draws one fallback row per row it was asked for", async () => {
    const markup = renderToStaticMarkup(<PurokPopulationSkeleton rows={4} />);

    // Plus the plot's own block above them: the caller guesses how many puroks
    // a barangay has, because unlike §39's and §40's closed sets there is no
    // tuple to read it off.
    expect(markup.match(/data-slot="skeleton"/g)).toHaveLength(4 * 2 + 1);
  });
});
