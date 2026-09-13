import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DashboardAgeGroupsPayload } from "@/app/api/dashboard/payload";
import type { ServerFetchInit } from "@/lib/api/server-fetch";
import type { ApiResult } from "@/lib/api/result";
import type { AgeGroup } from "@/modules/residents/classification";

/**
 * Ticket #117 (PRD §40, §48, §63, §85; ADR-0001, ADR-0004, ADR-0020): §48's
 * age-group figures, as a widget.
 *
 * A sibling of `tests/unit/dashboard-widget.test.tsx` rather than a describe
 * block inside it: the two mock `serverApiFetch` with differently-shaped
 * payloads, and one file mocking a module for two shapes is where the mock
 * stops being a statement about either widget.
 *
 * What is asserted here is what neither the integration suite nor a browser can
 * see: which endpoint this widget reads, that it names the `dashboard` section,
 * that it classifies nothing itself, and that each of §40's three groups is
 * rendered with the address of the list filtered to it. The *counts* are the
 * integration suite's claim (`tests/integration/dashboard-age-groups.test.ts`),
 * and the click is the browser's.
 */

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<DashboardAgeGroupsPayload>>>(),
  calls: [] as { path: string; init: ServerFetchInit | undefined }[],
}));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string, init?: ServerFetchInit) => {
    api.calls.push({ path, init });

    return api.read();
  },
}));

const { AgeGroupsWidget, AGE_GROUPS_FIGURES, AGE_GROUPS_TITLE } = await import(
  "@/app/dashboard/age-groups"
);
const { ageGroupHref } = await import("@/app/dashboard/metric-links");
const { AGE_GROUPS } = await import("@/modules/residents/classification");
const { AGE_GROUP_PLURAL_LABELS } = await import("@/app/residents/labels");

const CORRELATION_ID = "9f1b2c33-8a44-4d55-9e66-0a1b2c3d4e5f";

/** Three counts no two of which are equal, so a mixed-up group fails. */
const COUNTS: Readonly<Record<AgeGroup, number>> = {
  MINOR: 1234,
  ADULT: 56,
  SENIOR: 7,
};

function counted(
  counts: Readonly<Record<AgeGroup, number>>,
): ApiResult<DashboardAgeGroupsPayload> {
  return { ok: true, data: { counts } };
}

async function renderWidget(): Promise<string> {
  return renderToStaticMarkup(await AgeGroupsWidget());
}

/** The `href` as it arrives in markup, with its parameter separators escaped. */
const asAttribute = (href: string) => `href="${href.replaceAll("&", "&amp;")}"`;

beforeEach(() => {
  api.calls.length = 0;
  api.read.mockReset();
});

describe("the age-groups widget's read", () => {
  it("reads one endpoint for all three figures", async () => {
    api.read.mockResolvedValue(counted(COUNTS));

    await renderWidget();

    /*
      One read, not three. The three groups are one partition of one row set
      counted against one basis, which is what makes them sum to the total
      beside them — three endpoints would be three snapshots and three
      separately-resolved sets of thresholds (#117, `../../src/app/api/dashboard/payload.ts`).
    */
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.path).toBe("/api/dashboard/age-groups");
  });

  it("names the dashboard section, so a threshold change reaches it", async () => {
    api.read.mockResolvedValue(counted(COUNTS));

    await renderWidget();

    // `/api/settings/thresholds` revalidates `dashboard` when it writes §40's
    // numbers, which is what makes "changing a threshold changes the figures on
    // the next read" true of the cached page and not only of the endpoint.
    expect(api.calls[0]!.init?.tags).toEqual(["dashboard"]);
  });

  it("is cached rather than re-queried on every render", async () => {
    api.read.mockResolvedValue(counted(COUNTS));

    await renderWidget();

    expect(api.calls[0]!.init?.cache).toBeUndefined();
  });
});

describe("what the widget renders", () => {
  it("shows each of §40's groups, linked at the list filtered to it", async () => {
    api.read.mockResolvedValue(counted(COUNTS));

    const markup = await renderWidget();

    for (const ageGroup of AGE_GROUPS) {
      expect(markup, ageGroup).toContain(AGE_GROUP_PLURAL_LABELS[ageGroup]);
      expect(markup, ageGroup).toContain(
        new Intl.NumberFormat().format(COUNTS[ageGroup]),
      );
      expect(markup, ageGroup).toContain(asAttribute(ageGroupHref(ageGroup)));
    }
  });

  it("renders the groups youngest first, as §40 declares them", async () => {
    api.read.mockResolvedValue(counted(COUNTS));

    const markup = await renderWidget();
    const positions = AGE_GROUPS.map((ageGroup) =>
      markup.indexOf(AGE_GROUP_PLURAL_LABELS[ageGroup]),
    );

    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(positions).not.toContain(-1);
    expect(AGE_GROUPS_FIGURES).toBe(AGE_GROUPS.length);
  });

  it("shows a group nobody falls into as a figure rather than omitting it", async () => {
    // An empty group is a fact about the municipality — and it is what the
    // adult row is under an overlapping pair of thresholds. A card that dropped
    // the row would make three figures that sum to the total look like two that
    // do not.
    api.read.mockResolvedValue(counted({ MINOR: 0, ADULT: 0, SENIOR: 0 }));

    const markup = await renderWidget();

    for (const ageGroup of AGE_GROUPS) {
      expect(markup, ageGroup).toContain(AGE_GROUP_PLURAL_LABELS[ageGroup]);
    }

    expect(markup.match(/>0</g)).toHaveLength(AGE_GROUPS.length);
  });

  it("classifies nothing and names no date of birth", async () => {
    api.read.mockResolvedValue(counted(COUNTS));

    // The whole of §40's arithmetic is the aggregate's, compiled into SQL from
    // `birthDateRangeForAgeGroup`. A boundary date reaching the markup would
    // mean a second reading of the rule existed on the client side of the
    // seam (ADR-0020).
    expect(await renderWidget()).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("shows a refusal in place of the figures, and nothing else", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "FORBIDDEN",
        message: "You cannot do that",
        correlationId: CORRELATION_ID,
      },
    });

    const markup = await renderWidget();

    expect(markup).toContain("You cannot do that");
    expect(markup).toContain(CORRELATION_ID);
    expect(markup).not.toContain(AGE_GROUP_PLURAL_LABELS.SENIOR);
  });

  it("renders the card's contents and never the card", async () => {
    api.read.mockResolvedValue(counted(COUNTS));

    expect(await renderWidget()).not.toContain(AGE_GROUPS_TITLE);
  });
});
