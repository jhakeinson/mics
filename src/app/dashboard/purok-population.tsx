import type { DashboardPurokPayload } from "@/app/api/dashboard/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { serverApiFetch } from "@/lib/api/server-fetch";

import {
  PurokPopulationChart,
  type PurokPopulationEntry,
} from "./purok-population-chart";

/**
 * §49's distribution one level below the barangay: population by purok, on the
 * barangay dashboard (PRD §22.1, §39, §49, §50, §63, §85; ADR-0001, ADR-0004,
 * ADR-0025; tickets 113, 115, 122 and 123).
 *
 * **The level a barangay captain actually plans at.** §48's chart divides a
 * municipality into its barangays; for a reader whose whole scope is one
 * barangay that chart is a single bar repeating the total above it, which is why
 * `./page.tsx` leaves it out for them. This is the figure that takes its place —
 * the same question asked one level down, at the unit a captain distributes aid,
 * schedules a clean-up and sends a health worker to.
 *
 * **It is a data-quality signal as well as a planning one, and that is what the
 * unrecorded group is for.** §39 makes a purok optional on a resident's
 * address, so a register holds residents with none — and dropping them would
 * leave a chart whose bars silently fail to add up to the barangay's
 * population. They are a *stated* group instead, named in the sentence below,
 * ordered among the puroks by their own size: a barangay where half the records
 * have no purok sees that bar at the top, and that is the widget telling its
 * captain something.
 *
 * **The figures plus that group are the barangay's total**, by construction
 * rather than by arithmetic done here: one `GROUP BY` over the row set
 * `/api/dashboard/total-residents` counts, with the same scope and the same
 * lifecycle predicate (`src/modules/dashboard/repository.ts`).
 *
 * **Nothing on this card is a link, and that is the ticket's decision rather
 * than an omission** (ticket 123). §50's list has no purok filter and this phase adds
 * none — `RESIDENT_FILTER_FIELDS` is untouched — so an address for a purok would
 * either invent a filter language for one widget or open a list that ignores the
 * thing clicked. Both are worse than no link, and for this reader the list is
 * already narrowed to their barangay in any case. It is the one distribution on
 * the page whose entries are figures only; the list beside the chart is
 * therefore plain rows, and its job is to be the chart's accessible equivalent
 * and to carry the numbers the hidden value axis does not write out.
 *
 * **It queries nothing of its own** and reads its endpoint as the signed-in
 * user, so the §21.3 permission, the §22.1 scope and the §33 gate on that
 * handler govern this card too (ADR-0001's amendment). Cached and tagged
 * `dashboard`, as every widget's read is (ADR-0004, ticket 113) — the entries move
 * when a resident is registered, archived, restored, merged or has their address
 * corrected.
 *
 * **The endpoint refuses a municipality-wide caller and this card is never
 * composed for one**, which are two halves of one decision and neither is
 * redundant (§63, CODING_STANDARDS 1.6). A purok name is unique only inside a
 * barangay, so a municipality-wide fold is a false figure;
 * `src/app/api/dashboard/authorize.ts` argues it where the refusal is.
 */
export const PUROK_POPULATION_TITLE = "Population by purok";

export const PUROK_POPULATION_DESCRIPTION =
  "How your barangay's residents are spread across its puroks, and how many have none recorded.";

/** The value of `?fail=` that makes this widget's slot throw; see `DashboardPage`. */
export const PUROK_POPULATION_PROBE = "purok-population";

/**
 * What a reader sees for the residents whose address records no purok.
 *
 * **The registry's vocabulary, resolved on the server and never on the wire.**
 * The payload says `null`, which is a fact about the column; this is the
 * sentence, and it lives beside the widget for the reason
 * `src/app/residents/labels.ts` holds §39's — a label published by the endpoint
 * is a label a second surface can start spelling differently.
 *
 * Phrased about the *record* and not about the resident. "No purok recorded" is
 * a statement about what the register holds; "No purok" would be a claim about
 * where these people live, which nobody has established and which is often
 * false — a purok is optional precisely because plenty of addresses do not have
 * one and plenty that do were simply never asked.
 */
export const UNRECORDED_PUROK_LABEL = "No purok recorded";

/**
 * The React and axis key for that group.
 *
 * The empty string, which no recorded purok can collide with: the aggregate
 * folds an empty or whitespace-only value to `null`, so a key a reader's data
 * produced is never empty. A sentinel word would have been the alternative and
 * is worse — a clerk could type it.
 */
const UNRECORDED_PUROK_KEY = "";

/**
 * How many rows the card reserves while it is loading.
 *
 * A guess, unlike §39's and §40's closed sets where the fallback is `.length` of
 * the tuple: there is no tuple here, because a purok is free text and how many
 * a barangay has is a fact about its data. Six is the shape of an ordinary
 * Philippine barangay — a handful of puroks and the unrecorded group — so the
 * card is about the size it will settle at, which is what the fallback is for.
 */
export const PUROK_POPULATION_SKELETON_ROWS = 6;

export async function PurokPopulationWidget() {
  const result = await serverApiFetch<DashboardPurokPayload>(
    "/api/dashboard/residents-by-purok",
    { tags: ["dashboard"] },
  );

  if (!result.ok) {
    return <ApiErrorAlert error={result.error} />;
  }

  /*
    The payload's two nullable fields collapse into one entry here, because that
    is where the registry's vocabulary lives. `purok` is the aggregate's fold and
    `name` is a spelling the register holds; both are null for the unrecorded
    group and null together, so one `?? ` pair covers it without a caller having
    to reason about a half-null row (`src/app/api/dashboard/payload.ts`).
  */
  const entries: PurokPopulationEntry[] = result.data.entries.map((entry) => ({
    key: entry.purok ?? UNRECORDED_PUROK_KEY,
    label: entry.name ?? UNRECORDED_PUROK_LABEL,
    total: entry.total,
  }));

  if (entries.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Your barangay has no residents in the register yet, so there is nothing to
        distribute.
      </p>
    );
  }

  return (
    <div className="flex max-h-[32rem] flex-col gap-4 overflow-y-auto">
      <PurokPopulationChart entries={entries} />

      {/*
        The same entries, in the same order, as the figures the hidden value axis
        does not write out — and as the chart's accessible equivalent, which a
        bar chart needs in any case and which is the only half present in the
        document the server sent (`./purok-population-chart.tsx`).

        Plain rows and not links, unlike every other distribution on this page:
        §50's list has no purok filter and this phase adds none, so there is
        nothing to link at (ticket 123). `aria-label` rather than a visible heading,
        as the cards beside it: the card's own title already names the figure.
      */}
      <ul
        aria-label={PUROK_POPULATION_TITLE}
        className="flex flex-col divide-y divide-border text-sm"
      >
        {entries.map((entry) => (
          <li
            key={entry.key}
            className="flex items-baseline justify-between gap-4 py-2"
          >
            <span>{entry.label}</span>
            <span className="font-medium tabular-nums">
              {new Intl.NumberFormat().format(entry.total)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
