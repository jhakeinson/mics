import { z } from "zod";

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
 * two tickets extend exactly this parse. #78 added §51's search term, and #79
 * adds §52's filters. Each is a group of fields spread into the object below,
 * so the addition is a spread and a constant rather than a rewrite — and the
 * default-bearing window keeps working underneath whatever is added.
 *
 * There is no `municipalityId` and no `barangayId` here, and their absence is
 * load-bearing: the municipality is the hostname-resolved tenant and the
 * barangay is the actor's own scope, both applied by the repository from the
 * resolved context (§14, §22.1, §61, CODING_STANDARDS 1.1, 1.2). zod strips
 * what the schema does not name, so a caller who appends either is appending
 * something that takes no part in the answer. #79 does add a barangay
 * *filter*, and it will narrow within the actor's scope rather than replace
 * it — a filter cannot widen what `actorScoped` already decided.
 *
 * This file imports zod and `./search`, which is pure, so #79's `"use client"`
 * filter controls may import it without pulling the repository and the
 * database driver into the browser bundle (CODING_STANDARDS 6.6). It is
 * separate from `./contract.ts` — the registration input — because the two
 * have no field in common and different lifetimes: one is what a clerk types
 * about a person, this is what a reader asks of a table.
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
 * §50's page of the registry, as one query string.
 *
 * Spread from the groups above so #79's filters are one more spread. The route
 * parses this, and the page parses the same schema for itself so that the
 * address it renders links from is the address the route answered.
 */
const residentListFields = z.object({
  ...RESIDENT_LIST_WINDOW,
  ...RESIDENT_LIST_ORDERING,
  ...RESIDENT_LIST_SEARCH,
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
