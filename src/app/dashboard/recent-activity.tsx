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
  const result = await serverApiFetch<DashboardWindowedCountPayload>(
    "/api/dashboard/new-registrations",
    { tags: ["dashboard"] },
  );

  return result.ok ? (
    <WidgetFigure
      value={result.data.total}
      href={newRegistrationsHref(result.data.window)}
      label={`Registered ${windowText(result.data.window)}`}
    />
  ) : (
    <ApiErrorAlert error={result.error} />
  );
}

/**
 * How many of this reader's scope's records were changed in the last thirty
 * days, linked at the list showing exactly those records.
 */
export async function RecentlyUpdatedWidget() {
  const result = await serverApiFetch<DashboardWindowedCountPayload>(
    "/api/dashboard/recently-updated",
    { tags: ["dashboard"] },
  );

  return result.ok ? (
    <WidgetFigure
      value={result.data.total}
      href={recentlyUpdatedHref(result.data.window)}
      label={`Updated ${windowText(result.data.window)}`}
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

function windowText(window: RecentActivityWindow): string {
  // `formatRange` rather than two formatted dates joined by a dash: it drops
  // the parts the two ends share, so a window inside one year reads
  // "16 Aug – 14 Sep 2026" and one that crosses a new year states both.
  return WINDOW_DAY.formatRange(
    calendarDayStart(window.from),
    calendarDayStart(window.to),
  );
}
