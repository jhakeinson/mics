import type { DashboardAgeGroupsPayload } from "@/app/api/dashboard/payload";
import { AGE_GROUP_PLURAL_LABELS } from "@/app/residents/labels";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { AGE_GROUPS } from "@/modules/residents/classification";

import { ageGroupHref } from "./metric-links";
import { WidgetBreakdown, WidgetBreakdownFigure } from "./widget-frame";

/**
 * §48's age-group figures (PRD §40, §48, §50, §52, §85; ADR-0001, ADR-0004,
 * ADR-0020; ticket 117).
 *
 * The heading and the sentence under it, declared beside the component that
 * fills the card, as `./total-residents.tsx` declares its own.
 *
 * The description names the thresholds as the municipality's rather than
 * printing them: §40's numbers are a setting an administrator changes, and a
 * card that quoted "0–17, 18–59, 60+" would be a second copy of them going
 * stale on the next save. `/settings/thresholds` is where they are read.
 */
export const AGE_GROUPS_TITLE = "Age groups";

export const AGE_GROUPS_DESCRIPTION =
  "Minors, adults and senior citizens, against this municipality's thresholds.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const AGE_GROUPS_PROBE = "age-groups";

/** How many rows the card settles at, so its skeleton is that tall (§40). */
export const AGE_GROUPS_FIGURES = AGE_GROUPS.length;

/**
 * The MVP's demographic objective at a glance: three figures that partition the
 * total beside them, each linked at the records it counts.
 *
 * **It queries nothing of its own and classifies nothing.** It reads
 * `/api/dashboard/age-groups` as the signed-in user, so the §21.3 permission,
 * the §22.1 scope and the §33 gate governing that endpoint govern this widget
 * too (ADR-0001's amendment) — and the counting happens in one SQL statement
 * against date-of-birth ranges, not over rows fetched here. There is no
 * resident in this component and no date arithmetic anywhere in it.
 *
 * **Rendered by walking §40's own tuple**, so the order is the domain's —
 * youngest first — and a group added to §40 appears here rather than being
 * silently dropped. The labels are the registry's vocabulary
 * (`AGE_GROUP_PLURAL_LABELS`), so the card and the list a reader lands on call
 * the group the same thing.
 *
 * **Each figure's address is the pure mapping's** (`./metric-links.ts`): §52's
 * `ageGroup` filter and nothing else, which is the same range over the same
 * lifecycle fragment the count was taken under — so the list's total is the
 * figure that opened it.
 *
 * The read is cached and tagged `dashboard`, for the reasons
 * `TotalResidentsWidget` gives at length. §40's thresholds are part of what is
 * cached, which is why `/api/settings/thresholds` names the `dashboard` section
 * when it writes them: changing a threshold changes these figures on the next
 * read.
 */
export async function AgeGroupsWidget() {
  const result = await serverApiFetch<DashboardAgeGroupsPayload>(
    "/api/dashboard/age-groups",
    { tags: ["dashboard"] },
  );

  if (!result.ok) {
    return <ApiErrorAlert error={result.error} />;
  }

  return (
    <WidgetBreakdown>
      {AGE_GROUPS.map((ageGroup) => (
        <WidgetBreakdownFigure
          key={ageGroup}
          value={result.data.counts[ageGroup]}
          href={ageGroupHref(ageGroup)}
          label={AGE_GROUP_PLURAL_LABELS[ageGroup]}
        />
      ))}
    </WidgetBreakdown>
  );
}
