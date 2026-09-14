import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DashboardAgeGroupsPayload,
  DashboardCivilStatusPayload,
  DashboardSexPayload,
} from "@/app/api/dashboard/payload";
import {
  AGE_GROUP_PLURAL_LABELS,
  CIVIL_STATUS_LABELS,
  SEX_LABELS,
} from "@/app/residents/labels";
import type { ApiResult } from "@/lib/api/result";
import type { ServerFetchInit } from "@/lib/api/server-fetch";
import type { ApiErrorPayload } from "@/lib/errors/contract";
import { AGE_GROUPS } from "@/modules/residents/classification";
import { CIVIL_STATUSES, RESIDENT_SEXES } from "@/modules/residents/contract";

/**
 * Ticket #119 (PRD §39, §40, §48, §49, §50, §52, §85; ADR-0001, ADR-0004,
 * ADR-0025): §49's three distributions, as shapes.
 *
 * A file beside `tests/unit/dashboard-barangay-widgets.test.tsx` and shaped the
 * same way, because the three widgets read three *different* endpoints and the
 * stub has to answer by path — which is also what lets the "reads its own
 * endpoint and nothing else" claim be made about each of them.
 *
 * What is asserted here and nowhere else:
 *
 * 1. **Every declared value is drawn, at zero when nobody holds it.** The
 *    acceptance criterion, and the one a database cannot make on its own: the
 *    integration suite can show the *payload* carries every key, and this shows
 *    the widget renders every key as a labelled, linked row even when the
 *    payload's count is `0`. A seeded municipality holds somebody in most
 *    values, so the fixtures below deliberately zero several.
 * 2. **The order is the domain's tuple**, not largest-first — §40's groups are
 *    ordinal and the age chart must read in the same order as the age *cards*
 *    beside it.
 * 3. **The age-group chart reads §48's own endpoint** rather than one of its
 *    own, which is what makes it the same aggregate as the cards.
 * 4. **Each segment is an anchor at the pure mapping module's address**,
 *    including a segment at zero.
 * 5. **A refusal is rendered in place**, so an endpoint that answers 403 costs
 *    its own card and no other (§63, §85).
 *
 * The *bars* are deliberately not here, for the reason ticket 118's file gives: a
 * `ResponsiveContainer` measures the DOM before recharts draws anything, so the
 * server renders the chart to an empty wrapper. The palette that wrapper
 * declares *is* in the markup, and is asserted below.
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

const {
  AgeGroupDistributionWidget,
  CivilStatusDistributionWidget,
  SexDistributionWidget,
} = await import("@/app/dashboard/distributions");
const { ageGroupHref, civilStatusResidentsHref, sexResidentsHref } = await import(
  "@/app/dashboard/metric-links"
);

const AGE_GROUPS_PATH = "/api/dashboard/age-groups";
const SEX_PATH = "/api/dashboard/residents-by-sex";
const CIVIL_STATUS_PATH = "/api/dashboard/residents-by-civil-status";

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

/** §40's three groups, with one of them empty. */
const AGE_GROUP_COUNTS: DashboardAgeGroupsPayload = {
  counts: { MINOR: 412, ADULT: 1830, SENIOR: 0 },
};

/** §39's two values, with one of them empty. */
const SEX_COUNTS: DashboardSexPayload = {
  counts: { MALE: 1121, FEMALE: 0 },
};

/**
 * §39's six instruments, with four of them empty — the ordinary shape of a
 * small municipality, and the one a chart drawn from a `GROUP BY`'s rows would
 * render as two bars.
 */
const CIVIL_STATUS_COUNTS: DashboardCivilStatusPayload = {
  counts: {
    SINGLE: 900,
    MARRIED: 1342,
    WIDOWED: 0,
    SEPARATED: 0,
    ANNULLED: 0,
    DIVORCED: 0,
  },
};

function answers(path: string, result: ApiResult<unknown>): void {
  api.responses.set(path, result);
}

function refused(code: ApiErrorPayload["code"], message: string): ApiResult<never> {
  return { ok: false, error: { code, message, correlationId: CORRELATION_ID } };
}

/** The `href` as it arrives in markup, where `&` is escaped as an attribute. */
function asAttribute(href: string): string {
  return href.replaceAll("&", "&amp;");
}

const renderAgeGroups = async () =>
  renderToStaticMarkup(await AgeGroupDistributionWidget());
const renderSex = async () => renderToStaticMarkup(await SexDistributionWidget());
const renderCivilStatus = async () =>
  renderToStaticMarkup(await CivilStatusDistributionWidget());

beforeEach(() => {
  api.calls.length = 0;
  api.responses.clear();
  answers(AGE_GROUPS_PATH, { ok: true, data: AGE_GROUP_COUNTS });
  answers(SEX_PATH, { ok: true, data: SEX_COUNTS });
  answers(CIVIL_STATUS_PATH, { ok: true, data: CIVIL_STATUS_COUNTS });
});

describe("how each distribution reads (ADR-0001, ADR-0004, #113)", () => {
  it.each([
    ["the age groups", renderAgeGroups, AGE_GROUPS_PATH],
    ["the sexes", renderSex, SEX_PATH],
    ["the civil statuses", renderCivilStatus, CIVIL_STATUS_PATH],
  ])("%s reads its own endpoint and nothing else", async (_name, render, path) => {
    await render();

    // One endpoint, one aggregate, one card. A widget that read a combined
    // "demographics" endpoint would make the slowest distribution the page's
    // latency and the first failing one the page's error.
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.path).toBe(path);
  });

  it.each([
    ["the age groups", renderAgeGroups],
    ["the sexes", renderSex],
    ["the civil statuses", renderCivilStatus],
  ])("%s names the dashboard section and is cached", async (_name, render) => {
    await render();

    // The section, not a tenant-prefixed tag: `serverApiFetch` turns these into
    // `t:<municipalityId>:dashboard` itself (ADR-0004, CODING_STANDARDS 1.2).
    expect(api.calls[0]!.init?.tags).toEqual(["dashboard"]);
    // `no-store` would make #113's invalidation pointless.
    expect(api.calls[0]!.init?.cache).toBeUndefined();
  });

  it.each([
    ["the age groups", renderAgeGroups],
    ["the sexes", renderSex],
    ["the civil statuses", renderCivilStatus],
  ])("%s shows a refusal in place of the chart", async (_name, render) => {
    for (const path of [AGE_GROUPS_PATH, SEX_PATH, CIVIL_STATUS_PATH]) {
      answers(path, refused("FORBIDDEN", "You cannot do that"));
    }

    const markup = await render();

    expect(markup).toContain("You cannot do that");
    expect(markup).toContain(CORRELATION_ID);
  });
});

describe("the age-group chart is §48's own aggregate (#117, #119)", () => {
  it("reads the endpoint the age-group cards read, and no endpoint of its own", async () => {
    await renderAgeGroups();

    /*
      The ticket's load-bearing claim: §48 asks for the counts, §49 asks for the
      chart, and they cannot drift apart because there is one query behind both.
      A second endpoint answering "the same three numbers, for a chart" would be
      a second statement, a second resolution of §40's basis and — across
      midnight or a threshold change — a second answer.
    */
    expect(api.calls.map(({ path }) => path)).toEqual([AGE_GROUPS_PATH]);
  });

  it("draws the groups in §40's own order rather than largest first", async () => {
    const markup = await renderAgeGroups();

    // Ordinal, so the order is the domain's: minors, adults, senior citizens.
    // Largest-first — which is right for ticket 118's barangay roster, where there
    // is no domain order — would put a reader's eye somewhere different on
    // every municipality and would make this chart disagree with the cards.
    const positions = AGE_GROUPS.map((group) =>
      markup.indexOf(`>${AGE_GROUP_PLURAL_LABELS[group]}<`),
    );

    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // The empty group is last here and the largest is in the middle, so a
    // widget that sorted by size would fail the assertion above.
    expect(AGE_GROUP_COUNTS.counts.SENIOR).toBe(0);
  });
});

/**
 * The claim each distribution makes about its own value set, stated once and
 * asserted against all three.
 *
 * Generic over the value set rather than a `describe.each` over a tuple of
 * them, for `tests/unit/dashboard-metric-links.test.ts`'s reason: each address
 * writer takes its own value type, and a union of the three would need a cast
 * in the one place the types are the claim.
 */
function describeDistribution<Value extends string>(
  name: string,
  values: readonly Value[],
  labels: Readonly<Record<Value, string>>,
  href: (value: Value) => string,
  counts: Readonly<Record<Value, number>>,
  render: () => Promise<string>,
): void {
  describe(`§49's population by ${name} (#119)`, () => {
    it("draws every declared value, including the ones nobody holds", async () => {
      const markup = await render();

      /*
        The acceptance criterion, and the whole reason the widget walks the
        domain's tuple rather than the payload's keys. A value simply missing
        from a chart cannot tell *nobody here is widowed* from *nobody recorded
        it*; a row at zero says the first and links at the empty list that
        proves it.
      */
      for (const value of values) {
        expect(markup, value).toContain(`>${labels[value]}<`);
      }
    });

    it("renders the values in the domain's own order", async () => {
      const markup = await render();
      const positions = values.map((value) => markup.indexOf(`>${labels[value]}<`));

      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    });

    it("links every value at §50's list filtered to it", async () => {
      const markup = await render();

      for (const value of values) {
        // Computed by the pure mapping module out of §50's own contract, so the
        // rows a segment opens are the rows it counted
        // (`tests/unit/dashboard-metric-links.test.ts` proves that half).
        expect(markup, value).toContain(`href="${asAttribute(href(value))}"`);
      }
    });

    it("links a value at zero too, because the empty list is what proves it", async () => {
      const empty = values.filter((value) => counts[value] === 0);
      const markup = await render();

      // The fixture has to contain one, or this file is asserting nothing.
      expect(empty.length).toBeGreaterThan(0);

      for (const value of empty) {
        expect(markup, value).toContain(`href="${asAttribute(href(value))}"`);
      }

      expect(markup).toContain(">0<");
    });

    it("writes each figure beside its label, grouped for a reader", async () => {
      const markup = await render();

      for (const value of values) {
        expect(markup, value).toContain(
          `>${new Intl.NumberFormat().format(counts[value])}<`,
        );
      }
    });

    it("renders the card's contents and never the card", async () => {
      // The heading and the sentence under it are the slot's
      // (`src/app/dashboard/widget-frame.tsx`), so the three states of a widget
      // cannot disagree about what the card is called.
      expect(await render()).not.toContain("<h3");
    });

    it("colours its bars from the platform's palette and never a tenant's", async () => {
      // ADR-0025: `ChartStyle` writes the built config into a `<style>`, and
      // the only colour a built config can carry is a `var(--chart-N)` the
      // builder minted. A branding value reaching a chart would show up here.
      const markup = await render();

      // Every custom property the `<style>` element declares, and what it was
      // set to. A branding value reaching a chart would be one of these values
      // and would not be a `var(--chart-N)`.
      const declared = [...markup.matchAll(/--color-[\w-]+:\s*([^;}]+)/g)].map(
        (match) => match[1]!.trim(),
      );

      expect(declared).not.toHaveLength(0);
      expect(declared.every((value) => /^var\(--chart-\d\)$/.test(value))).toBe(true);
    });
  });
}

describeDistribution(
  "age group",
  AGE_GROUPS,
  AGE_GROUP_PLURAL_LABELS,
  ageGroupHref,
  AGE_GROUP_COUNTS.counts,
  renderAgeGroups,
);

describeDistribution(
  "sex",
  RESIDENT_SEXES,
  SEX_LABELS,
  sexResidentsHref,
  SEX_COUNTS.counts,
  renderSex,
);

describeDistribution(
  "civil status",
  CIVIL_STATUSES,
  CIVIL_STATUS_LABELS,
  civilStatusResidentsHref,
  CIVIL_STATUS_COUNTS.counts,
  renderCivilStatus,
);
