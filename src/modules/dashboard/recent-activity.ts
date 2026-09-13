import {
  calendarDaysBefore,
  residentCalendarToday,
} from "@/modules/residents/calendar";

/**
 * **The last thirty days** — the one span §48's activity figures are taken over
 * (PRD §48, §52, §78; #120).
 *
 * Two figures ask whether the barangays are keeping their records current:
 * how many residents were registered recently, and how many records were
 * changed recently. Neither number means anything without the period it covers,
 * so the period is named here, once, and travels with every answer.
 *
 * **Fixed at thirty days, and deliberately not configurable.** A window a
 * municipality could set would be a system setting, an audit row, an
 * administration screen and a migration — none of which §48 asks for — and it
 * would make two municipalities' "new registrations" incomparable without
 * either of them noticing. Fixed, stated on the widget and carried into the
 * link is the whole of what the ticket asks for.
 *
 * **Calendar days, not a rolling 720 hours**, and that is what makes the figure
 * and the list agree: §52's `registeredFrom`/`registeredTo` are calendar days
 * (`@/modules/residents/list-contract`), so a window expressed in anything else
 * could not be written into the address the figure links at. They are read on
 * the registry's own calendar rather than the server's, for the reason §40's
 * "today" is (§78, `@/modules/residents/calendar`): a process running in UTC
 * must not answer "registered in the last thirty days" with a window that ends
 * yesterday for the first eight hours of every Philippine day.
 *
 * Pure and free of the database, so the route handlers that compute the
 * aggregates, the link builder beside the figures and the tests all read the
 * same window from one place (CODING_STANDARDS 6.6, 8.1).
 */

/**
 * How many calendar days §48's activity figures look back over.
 *
 * Thirty, inclusive of today: the window is today and the twenty-nine days
 * before it, which is what a person means by "the last 30 days" and what makes
 * `from` and `to` a range of exactly this many days.
 */
export const RECENT_ACTIVITY_DAYS = 30;

/**
 * A span of calendar days, both ends inclusive — the shape §52's two date
 * filters take, and the shape the widget's answer carries.
 *
 * `YYYY-MM-DD` on the registry's calendar, because that is what the list's URL
 * contract parses: the window on a figure and the window in the address below
 * it are then the same two strings rather than two readings of one clock.
 */
export type RecentActivityWindow = {
  /** The first day in the window, inclusive. */
  readonly from: string;
  /** The last day in the window, inclusive — today, for a live figure. */
  readonly to: string;
};

/**
 * The last thirty days, ending on `today`.
 *
 * The clock is read once, by default, and the day may be passed instead so a
 * test states a window rather than computing the same arithmetic a second time
 * to check itself against (CODING_STANDARDS 8.1).
 *
 * **Both ends are named, and the closing one is not redundant.** A window
 * written as "everything since `from`" would drift the moment it was shared: a
 * colleague opening the link tomorrow would be reading thirty-one days of
 * records under a figure that counted thirty. Naming `to` pins the address to
 * the span the number described.
 */
export function recentActivityWindow(
  today: string = residentCalendarToday(),
): RecentActivityWindow {
  return {
    // Inclusive of both ends, so thirty days back from today is twenty-nine
    // days before it — `from` through `to` is then `RECENT_ACTIVITY_DAYS` days.
    from: calendarDaysBefore(today, RECENT_ACTIVITY_DAYS - 1),
    to: today,
  };
}
