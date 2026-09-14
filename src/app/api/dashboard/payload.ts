import type { RecentActivityWindow } from "@/modules/dashboard/recent-activity";
import type { CivilStatus, ResidentSex } from "@/modules/residents";
import type { AgeGroup } from "@/modules/residents/classification";

/**
 * What a §48 widget endpoint answers with (PRD §48; #116).
 *
 * **One endpoint, one aggregate, one payload.** A widget loads independently —
 * its own suspense boundary, its own error state — and that is only true while
 * its read is its own: a combined "all the figures" endpoint would make the
 * slowest metric the page's latency and the first failing one the page's error
 * (`src/app/dashboard/widget.tsx`).
 *
 * A counting widget's answer is this shape. A widget whose aggregate is not a
 * count — §48's distributions, which later tickets add — declares its own
 * beside it rather than widening this one into a bag of optional fields.
 *
 * `total` and not `value`, because it is the same word §50's list payload uses
 * for the same number: the figure and the list's total are one predicate read
 * from two places (`residentsInCirculation`), and a reader comparing the two
 * screens should find the same name on both.
 */
export type DashboardCountPayload = {
  readonly total: number;
};

/**
 * §48's age-group figures, as one endpoint answers them (PRD §40, §48; #117).
 *
 * **Three counts in one payload, and that is not a bag of figures.** #116's
 * rule is one endpoint per aggregate, and this *is* one aggregate: the three
 * groups are one partition of one row set, counted by one statement against one
 * basis, which is what makes them sum to the total-residents figure exactly.
 * Splitting them across three endpoints would mean three snapshots and three
 * separately-resolved sets of thresholds — three figures that could each be
 * right and still not add up.
 *
 * Keyed by §40's own group rather than named `minors`, `adults` and `seniors`,
 * so the widget renders them by walking `AGE_GROUPS` and a group added to §40
 * is a compile error rather than a missing card.
 *
 * The thresholds themselves are deliberately not in it. They are the
 * municipality's setting and `/settings/thresholds` is where they are read and
 * written (§40); a figure is a count, and a payload that published the basis
 * beside it would invite a second surface to classify against a stale copy of
 * it.
 */
export type DashboardAgeGroupsPayload = DashboardBreakdownPayload<AgeGroup>;

/**
 * §49's shape for a distribution over a *closed* value set — one count per
 * declared value, keyed by the value (PRD §39, §40, §48, §49; #119).
 *
 * The age-group payload above is one instance of it, and #119's two registry
 * distributions are the others. Generic over the value set rather than three
 * near-identical records, because the three carry one promise and it is easier
 * to keep as one type than as three: **the keys are the domain's declared
 * values, all of them, and a value nobody holds is `0` rather than absent.** A
 * reader of any of these payloads may walk the domain's own tuple and find
 * every key there.
 *
 * That promise is what a `Record` over a closed union buys and a list of
 * `{ value, total }` pairs does not: a pair list has no shape that says whether
 * a missing entry means nobody, and a value added to §39 would silently stop
 * being charted instead of failing to compile.
 *
 * **Distinct from `DashboardDistributionPayload`, which is for an *open* set.**
 * The barangays are rows, so their distribution is a list of entries carrying
 * an id and a name; §39's sexes and civil statuses are a column's declared
 * values, known at compile time and needing neither. One type for both would be
 * a record keyed by an arbitrary string, which is exactly the shape that cannot
 * promise the paragraph above.
 *
 * The labels are deliberately not in it: `src/app/residents/labels.ts` is the
 * registry's vocabulary, and a payload that published its own copy would be
 * where a chart and the list it opens start calling a value two things.
 */
export type DashboardBreakdownPayload<Value extends string> = {
  readonly counts: Readonly<Record<Value, number>>;
};

/**
 * §49's population by sex, as one endpoint answers it (PRD §39, §48, §49;
 * #119).
 *
 * Both of §39's values, always — a municipality that has registered no women
 * answers `{ MALE: n, FEMALE: 0 }` rather than omitting the key, which is what
 * lets the chart say so rather than leave a reader to guess whether the
 * segment was dropped or the column was never filled.
 */
export type DashboardSexPayload = DashboardBreakdownPayload<ResidentSex>;

/**
 * §49's population by civil status, likewise — all six of §39's instruments
 * (#119).
 *
 * Six keys and not the ones in use, for the reason above and one that is
 * sharper here: `SEPARATED`, `ANNULLED` and `DIVORCED` are rare enough in a
 * small municipality that "no rows" is the ordinary case, and a chart that
 * dropped them would look identical whether the register holds none or the
 * question was never asked.
 */
export type DashboardCivilStatusPayload = DashboardBreakdownPayload<CivilStatus>;

/**
 * What a §48 widget answers with when its aggregate is a *distribution* rather
 * than a single number (PRD §48; #118).
 *
 * Declared beside `DashboardCountPayload` rather than widening it, which is
 * what that type's own note asks for: a count and a breakdown share no field,
 * and one shape carrying both would make every reader of either check which it
 * had been given.
 *
 * **Every entry, including the ones at zero.** A barangay that has registered
 * nobody is in this list with `total: 0` rather than absent — a consolidator
 * reads a missing row as a barangay that does not exist, and the one reporting
 * nothing is exactly the one they are looking for
 * (`src/modules/dashboard/repository.ts`).
 *
 * `barangayId` is here because §52's list filter is by id, and the entry's link
 * is written from it (`src/app/dashboard/metric-links.ts`). It names a row of
 * this municipality's own `barangays` — the aggregate was computed under the
 * caller's scope, so there is no id in this payload the reader could not
 * already reach.
 *
 * `total` and not `count`, for `DashboardCountPayload`'s reason: it is the word
 * §50's list uses for the same number, and an entry's figure must match the
 * total of the list its link opens.
 */
export type DashboardDistributionEntry = {
  readonly barangayId: string;
  readonly name: string;
  readonly total: number;
};

export type DashboardDistributionPayload = {
  readonly entries: readonly DashboardDistributionEntry[];
};

/**
 * A count taken over a period, and the period it was taken over (§48; #120).
 *
 * **The window is on the payload rather than recomputed by the reader**, and
 * that is the whole of how §48's activity figures keep their promise that "the
 * number and the records behind it describe the same span". The widget writes
 * the two days it was answered with into the address it links at
 * (`src/app/dashboard/metric-links.ts`), so a figure counted at 23:59:59 and a
 * link followed a second later cannot be about two different windows — which is
 * exactly what a widget that called the clock again for its `href` would
 * produce.
 *
 * It is also what states the window *on the widget*: the days under the number
 * are the days the count was taken between, rather than a sentence about thirty
 * days that nothing holds to the query.
 *
 * The window's own type is the module's that computes it, imported rather than
 * restated: two declarations of one contract are two things to keep in step,
 * and the payload is where a drift between them would first be invisible.
 *
 * `total` keeps its meaning from `DashboardCountPayload` — the same word §50's
 * list uses for the same number — and this type extends it rather than
 * restating it, so a windowed figure is a count that says *when*.
 */
export type DashboardWindowedCountPayload = DashboardCountPayload & {
  /** The inclusive calendar days the count covers, on the registry's calendar. */
  readonly window: RecentActivityWindow;
};

/**
 * §49's distribution one level below the barangay: one purok, and how many of
 * the barangay's residents it holds (PRD §39, §49; #123).
 *
 * **A third distribution shape, and the two beside it are why it is a third.**
 * `DashboardBreakdownPayload` is for a *closed* set — a record keyed by a
 * declared tuple, so a value nobody holds is `0` rather than absent.
 * `DashboardDistributionEntry` is for an open set that is a *table* — a
 * barangay is a row, so its entry carries the id §52's filter is written from.
 * A purok is neither: it is free text in a column, so there is no tuple to key
 * by and no id to name, and the grouping rule is what stands in for an
 * identity.
 *
 * **`purok` is that rule's output and `name` is what a person reads.** The
 * aggregate groups values trimmed and case-folded, so `purok` is the fold and
 * is what two spellings of one place have in common; `name` is one of the
 * spellings the register actually holds. They are separate fields because a bar
 * labelled `san roque` — the fold, on screen — would be the grouping rule
 * leaking into the vocabulary (`src/modules/dashboard/repository.ts`).
 *
 * **Both are `null` for the residents with no purok recorded, together.** §39
 * leaves the field optional, so that group is not an omission and is not an
 * error: it is a *stated* group, and its figure plus the puroks' is the
 * barangay's whole population. The words a reader sees for it are the widget's
 * — `src/app/dashboard/purok-population.tsx` — and deliberately not on the
 * wire, for the reason `DashboardBreakdownPayload` keeps §39's labels off it.
 *
 * **There is no `href`, and that is a decision rather than a field not yet
 * added** (#123). §50's list has no purok filter and this phase adds none, so
 * an address for a purok would either invent a filter language for one widget
 * or open a list that ignores the thing clicked. A purok filter for the
 * registry is a separate ticket; until there is one, the entry is a figure and
 * not a link.
 *
 * `total` keeps its meaning from `DashboardCountPayload` — the word §50's list
 * uses for the same number.
 */
export type DashboardPurokEntry = {
  /** The grouping key: the value trimmed and lower-cased, or `null` for none. */
  readonly purok: string | null;
  /** A spelling the register holds, for the axis. `null` exactly when `purok` is. */
  readonly name: string | null;
  readonly total: number;
};

/**
 * §49's population by purok, as one endpoint answers it (#123).
 *
 * **The entries sum to `/api/dashboard/total-residents`'s figure for the same
 * caller**, including the group with no purok recorded — one `GROUP BY` over
 * the row set that figure counts, so every resident is in exactly one entry.
 * That is what makes the widget a data-quality signal: a barangay where half
 * the records have no purok reads it off the chart.
 *
 * Only ever answered to a caller whose scope is one barangay, because a purok
 * name is unique only inside one (`src/app/api/dashboard/authorize.ts`).
 */
export type DashboardPurokPayload = {
  readonly entries: readonly DashboardPurokEntry[];
};
