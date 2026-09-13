import type { DashboardWindowedCountPayload } from "@/app/api/dashboard/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";
import {
  RECENT_ACTIVITY_DAYS,
  type RecentActivityWindow,
} from "@/modules/dashboard/recent-activity";
import {
  calendarDayStart,
  RESIDENT_CALENDAR_TIME_ZONE,
} from "@/modules/residents/calendar";

import { newRegistrationsHref, recentlyUpdatedHref } from "./metric-links";
import { WidgetFigure } from "./widget-frame";

/**
 * §48's two activity figures — **are the barangays keeping their records
 * current** (PRD §48, §50, §52, §78, §85; ADR-0001, ADR-0004; ticket 120).
 *
 * How many residents were registered in the last thirty days, and how many
 * records were changed in it. Two widgets, two endpoints, two suspense
 * boundaries, and one file because they are one idea read against two columns —
 * every word of the reasoning below is identical for both, and splitting them
 * would be two copies of it to keep in step.
 *
 * **They are not a partition and must never be drawn as one.** A resident
 * registered on the 3rd and corrected on the 9th is in both figures. The two
 * ask different questions — how much the register grew, and how much of it was
 * touched — so they do not sum to anything, and neither is shown as a
 * percentage, a share or a bar against the total. That is an acceptance
 * criterion rather than a styling choice: a "12% of residents" beside a count
 * over a window invites a consolidator to reason about a denominator that does
 * not exist. `@/modules/dashboard/repository.ts` says the same thing at the
 * query.
 *
 * **The window is stated, not implied.** The days the count was taken between
 * are printed under the number and are the days the endpoint answered with, so
 * what a reader sees is what reached the `WHERE` rather than a sentence about
 * thirty days that nothing holds to the query. Fixed at thirty and not
 * configurable — `@/modules/dashboard/recent-activity` argues why.
 *
 * **Each links at the list over that same window**, in §52's own
 * `registeredFrom`/`registeredTo` and `updatedFrom`/`updatedTo`, built by a pure
 * module from the window the figure carries (`./metric-links.ts`). So the
 * number, the days under it and the rows it opens are one span.
 *
 * **The two cards read the clock independently**, because each widget is its
 * own endpoint and that is what buys the independent loading. A page rendered
 * across midnight in Manila can therefore show two cards a day apart. Each card
 * is still internally consistent — its number, its stated days and its link are
 * one answer — which is the property that matters; a shared window would have
 * to be resolved by the page and handed down, and a widget that had to be told
 * which window it was on would be the seam in the wrong place.
 *
 * Everything else is `./total-residents.tsx`'s and is argued there: each widget
 * reads its own endpoint as the signed-in user through the tenant-tagged fetch
 * cache, so the §21.3 permission, the §22.1 scope and the §33 gate are the
 * endpoint's; the entry is tagged `dashboard` so ticket 113's invalidation reaches
 * it; the card is `DashboardWidget`'s and the refusal is rendered in place.
 */

/** The window, as the widget says it: "the last 30 days". */
const WINDOW_PHRASE = `the last ${RECENT_ACTIVITY_DAYS} days`;

export const NEW_REGISTRATIONS_TITLE = "New registrations";

export const NEW_REGISTRATIONS_DESCRIPTION = `Residents added to the register in ${WINDOW_PHRASE}.`;

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const NEW_REGISTRATIONS_PROBE = "new-registrations";

export const RECENTLY_UPDATED_TITLE = "Recently updated";

/**
 * The overlap, said on the card.
 *
 * A consolidator reading two figures side by side will try to add them or to
 * subtract one from the other, and this is the sentence that stops them. It
 * belongs on this card rather than on the other because this is the figure that
 * contains the other's records.
 */
export const RECENTLY_UPDATED_DESCRIPTION = `Records changed in ${WINDOW_PHRASE}, including the ones registered in it.`;

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const RECENTLY_UPDATED_PROBE = "recently-updated";

/**
 * How many residents this reader's scope registered in the last thirty days,
 * linked at the list showing exactly those records.
 */
export async function NewRegistrationsWidget() {
  return activityFigure("/api/dashboard/new-registrations", "Registered", newRegistrationsHref);
}

/**
 * How many of this reader's scope's records were changed in the last thirty
 * days, linked at the list showing exactly those records.
 */
export async function RecentlyUpdatedWidget() {
  return activityFigure("/api/dashboard/recently-updated", "Updated", recentlyUpdatedHref);
}

/**
 * The two widgets' one body: read the figure, state the window it was answered
 * with, and link at the list over that same window.
 *
 * Written once for the reason `countResidentsWithin` is written once in the
 * repository — the two differ in the endpoint they read, the verb under the
 * number and the §52 field their link carries, and a claim made of one and
 * forgotten for the other is exactly the asymmetry one body prevents. It is
 * private: a widget is composed by the page under its own name, so there is
 * nothing for a caller to parameterise.
 *
 * **`no-store` here, where `./total-residents.tsx` is cached, and the
 * difference is the whole of why.** ADR-0004's key is the URL and the verified
 * scope key; it does not carry the *day*. A cached total is safe because only a
 * write can change it and every write revalidates the tenant's tags — but a
 * windowed figure goes stale with the clock rather than with a write, so in a
 * municipality that registered nobody this week the entry would keep serving a
 * count, a printed window and a link belonging to a previous day, with rows
 * that have since aged out of the window still inside it. No tag invalidates
 * the passage of time. That is the same reason `/reports` and `/duplicates`
 * chose `no-store`, and the cost is two indexed counts per page load.
 */
async function activityFigure(
  path: string,
  verb: string,
  href: (over: RecentActivityWindow) => string,
) {
  const result = await serverApiFetch<DashboardWindowedCountPayload>(path, {
    tags: ["dashboard"],
    cache: "no-store",
  });

  return result.ok ? (
    <WidgetFigure
      value={result.data.total}
      href={href(result.data.window)}
      label={`${verb} ${windowText(result.data.window)}`}
    />
  ) : (
    <ApiErrorAlert error={result.error} />
  );
}

/**
 * The two calendar days a figure covers, as a person reads them.
 *
 * Built once at module scope, as `@/modules/residents/calendar` and the audit
 * list both note: `Intl.DateTimeFormat` is expensive to construct and this is
 * on the path of every dashboard render.
 *
 * `en-PH` and the registry's own zone, which is the pair the audit trail's
 * timestamps use — the days came from that calendar, so they are printed on it.
 * The parse is the day's own midnight there (`T00:00:00+08:00` is what
 * `calendarDayStart` builds), and the formatter is given the same zone, so
 * neither end can slip a day on a server running anywhere else.
 */
const WINDOW_DAY = new Intl.DateTimeFormat("en-PH", {
  timeZone: RESIDENT_CALENDAR_TIME_ZONE,
  day: "numeric",
  month: "short",
  year: "numeric",
});

function windowText(over: RecentActivityWindow): string {
  // `formatRange` rather than two formatted dates joined by a dash: it drops
  // the parts the two ends share, so a window inside one year reads
  // "Aug 16 – Sep 14, 2026" and one that crosses a new year states both.
  return WINDOW_DAY.formatRange(calendarDayStart(over.from), calendarDayStart(over.to));
}
