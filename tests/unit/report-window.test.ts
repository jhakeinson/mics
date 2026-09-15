import { describe, expect, it } from "vitest";

import { RECENT_ACTIVITY_DAYS } from "@/modules/dashboard/recent-activity";
import { calendarDaysBefore, calendarDaysBetween } from "@/modules/residents/calendar";
import { reportQuery } from "@/modules/reports/query-contract";
import {
  MAX_REPORT_WINDOW_DAYS,
  reportWindowDays,
  reportWindowQuery,
  reportWindowRequest,
  resolveReportWindow,
} from "@/modules/reports/window";

/**
 * #130's parameter contract, and the one decision in it worth a suite of its
 * own: **this parser refuses where every other one on the platform forgives.**
 *
 * `residentListQuery` and `reportQuery` are total — every field carries a
 * `.catch` and so does the object — because a forgiving filter widens a list
 * the reader can see and nothing they read is false. A report *window* is
 * different in kind: a quietly substituted period answers a different question
 * under the heading the reader supplied, and the figure goes into places the
 * platform cannot correct. So this file asserts both halves — that the ordering
 * it shares with `reportQuery` is still forgiven, and that the window is not.
 */

const ORDERING = { sort: "total", direction: "desc" } as const;

describe("the window is rejected rather than quietly widened", () => {
  it("refuses a malformed day", () => {
    expect(() =>
      reportWindowQuery.parse({ from: "2026-13-01", to: "2026-03-31" }),
    ).toThrow();
  });

  it("refuses a day that does not exist", () => {
    // `z.iso.date()` checks the day and not only the shape, which is what keeps
    // an impossible date from reaching `calendarDayStart` as an invalid `Date`.
    expect(() =>
      reportWindowQuery.parse({ from: "2026-02-30", to: "2026-03-31" }),
    ).toThrow();
  });

  it.each([
    ["only a first day", { from: "2026-01-01" }],
    ["only a last day", { to: "2026-01-31" }],
  ])("refuses a half-open window: %s", (_name, window) => {
    // §48's own argument for naming both ends: "everything since `from`" drifts
    // the moment it is shared, so a colleague reading it tomorrow reads a
    // different span under a figure that counted this one.
    expect(() => reportWindowQuery.parse(window)).toThrow();
  });

  it("refuses a backwards window rather than answering with no rows", () => {
    // An empty report is a *statement* — nobody was registered then — and a
    // transposed pair of dates must not be allowed to make it.
    expect(() =>
      reportWindowQuery.parse({ from: "2026-03-31", to: "2026-01-01" }),
    ).toThrow();
  });

  it(`refuses a window wider than ${MAX_REPORT_WINDOW_DAYS} days`, () => {
    const to = "2026-12-31";
    const from = calendarDaysBefore(to, MAX_REPORT_WINDOW_DAYS);

    expect(calendarDaysBetween(from, to)).toBe(MAX_REPORT_WINDOW_DAYS + 1);
    expect(() => reportWindowQuery.parse({ from, to })).toThrow();
  });

  it(`accepts a window of exactly ${MAX_REPORT_WINDOW_DAYS} days`, () => {
    const to = "2026-12-31";
    const from = calendarDaysBefore(to, MAX_REPORT_WINDOW_DAYS - 1);

    expect(reportWindowQuery.parse({ from, to })).toMatchObject({ from, to });
  });

  it("accepts a single day, both ends inclusive", () => {
    const day = "2026-06-15";

    expect(reportWindowDays(resolveReportWindow(reportWindowQuery.parse({ from: day, to: day })))).toBe(1);
  });
});

describe("what it still forgives", () => {
  it("keeps the ordering per-field forgiving, exactly as `reportQuery` is", () => {
    // The ordering group is imported from `query-contract` rather than
    // restated, so this is the same `.catch` the core reports get: a nonsense
    // sort re-orders rows that are all on the screen, which is a harmless
    // widening and not a different question.
    const parsed = reportWindowQuery.parse({ sort: "nonsense", direction: "asc" });

    expect(parsed).toMatchObject({ sort: "total", direction: "asc" });
    expect(reportQuery.parse({ sort: "nonsense", direction: "asc" })).toMatchObject({
      sort: parsed.sort,
      direction: parsed.direction,
    });
  });

  it("drops a parameter naming a tenant, which therefore takes no part", () => {
    const parsed = reportWindowQuery.parse({
      municipalityId: "f0c3f2e0-0000-4000-8000-000000000000",
      barangayId: "f0c3f2e0-0000-4000-8000-000000000001",
    });

    expect(parsed).not.toHaveProperty("municipalityId");
    expect(parsed).not.toHaveProperty("barangayId");
  });

  it("accepts an address with no window at all", () => {
    expect(() => reportWindowQuery.parse({})).not.toThrow();
  });
});

describe("the window a report is actually run over", () => {
  it("is §48's thirty days when the address carries none", () => {
    const today = "2026-09-16";
    const window = resolveReportWindow(reportWindowQuery.parse({}), today);

    expect(window.to).toBe(today);
    expect(reportWindowDays(window)).toBe(RECENT_ACTIVITY_DAYS);
  });

  it("can never default to a window it would itself have refused", () => {
    // The default is `RECENT_ACTIVITY_DAYS` wide by construction, so this is a
    // guard against somebody raising that constant past the ceiling.
    expect(RECENT_ACTIVITY_DAYS).toBeLessThanOrEqual(MAX_REPORT_WINDOW_DAYS);
  });

  it("is the reader's window when the address carries one", () => {
    const window = resolveReportWindow(
      reportWindowQuery.parse({ from: "2026-01-01", to: "2026-03-31" }),
      "2026-09-16",
    );

    expect(window).toEqual({ from: "2026-01-01", to: "2026-03-31" });
  });
});

describe("the page's half of the same refusal", () => {
  it("is the same schema read without throwing", () => {
    // One contract, two shapes of answer. A page has somewhere to *put* a
    // refusal; a route handler has §85's envelope. Neither has a laxer parse.
    expect(reportWindowRequest({ from: "2026-01-01", to: "2026-03-31" })).toEqual({
      ok: true,
      query: { ...ORDERING, from: "2026-01-01", to: "2026-03-31" },
    });
  });

  it("names the field the reader has to correct, and never nothing", () => {
    const refusal = reportWindowRequest({ from: "2026-13-01", to: "2026-03-31" });

    expect(refusal.ok).toBe(false);
    expect(refusal.ok === false && refusal.invalid).toEqual(["from"]);
  });

  it("names a field for every refusal it makes", () => {
    for (const params of [
      { from: "2026-01-01" },
      { to: "2026-01-31" },
      { from: "2026-03-31", to: "2026-01-01" },
      { from: "2020-01-01", to: "2026-01-01" },
      { from: "not-a-day", to: "also-not" },
    ]) {
      const refusal = reportWindowRequest(params);

      expect(refusal.ok, JSON.stringify(params)).toBe(false);
      expect(refusal.ok === false && refusal.invalid.length).toBeGreaterThan(0);
    }
  });

  it("deduplicates the fields it names", () => {
    const refusal = reportWindowRequest({ from: "nope", to: "nope" });

    expect(refusal.ok === false && refusal.invalid).toEqual(["from", "to"]);
  });
});
