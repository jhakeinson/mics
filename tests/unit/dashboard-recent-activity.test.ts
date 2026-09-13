import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { residents } from "@/db/schema";
import { residentDayRange } from "@/modules/residents/repository";

import {
  RECENT_ACTIVITY_DAYS,
  recentActivityWindow,
} from "@/modules/dashboard/recent-activity";
import {
  calendarDay,
  calendarDayStart,
  calendarDaysBefore,
  nextCalendarDayStart,
  RESIDENT_CALENDAR_TIME_ZONE,
} from "@/modules/residents/calendar";
import { residentListQuery } from "@/modules/residents/list-contract";

/**
 * Ticket #120 (PRD §48, §52, §78): the window §48's activity figures are taken
 * over.
 *
 * Pure, so the span is settled without a database, a request or a browser
 * (CODING_STANDARDS 8.1). What the integration suite proves is that the
 * *counts* cover this window; what this proves is that the window is thirty
 * calendar days on the registry's own calendar, and that it is expressible as
 * §52's filters — which is what lets the figure and the list it links at
 * describe the same span.
 */

/** A day the arithmetic has something to roll: a month end, and a year end. */
const ACROSS_A_MONTH = "2026-09-14";
const ACROSS_A_YEAR = "2026-01-18";

describe("the window §48's activity figures cover", () => {
  it("ends today and is thirty calendar days long", () => {
    const window = recentActivityWindow(ACROSS_A_MONTH);

    expect(window.to).toBe(ACROSS_A_MONTH);

    // Counted rather than asserted as a literal, so "thirty days" is the
    // constant's claim and not this file's second opinion of it.
    let days = 0;

    for (
      let at = calendarDayStart(window.from);
      calendarDay(at) <= window.to;
      at = nextCalendarDayStart(calendarDay(at))
    ) {
      days += 1;
    }

    expect(days).toBe(RECENT_ACTIVITY_DAYS);
  });

  it("includes today, so a registration this morning is inside it", () => {
    // Inclusive of both ends. A window written as "the thirty days *before*
    // today" would answer zero on the morning a barangay started registering.
    const window = recentActivityWindow(ACROSS_A_MONTH);

    expect(window.from <= ACROSS_A_MONTH).toBe(true);
    expect(window.to).toBe(ACROSS_A_MONTH);
  });

  it("rolls a month and a year without knowing anything about them", () => {
    expect(recentActivityWindow(ACROSS_A_MONTH).from).toBe("2026-08-16");
    expect(recentActivityWindow(ACROSS_A_YEAR).from).toBe("2025-12-20");
  });

  it("is read on the registry's calendar and not the server's", () => {
    /*
      §78's one timezone, spent in `@/modules/residents/calendar` and nowhere
      else. A process running in UTC must not answer "the last thirty days"
      with a window that ends yesterday for the first eight hours of every
      Philippine day — which is what `new Date().toISOString().slice(0, 10)`
      would produce.
    */
    expect(RESIDENT_CALENDAR_TIME_ZONE).toBe("Asia/Manila");

    const manila = new Date("2026-09-14T02:00:00+08:00");

    expect(calendarDay(manila)).toBe("2026-09-14");
    expect(manila.toISOString().slice(0, 10)).toBe("2026-09-13");
  });

  it("is a function of the day it is given", () => {
    // No hidden clock: two calls for one day are one window, which is what lets
    // the endpoint answer with the window it counted over.
    expect(recentActivityWindow(ACROSS_A_MONTH)).toEqual(
      recentActivityWindow(ACROSS_A_MONTH),
    );
  });

  it("defaults to today where the resident is", () => {
    const window = recentActivityWindow();

    expect(window.to).toBe(calendarDay(new Date()));
    expect(window.from).toBe(
      calendarDaysBefore(window.to, RECENT_ACTIVITY_DAYS - 1),
    );
  });
});

describe("the window as §52 reads it", () => {
  it("is two days the resident list's own contract accepts", () => {
    // The whole reason the window is calendar days rather than a rolling span
    // of hours: both ends have to survive the list's parse, or the link beside
    // the figure could not carry them (`src/app/dashboard/metric-links.ts`).
    const window = recentActivityWindow(ACROSS_A_MONTH);
    const parsed = residentListQuery.parse({
      registeredFrom: window.from,
      registeredTo: window.to,
      updatedFrom: window.from,
      updatedTo: window.to,
    });

    expect(parsed.registeredFrom).toBe(window.from);
    expect(parsed.registeredTo).toBe(window.to);
    expect(parsed.updatedFrom).toBe(window.from);
    expect(parsed.updatedTo).toBe(window.to);
  });
});

describe("the window is fixed rather than configurable", () => {
  it("is the same thirty days whatever day it is asked on", () => {
    /*
      A window a municipality could set would be a system setting, an audit row,
      an administration screen and a migration — none of which §48 asks for —
      and it would make two municipalities' figures incomparable without either
      noticing. So the only thing that moves is the day it ends on: the span is
      the constant, on every day of the year.
    */
    expect(RECENT_ACTIVITY_DAYS).toBe(30);

    for (const today of ["2026-09-14", "2026-01-18", "2024-03-01", "2026-12-31"]) {
      const window = recentActivityWindow(today);

      expect(window.to).toBe(today);
      expect(window.from).toBe(calendarDaysBefore(today, RECENT_ACTIVITY_DAYS - 1));
    }
  });
});

/**
 * Drizzle's own renderer, which is what decides whether a value arrives as a
 * literal or as a bound parameter — and therefore what the planner sees.
 */
const dialect = new PgDialect();

/** The two composite indexes §48's activity figures are meant to be answered from. */
const ACTIVITY_INDEXES = [
  "residents_municipality_id_created_at_idx",
  "residents_municipality_id_updated_at_idx",
];

/** Every committed migration, as text. */
function migrations(): string[] {
  const folder = join(process.cwd(), "src/db/migrations");

  return readdirSync(folder)
    .filter((entry) => entry.endsWith(".sql"))
    .map((entry) => readFileSync(join(folder, entry), "utf8"));
}

describe("the window as a predicate the indexes can serve (§83; #80)", () => {
  const window = recentActivityWindow(ACROSS_A_MONTH);

  it("compares a bare column against two bound instants", () => {
    for (const column of [residents.createdAt, residents.updatedAt]) {
      const { sql, params } = dialect.sqlToQuery(
        residentDayRange(column, window.from, window.to)!,
      );

      /*
        The whole of what keeps these counts off a sequential scan of the
        tenant's rows. A predicate written as `date(created_at) >= …`, or as an
        interval computed in SQL, is a function applied to the column and
        neither composite index can be used for it — with the figure still
        answering the right number, which is why no behavioural test fails when
        it is lost. #124 reads the plan and names the index; this states the
        shape that makes the plan possible, and runs in the pull-request gate.
      */
      expect(sql).not.toMatch(/date\s*\(/i);
      expect(sql).not.toMatch(/interval/i);
      expect(sql).not.toMatch(/now\s*\(/i);

      // Both bounds are values the driver binds, so the column stays alone on
      // the left of each comparison.
      expect(params).toHaveLength(2);
    }
  });

  it("is an inclusive range over instants, closed at the next midnight", () => {
    const { sql, params } = dialect.sqlToQuery(
      residentDayRange(residents.createdAt, window.from, window.to)!,
    );

    // `>= the opening midnight` and `< the day after the closing one`: a
    // resident registered at 14:30 on the closing day is inside the window the
    // widget states, and `<=` against that day's midnight would lose them.
    expect(sql).toContain(">=");
    expect(sql).toContain("<");
    expect(sql).not.toContain("<=");

    // Drizzle maps a `timestamptz` bound through the column's own mapper, so
    // what the driver receives is the column's wire form rather than a `Date`.
    // The instants are what matter: the window opens at midnight in Manila on
    // its first day, and closes at midnight in Manila on the day after its
    // last.
    const [from, to] = params.map((value) => new Date(String(value)));

    expect(from!.getTime()).toBe(calendarDayStart(window.from).getTime());
    expect(to!.getTime()).toBe(nextCalendarDayStart(window.to).getTime());
  });

  it("has an index to be served by, in the committed migrations", () => {
    // Stated here so the criterion does not rest on the schema file alone: an
    // index declared in Drizzle but never generated into a migration is one no
    // database has.
    const applied = migrations().join("\n");

    for (const index of ACTIVITY_INDEXES) {
      expect(applied, index).toContain(index);
    }
  });
});
