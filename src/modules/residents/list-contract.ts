import { z } from "zod";

import { AGE_GROUPS } from "./classification";
import { CIVIL_STATUSES, RESIDENT_SEXES } from "./contract";
import { MAX_RESIDENT_SEARCH_LENGTH } from "./search";

/**
 * What a staff member asks the registry for (PRD §50, §50.1, §82; #77) — the
 * window and the order, parsed out of the address.
 *
 * **The address is the state.** Everything that shapes the answer is in the
 * query string and nowhere else, which is what makes a list shareable, and
 * what makes a reload come back as the same page rather than as page one of
 * everything (§50.1, CODING_STANDARDS 6.5). It is also what keeps the row set
 * on the server: the page renders what it was answered with and holds no
 * accumulated list, so a row a filter excluded is a row the browser never
 * received (§82, CODING_STANDARDS 4.7).
 *
 * **Every field is individually forgiving**, which is the one place this
 * contract departs from `@/modules/users/contract`'s `userListQuery` — that
 * one throws, and a hand-edited parameter reaches the caller as a 422. §77
 * asks for the opposite here: an unparseable or absent parameter yields the
 * first page rather than an error. So each field carries its own `.catch` —
 * per field and not only over the object, because `?limit=5&sort=nonsense`
 * should keep the page size the caller asked for and quietly re-sort rather
 * than discard both — and the object carries one too, so the parse is total.
 * Nothing below can throw on anything, which is why the page needs no error
 * boundary for the address and the route needs no second spelling of the
 * defaults.
 *
 * **The schema is composed rather than written flat**, and that is deliberate:
 * two tickets extended exactly this parse. #78 added §51's search term, and
 * #79 added §52's filters. Each is a group of fields spread into the object
 * below, so the addition was a spread and a constant rather than a rewrite —
 * and the default-bearing window keeps working underneath whatever is added.
 *
 * There is no `municipalityId` here, and its absence is load-bearing: the
 * municipality is the hostname-resolved tenant, applied by the repository from
 * the resolved context (§14, §61, CODING_STANDARDS 1.1, 1.2). zod strips what
 * the schema does not name, so a caller who appends one is appending something
 * that takes no part in the answer.
 *
 * `barangayId` **is** here since #79, and it is a *filter* rather than a
 * scope — the distinction the whole of §52 rests on. The actor's barangay is
 * still the repository's, still taken from the context, and still applied
 * first; this field can only narrow inside it, and for an actor whose scope
 * already names one barangay the repository drops it entirely. A barangay user
 * therefore cannot construct a municipality-wide view, and cannot construct
 * another barangay's view either (§52, §61; see `residentBarangayFilter`).
 *
 * This file imports zod and three pure siblings — `./search`,
 * `./classification` and `./contract`, for the value sets §52's filters are
 * over — so the `"use client"` filter controls may import it without pulling
 * the repository and the database driver into the browser bundle
 * (CODING_STANDARDS 6.6). It is separate from `./contract.ts` — the
 * registration input — because the two have almost no field in common and
 * different lifetimes: one is what a clerk types about a person, this is what
 * a reader asks of a table.
 */

/**
 * What §50's table may be ordered by — a closed set, because it reaches an
 * `ORDER BY`.
 *
 * Sorting happens in the query rather than in the page (§50.1,
 * CODING_STANDARDS 4.7), so a caller-supplied column name would otherwise be
 * untrusted input choosing one. `src/modules/residents/repository.ts` holds
 * the total mapping from these keys to columns, so a key added here is a
 * compile error there rather than a silent fallback to whatever order the
 * database felt like returning.
 *
 * Six of §50's seven columns. **Classification is deliberately not one of
 * them**: §40's groups are a bucketing of the age, so ordering by
 * classification is ordering by age under another name — the same `ORDER BY`,
 * reached by a second key that would then have to reproduce the
 * municipality's thresholds in SQL to break its own ties. One rule, one key
 * (ADR-0020).
 *
 * `age` *is* one, and it is not a column: age is derived per request and
 * stored nowhere, but it is a strictly decreasing function of `date_of_birth`
 * on any one day, so "youngest first" is an order the database can serve
 * exactly. The repository inverts the direction; see `RESIDENT_ORDERINGS`
 * there. It earns its place beside `dateOfBirth` because §50 shows both
 * columns and a person clicking *Age* means the ages to ascend.
 */
export const RESIDENT_SORTS = [
  "name",
  "dateOfBirth",
  "age",
  "sex",
  "barangay",
  "status",
] as const;

export type ResidentSort = (typeof RESIDENT_SORTS)[number];

export const RESIDENT_SORT_DIRECTIONS = ["asc", "desc"] as const;

export type ResidentSortDirection = (typeof RESIDENT_SORT_DIRECTIONS)[number];

/**
 * The registry's resting order: surname, A to Z.
 *
 * §83 asks for an index on `last_name` on its own, and this is what it is
 * for — an alphabetical roster is how a municipal register is read on paper,
 * and it is the order somebody scanning for a name expects before they have
 * clicked anything.
 */
export const DEFAULT_RESIDENT_SORT = "name" satisfies ResidentSort;

export const DEFAULT_RESIDENT_SORT_DIRECTION =
  "asc" satisfies ResidentSortDirection;

/** One page, at the size §50's table is laid out for. */
export const DEFAULT_RESIDENT_PAGE_SIZE = 20;

/**
 * §82's ceiling on one page.
 *
 * Enforced here **and again in the repository**, as `listMunicipalityUsers`
 * and `listAuditLogs` enforce theirs: the ceiling is a property of the query
 * rather than of the request, so a future caller reaching the repository by
 * another road cannot ask a municipality of hundreds of thousands of
 * residents for all of them at once.
 */
export const MAX_RESIDENT_PAGE_SIZE = 100;

/**
 * Which slice of the matched rows to answer with.
 *
 * A page size above the ceiling falls back to the default rather than being
 * clamped to the ceiling, which is the same answer every other unusable value
 * gets: the request named a page size this endpoint does not serve, and the
 * honest reply is the ordinary page — with `limit` echoed back on the payload
 * so the caller can see what it actually got.
 */
const RESIDENT_LIST_WINDOW = {
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_RESIDENT_PAGE_SIZE)
    .catch(DEFAULT_RESIDENT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).catch(0),
};

/**
 * Which order to answer in.
 *
 * **Conditional rather than absolute** (#78): while a search term is present
 * the ordering is relevance and these two do not apply. They stay in the
 * address regardless, and the sort links go quiet rather than disappearing —
 * so clearing the term restores the order the reader last chose instead of
 * dropping them back into the registry's default, and a shared address
 * carrying both a term and a sort reloads to the rows the sender saw. The
 * parse is therefore unchanged by the search; what changes is what
 * `residentOrder` in the repository does with the result.
 */
const RESIDENT_LIST_ORDERING = {
  sort: z.enum(RESIDENT_SORTS).catch(DEFAULT_RESIDENT_SORT),
  direction: z
    .enum(RESIDENT_SORT_DIRECTIONS)
    .catch(DEFAULT_RESIDENT_SORT_DIRECTION),
};

/**
 * What to narrow to — §51's one box (#78).
 *
 * **One term and not one per field**, which is §51's own shape: a staff member
 * types whatever the resident in front of them said, and
 * `src/modules/residents/search.ts` decides whether that was a resident code,
 * a date of birth, a phone number or a name. A parameter per search field
 * would make the caller classify the term, and a caller cannot be trusted with
 * that: the phone path is permitted only to some readers, so "which column
 * does this term reach" is a decision the server has to keep (§21.3).
 *
 * `q`, which is the web's own name for the contents of a search box, so the
 * shared address reads as what it is: `?q=pena&sort=name`.
 *
 * `.trim()` before `.min(1)`, so a box submitted with nothing but spaces in it
 * is *no term* rather than a term matching nothing — the empty box and the
 * cleared box are the same request, which is what makes one form both search
 * and clear.
 *
 * `optional().catch(undefined)` rather than a default, because absence is
 * meaningful here in a way it is not for the window: no term is the whole
 * registry, in the order the address asked for. A term longer than
 * `MAX_RESIDENT_SEARCH_LENGTH` is unusable and falls back the same way every
 * other unreadable parameter does — the unsearched page, not a 422.
 */
const RESIDENT_LIST_SEARCH = {
  q: z
    .string()
    .trim()
    .min(1)
    .max(MAX_RESIDENT_SEARCH_LENGTH)
    .optional()
    .catch(undefined),
};

/**
 * §47's lifecycle as §52's filter offers it: the two states a reader chooses
 * between (#79).
 *
 * Two and not the three the column holds, and the reason is §52 rather than
 * what this phase happens to write: §52's own words are "Active/archived", and
 * these are them. `MERGED` is §44's controlled merge — a *duplicate* outcome,
 * which §52 lists separately as "Duplicate status" and #7 puts out of scope
 * until Phase 7 — so it is not one of the two states this filter is about.
 *
 * Neither state is one this phase can write, and that is not a reason to leave
 * either out: Phase 7 owns the archive and restore transitions, so the
 * archived set is empty until then, and a filter that is applied in SQL over
 * an empty set is the criterion met rather than a control that does nothing.
 * The consequence for the *rows* it answers with is in `residentLifecycle`.
 *
 * The closed set matters for the same reason `RESIDENT_SORTS` is closed: the
 * value reaches a `WHERE`. `src/modules/residents/repository.ts` maps it
 * totally, against the column's own enum, so a value added here that the
 * column does not hold is a compile error there.
 */
export const RESIDENT_LIST_STATUSES = ["ACTIVE", "ARCHIVED"] as const;

export type ResidentListStatus = (typeof RESIDENT_LIST_STATUSES)[number];

/**
 * **§52's filters** (#79) — what a staff member narrows the registry down to
 * before reading it.
 *
 * Every one of them is `optional().catch(undefined)` rather than defaulted,
 * because absence is the meaningful value: no filter is the whole registry
 * this reader can reach, which is not the same thing as any particular filter
 * value. And every one falls back to *absent* rather than to a 422, for the
 * reason the rest of this file gives — a hand-edited or stale address yields a
 * page rather than an error boundary.
 *
 * **The value sets are the domain's own, imported rather than restated.**
 * `sex` and `civilStatus` are §39's columns, `ageGroup` is §40's three groups,
 * and a second spelling of any of them here would be a filter that offers a
 * value the column cannot hold the day one of those tuples changes.
 *
 * **`ageGroup` is a group and not a range**, although a range is what reaches
 * SQL. §40's groups are derived from the date of birth against the
 * municipality's own thresholds and are stored nowhere (ADR-0020), so the
 * filter has to be translated — and it is translated by
 * `birthDateRangeForAgeGroup`, which is the same arithmetic the classification
 * on screen is read from (#75). That is what makes the filter and the label
 * agree by construction rather than by inspection. Carrying the *group* in the
 * address rather than a pair of dates is what keeps a shared link meaning
 * "the senior citizens" — and therefore still meaning it next year, and still
 * meaning it after an administrator moves the threshold (#76).
 *
 * **The two date ranges are calendar days**, both ends inclusive, each end
 * independently optional: `registeredFrom` with no `registeredTo` is
 * "everything since", which is how "registered this quarter" and "registered
 * since we started" are both one control. `z.iso.date()` checks the day as
 * well as the shape, so `2026-02-30` is absent rather than rolled forward the
 * way `new Date()` would roll it. They are read against the registry's
 * calendar and not the server's; `residentDayRange` in the repository is where
 * the one timezone in the registry is spent (§78, CODING_STANDARDS 8.1).
 *
 * A range written backwards — `registeredFrom` after `registeredTo` — is a
 * legitimate address meaning "no rows", and is answered with none rather than
 * refused or quietly swapped. Swapping would answer a question nobody asked,
 * and the empty page with both dates still in the controls is the reader's own
 * evidence of what they typed.
 *
 * **The fallback is the only place a filter's forgiveness reads as a
 * widening**, and it is worth naming: an unreadable `barangayId` becomes *no
 * barangay filter*, so a mangled shared link answers with the whole
 * municipality while its address still names a barangay. That is the same
 * trade #77 made for an unreadable `sort` — a page rather than a 422 — and it
 * is not a scope question: the tenant predicate and the actor's barangay are
 * the repository's and hold whatever this parse does (§14, §22.1). A filter
 * that refused instead would turn one stale character in a colleague's link
 * into an error screen.
 *
 * §52 also lists **"Minor"** and **"Senior citizen"**, and they are not fields
 * here: they are two of `ageGroup`'s three values (§40), so a filter for each
 * would be the same predicate reached by a second name — the argument
 * ADR-0020 makes about the sort key, applied to the filter. **"Duplicate
 * status"** is the one §52 names that is absent outright; #7 puts duplicate
 * detection in Phase 7, and this phase writes the normalized columns it will
 * use without matching on them.
 */
const RESIDENT_LIST_FILTERS = {
  /**
   * §52's barangay — a *filter*, never a scope.
   *
   * It narrows within `actorScoped`'s predicate and is dropped outright for an
   * actor whose scope already names one barangay, so nothing a barangay user
   * puts here changes their row set (§52, §61; `residentBarangayFilter`). A
   * `uuid()` and not a name, because it identifies a row of `barangays` and a
   * name is not unique across municipalities; an id belonging to another
   * municipality passes this parse and then matches nothing, because the
   * tenant predicate came first.
   */
  barangayId: z.uuid().optional().catch(undefined),
  ageGroup: z.enum(AGE_GROUPS).optional().catch(undefined),
  sex: z.enum(RESIDENT_SEXES).optional().catch(undefined),
  civilStatus: z.enum(CIVIL_STATUSES).optional().catch(undefined),
  registeredFrom: z.iso.date().optional().catch(undefined),
  registeredTo: z.iso.date().optional().catch(undefined),
  updatedFrom: z.iso.date().optional().catch(undefined),
  updatedTo: z.iso.date().optional().catch(undefined),
  status: z.enum(RESIDENT_LIST_STATUSES).optional().catch(undefined),
};

/**
 * §50's page of the registry, as one query string.
 *
 * Spread from the groups above, which is what made #78's term and #79's
 * filters an addition rather than a rewrite. The route parses this, and the
 * page parses the same schema for itself so that the address it renders links
 * from is the address the route answered.
 */
const residentListFields = z.object({
  ...RESIDENT_LIST_WINDOW,
  ...RESIDENT_LIST_ORDERING,
  ...RESIDENT_LIST_SEARCH,
  ...RESIDENT_LIST_FILTERS,
});

/**
 * The same fields, and **total**: there is no input at all that makes this
 * throw.
 *
 * Each field already falls back on its own, so the outer `.catch` is only
 * reached by something that is not an object of parameters — and it answers
 * with the first page rather than with a 500 in a route handler or an error
 * boundary on a page (CODING_STANDARDS 2.1). The fallback re-parses the empty
 * object rather than restating the defaults, so there is exactly one
 * declaration of what the first page is, and #78's and #79's fields inherit it
 * by being added above.
 */
export const residentListQuery = residentListFields.catch(() =>
  residentListFields.parse({}),
);

export type ResidentListQuery = z.infer<typeof residentListQuery>;

/**
 * §52's filter fields, by name — the list the address builder, the search
 * form's hidden inputs and the *Clear filters* control all walk (#79).
 *
 * A tuple rather than something derived from `RESIDENT_LIST_FILTERS`'s keys at
 * runtime, because the three callers need it as a *type* as well as a value:
 * `satisfies` below ties it to the query's own field names, so a filter added
 * to the group above and forgotten here is a compile error in the one place
 * that would otherwise show up as a filter that silently stops travelling
 * between pages.
 *
 * The window, the order and the term are deliberately absent: they are not
 * filters, and "clear the filters" must not clear the reader's sort or drop
 * their search term.
 */
export const RESIDENT_FILTER_FIELDS = [
  "barangayId",
  "ageGroup",
  "sex",
  "civilStatus",
  "registeredFrom",
  "registeredTo",
  "updatedFrom",
  "updatedTo",
  "status",
] as const satisfies readonly (keyof ResidentListQuery)[];

export type ResidentFilterField = (typeof RESIDENT_FILTER_FIELDS)[number];

/** Whether any of §52's filters is narrowing this query at all — what tells an
 * empty registry apart from a filter that matched nobody, and what decides
 * whether a *Clear filters* control has anything to do. */
export function residentFiltersApplied(query: ResidentListQuery): boolean {
  return RESIDENT_FILTER_FIELDS.some((field) => query[field] !== undefined);
}

/** The same query with every one of §52's filters dropped, and the window with
 * them — the address the *Clear filters* control links to. */
export function withoutResidentFilters(
  query: ResidentListQuery,
): ResidentListQuery {
  const cleared = { ...query };

  for (const field of RESIDENT_FILTER_FIELDS) {
    cleared[field] = undefined;
  }

  return cleared;
}
