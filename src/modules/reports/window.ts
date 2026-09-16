import { z } from "zod";

import {
  recentActivityWindow,
  RECENT_ACTIVITY_DAYS,
  type RecentActivityWindow,
} from "@/modules/dashboard/recent-activity";
import {
  calendarDaysBetween,
  residentCalendarToday,
} from "@/modules/residents/calendar";

import { REPORT_ORDERING } from "./query-contract";

/**
 * The period §53's activity reports are read over, as the address carries it
 * (PRD §48, §50.1, §52, §53, §78; CODING_STANDARDS 2.1, 2.4, 6.5; #120, #127,
 * #130).
 *
 * **This is the one parser in the reports module that throws, and the whole of
 * why is here.**
 *
 * `residentListQuery` (`@/modules/residents/list-contract`) and
 * `auditTrailQuery` are *total* and per-field forgiving: every field carries a
 * `.catch` and so does the object, so no input makes them throw and a
 * hand-edited address yields the first page rather than a 422. #77 argued that
 * at length and it is right for those surfaces, because **a forgiving filter
 * narrows a list the reader can see**. Drop a malformed `sex=nonsense` and the
 * reader gets *more* rows than they asked for, notices immediately, and
 * nothing they read is false. `reportQuery` is the same shape for the same
 * reason: an unreadable `sort` re-orders rows that are all on the screen.
 *
 * **A forgiving report *window* is a different thing entirely: it silently
 * answers a different question.** Drop a malformed `from=2026-13-01` and the
 * report does not widen visibly — it comes back over some other period, with a
 * plausible number on it, under a heading the reader supplied. Nothing on the
 * screen is wrong-looking; the figure is simply about a span nobody asked for,
 * and it is a figure people copy into places the platform cannot correct.
 * §48's own thirty-day widget exists because "neither number means anything
 * without the period it covers" (`@/modules/dashboard/recent-activity`), and a
 * quietly substituted period is exactly that failure with the period still
 * printed beside it.
 *
 * So the precedent this follows is `userListQuery` in `@/modules/users/contract`
 * — a plain `z.object` with no outer `.catch`, whose `ZodError` `apiRoute`'s
 * mapper turns into §85's `VALIDATION_FAILED` and a 422
 * (`src/lib/errors/map.ts`). The page's half of the same refusal is a stated
 * message rather than an error boundary; `reportWindowRequest` below is what
 * it reads, and the reason it is a `safeParse` result rather than a throw is
 * that a page has somewhere better to put a refusal than a stack.
 *
 * **What #127 asked for, and where this departs from it.** `query-contract.ts`
 * says #130's date window should be "a `REPORT_WINDOW` constant and a spread,
 * not a second schema". The constant and the spread are here and are exactly
 * that — `REPORT_ORDERING` is imported rather than restated, so a third sort
 * added there arrives here for free. What could not be honoured is composing
 * the window *into* `reportQuery`: that object's outer `.catch` is what makes
 * it total, and a window spread into it would be forgiven along with
 * everything else. The two schemas differ in one property and only one — the
 * absent `.catch` — and they differ in it deliberately.
 *
 * **Pure.** zod, the registry's calendar and §48's window; no database, no
 * drizzle. So the controls that change a window and the tests that pin the
 * rule read the same file (CODING_STANDARDS 6.6, 8.1).
 */

/**
 * The widest span a report may be asked for: one year, inclusive of both ends
 * and generous enough for a leap year.
 *
 * **A ceiling and not a suggestion**, because this is the one report parameter
 * that decides how much of the register a statement touches. §52's date
 * filters need no such limit — they narrow a list that is paginated anyway
 * (§82) — but an activity report is an aggregate with no page, so "every
 * record since 1900" is a request to scan the municipality's whole history on
 * a surface with no window to hide behind.
 *
 * A year rather than a rounder number because a year is the unit the reports
 * are actually asked for in: a quarter, a semester, an annual return. A reader
 * who wants two years runs the report twice, which is a sentence the refusal
 * can say and a shape the figures can be added in — where a single two-year
 * report would have been one number nobody could decompose.
 */
export const MAX_REPORT_WINDOW_DAYS = 366;

/**
 * The window, both ends inclusive, on the registry's own calendar.
 *
 * §48's type rather than a new one, and that is load-bearing rather than
 * economy: `countResidentsRegisteredWithin` and the aggregates below take a
 * `RecentActivityWindow`, so a report's chosen window and the dashboard's
 * fixed one are the same value flowing into the same predicate
 * (`residentDayRange`). There is no second reading of "is the closing day
 * in".
 */
export type ReportWindow = RecentActivityWindow;

/**
 * The window's two fields, as §53's addresses spell them.
 *
 * `from` and `to` rather than §52's `registeredFrom`/`registeredTo`, because a
 * report is *about* one span and does not have two of them to tell apart: the
 * recently-registered report's window is over `created_at` and the
 * recently-modified report's is over `updated_at`, and which column it means
 * is which report you opened rather than which parameter you typed.
 *
 * `z.iso.date()` checks the day as well as the shape, so `2026-02-30` is
 * rejected here rather than becoming an invalid `Date` the driver refuses
 * (`calendarDayStart` says why that matters).
 *
 * **No `.catch`, which is the whole point**, and both are `optional` because
 * an address with no window at all is the ordinary case — see
 * `resolveReportWindow`.
 */
export const REPORT_WINDOW = {
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
};

/**
 * What a §53 activity report's address carries: §127's ordering, and a window.
 *
 * **Both ends or neither**, which is the first refinement and the one that
 * looks strictest. §52's two date filters are independently optional — a list
 * filtered from a day with no closing day is a legitimate narrowing — but a
 * report's window is a *description of a figure*, and `@/modules/dashboard`'s
 * own note on why §48 names both ends applies here word for word: "a window
 * written as 'everything since `from`' would drift the moment it was shared —
 * a colleague opening the link tomorrow would be reading thirty-one days of
 * records under a figure that counted thirty". A half-open window is the
 * silent-different-question failure this schema exists to refuse, arriving by
 * omission instead of by typo.
 *
 * **Not backwards**, which would otherwise be an empty report rather than an
 * error — and an empty report is a statement ("nobody was registered then")
 * that a transposed pair of dates must not be allowed to make.
 *
 * **Not wider than `MAX_REPORT_WINDOW_DAYS`.**
 *
 * The issues are attached to the field that has to change, so §85's
 * `fieldErrors` could carry them to the control; the messages themselves stay
 * out of the API response for `mapErrorToContract`'s reason — a zod message
 * may quote the value that failed it, and these values are dates about
 * residents (§73).
 */
export const reportWindowQuery = z
  .object({ ...REPORT_ORDERING, ...REPORT_WINDOW })
  .superRefine((query, ctx) => {
    const { from, to } = query;

    // Neither end supplied is the ordinary address, and `resolveReportWindow`
    // answers it with §48's thirty days. Exactly one is the half-open window.
    if (from === undefined && to === undefined) {
      return;
    }

    if (from === undefined || to === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [from === undefined ? "from" : "to"],
        message: "A report window needs both a first and a last day.",
      });

      return;
    }

    if (from > to) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "A report window's first day cannot be after its last.",
      });

      return;
    }

    if (calendarDaysBetween(from, to) > MAX_REPORT_WINDOW_DAYS) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: `A report window cannot be wider than ${MAX_REPORT_WINDOW_DAYS} days.`,
      });
    }
  });

export type ReportWindowQuery = z.infer<typeof reportWindowQuery>;

/**
 * The window the report is actually run over.
 *
 * **An absent window is §48's window**, and that is the deliberate default
 * rather than "everything": the reader who opens `/reports/recently-registered`
 * from the dashboard sees the same thirty days the widget stated, and changing
 * the range is then visibly a change from a period they have already been
 * told. `recentActivityWindow` is imported rather than restated, so the two
 * cannot drift apart — and because that window is `RECENT_ACTIVITY_DAYS` wide,
 * the default can never be one the refinements above would have rejected.
 *
 * `today` is a parameter with the clock as its default, for
 * `recentActivityWindow`'s reason: a test states a window rather than
 * recomputing the arithmetic it is checking (CODING_STANDARDS 8.1). The clock
 * is read through `residentCalendarToday`, which is the registry's one reading
 * of "which day is it" (§78) — there is no second one here.
 *
 * Total by construction: the schema has already refused every pair it would
 * refuse, so by the time a value of this type exists the only two cases left
 * are "both ends" and "neither".
 */
export function resolveReportWindow(
  query: ReportWindowQuery,
  today: string = residentCalendarToday(),
): ReportWindow {
  return query.from === undefined || query.to === undefined
    ? recentActivityWindow(today)
    : { from: query.from, to: query.to };
}

/**
 * How wide the window a reader is looking at is, for the sentence the report
 * states it in.
 *
 * Said out loud on every activity report, because §48's widget says its thirty
 * days out loud and this one's span is whatever the address happened to carry:
 * a figure whose period is only in the URL is a figure that loses its period
 * the moment somebody copies the number out of the screen.
 */
export function reportWindowDays(window: ReportWindow): number {
  return calendarDaysBetween(window.from, window.to);
}

/**
 * The default window's width, for the surfaces that offer it as a choice.
 *
 * Re-exported rather than re-stated so a control offering "last 30 days" and
 * the window it actually produces are one number.
 */
export { RECENT_ACTIVITY_DAYS };

/**
 * A page's half of the refusal: the parsed window, or the reason it was
 * rejected.
 *
 * **The same schema, read without throwing** — never a second, laxer parse.
 * `safeParse` and `parse` are one contract with two shapes of answer, so the
 * page and the route handler cannot disagree about which windows are
 * acceptable; what differs is only that a page has somewhere to *put* a
 * refusal (a sentence, beside the controls that produced it) where a route
 * handler has §85's envelope.
 *
 * The invalid fields travel and the zod messages do not, for
 * `mapErrorToContract`'s reason: the message may quote the day that failed,
 * and the page writes its own sentence anyway — one that states the rule
 * rather than the value (§73).
 */
export type ReportWindowRequest =
  | { readonly ok: true; readonly query: ReportWindowQuery }
  | { readonly ok: false; readonly invalid: readonly ("from" | "to")[] };

export function reportWindowRequest(params: unknown): ReportWindowRequest {
  const parsed = reportWindowQuery.safeParse(params);

  if (parsed.success) {
    return { ok: true, query: parsed.data };
  }

  const invalid = parsed.error.issues
    .map((issue) => issue.path[0])
    .filter((field): field is "from" | "to" => field === "from" || field === "to");

  // Deduplicated and never empty: a refusal with no field named would leave the
  // page unable to say which control to look at, and `reportWindowQuery`
  // attaches every issue it raises to one of the two.
  return { ok: false, invalid: [...new Set(invalid)] };
}
