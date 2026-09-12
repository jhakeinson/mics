import { z } from "zod";

import { AUDIT_ACTIONS, AUDIT_ENTITY_TYPES } from "./contract";

/**
 * Which slice of the trail to answer with (PRD §46, §82; #106).
 *
 * Pure — zod and nothing else — for the reason `./contract.ts` gives: §46's
 * viewer renders its pagination links from the window it was served, and
 * reaching this through `@/modules/audit` would pull the repository and the
 * `pg` driver into the browser bundle (CODING_STANDARDS 6.6,
 * `tests/unit/client-server-boundary.test.ts`).
 *
 * Separate from `./contract.ts` because the two describe different things.
 * That one is the *vocabulary* an entry is rendered in and has no request
 * behind it; this is what one reader asked the trail for. §44's queue draws the
 * same line between `./contract.ts` and `./review-contract.ts`, for the same
 * reason.
 *
 * **A window and no order.** §46's trail has exactly one order — newest
 * first, which is the order `audit_logs_municipality_id_created_at_idx` exists
 * for (§83) — so an order in the address would be a parameter offering a
 * reader the oldest events of a trail that only grows.
 *
 * **The filters are here** (#107). Each is a further *field* on this object
 * and a further *condition* in the repository's `where`, never a replacement
 * for the predicate that is already there: the tenant and the actor's barangay
 * are applied before anything a caller sends and cannot be removed by it (§61,
 * CODING_STANDARDS 1.2). `auditTrailParams` in `src/app/audit/query.ts` is
 * what puts a field back into the address.
 *
 * There is no `municipalityId` here, and its absence is load-bearing: the
 * tenant is the hostname's (§14, CODING_STANDARDS 1.1), and zod strips what
 * the schema does not name, so one appended to the query string takes no part
 * in the answer.
 *
 * `barangayId` **is** here, and it is a *filter* rather than a scope — the
 * same distinction the whole of §52 rests on, read onto a different table. The
 * actor's scope is still the repository's, still taken from the resolved
 * context, and still applied first; this field is one more condition `and`-ed
 * inside it (§22.1, §61). What a barangay-scoped reader gets by naming another
 * barangay is therefore an empty page, which is `auditBarangayFilter`'s own
 * note and is the one place this contract's reading differs from the
 * registry's.
 */

/** One page, at the size the trail's rows are laid out for. */
export const DEFAULT_PAGE_SIZE = 20;

/**
 * §82's ceiling on one page.
 *
 * Enforced here **and again in the repository**, as every other paged read in
 * this codebase enforces its own: the ceiling is a property of the query
 * rather than of the request, so a caller reaching `listAuditLogs` by another
 * road — a report job, a later module — is bounded too.
 */
export const MAX_PAGE_SIZE = 100;

/**
 * Which slice of the trail to answer with.
 *
 * A page size above the ceiling falls back to the default rather than being
 * clamped to it, which is the answer every other unusable value gets here —
 * and the payload echoes back the window the query actually used, so the
 * caller can see what they were served.
 */
const AUDIT_TRAIL_WINDOW = {
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).catch(DEFAULT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).catch(0),
};

/* -------------------------------------------------------------------------
 * The actor filter
 * ---------------------------------------------------------------------- */

/**
 * Who an investigation is narrowing to (§46; #107).
 *
 * **Two kinds and not one**, which is the whole of the ticket's "filtering by
 * actor matches actor-less entries by the role they recorded rather than
 * dropping them". `audit_logs.actor_id` is nullable and a real population of
 * the trail is null: every writer before Phase 5 left it so, and Phase 3's
 * `branding.updated` entries are the ones a reader will actually meet — a
 * role, a correlation id, a diff, and no user row to name. An actor filter
 * whose values were users alone would make those entries unreachable the
 * moment anybody narrowed, which is an audit trail hiding the events it can
 * say least about.
 *
 * So the value set is a **union**, and the two kinds partition the trail
 * rather than overlapping it:
 *
 * - `USER` is `actor_id` resolving, inside this tenant, to the mirror row
 *   carrying that Clerk id.
 * - `ROLE` is `actor_id is null` **and** that recorded role — the entries
 *   nobody can be named for, grouped by the capacity they were performed in.
 *
 * The `ROLE` kind is deliberately *not* "every entry whose `actor_role` is
 * this". That reading would overlap the `USER` kind — a named municipal
 * administrator's entries carry the role too — so a reader picking
 * "Municipal Administrator" would be shown the very entries they had just
 * declined to narrow to, and the filter's options would no longer sum to the
 * trail. Reading it as the actor-less remainder is what makes every entry
 * match exactly one option, and it is what lets `listAuditActors` build the
 * option list from the trail itself without inventing a third category.
 *
 * (One shape escapes the partition and is deliberately not offered: an
 * `actor_id` that resolves to nobody in this tenant. The column carries no
 * foreign key, so a bad backfill could write one — `AuditActor`'s `ROLE_ONLY`
 * case exists to report it honestly — but no writer produces one, and making
 * the filter exact for it would put a `not in (this tenant's users)` on every
 * actor query to cover a row that should not exist.)
 *
 * A `clerkUserId` and not the mirror row's uuid, for #103's reason: a Clerk id
 * is what the reader is shown on every entry and therefore what a shared
 * address can be read back off, while the mirror's primary key is the
 * identifier #103 took off the wire. The repository resolves the one to the
 * other inside the tenant predicate.
 *
 * **The role is a string and not a closed set**, unlike `action` and
 * `entityType` below, and the asymmetry is the column's rather than an
 * oversight. `audit_logs.actor_role` is `text` precisely so it can hold the
 * capacity somebody held *at the time* (#103, and the column's own comment):
 * it carries §21.2's organization roles, §21.1's `super_admin` — which is not
 * an organization role at all and is written by `platformAuditContext` — and
 * whatever a role Clerk has since renamed was called. Checking the parameter
 * against today's matrix would make an entry written under yesterday's role
 * unfilterable, on the one surface whose job is to still be able to answer for
 * yesterday. A role nobody recorded matches nothing, which is the honest
 * answer and costs an index lookup.
 */
export type AuditActorFilter =
  | { readonly kind: "USER"; readonly clerkUserId: string }
  | { readonly kind: "ROLE"; readonly role: string };

/**
 * The two kinds as the address spells them, and the separator between a kind
 * and its value.
 *
 * One parameter carrying a tagged value rather than two parameters, because
 * two would need a rule for what `?actorUser=…&actorRole=…` means and there is
 * no useful answer: the kinds partition the entries, so asking for both at
 * once is asking for nothing. One field makes that unrepresentable rather than
 * answered arbitrarily.
 *
 * A colon because it is what the rest of this codebase already tags with —
 * §21.3's permissions are `org:audit:read` — and because it survives a query
 * string unescaped, so `?actor=role:org:municipal_admin` stays legible in a
 * link somebody pastes into a message.
 */
const ACTOR_FILTER_SEPARATOR = ":";
const ACTOR_FILTER_USER = "user";
const ACTOR_FILTER_ROLE = "role";

/**
 * A ceiling on the parameter, so an unbounded string never reaches a `where`.
 *
 * Generous rather than tight: a Clerk id is around thirty characters and a
 * role key under forty, and a value longer than this is not a truncated one to
 * be repaired but an address that was never produced by this application.
 */
const MAX_ACTOR_FILTER_LENGTH = 128;

/** The filter as the address carries it — the inverse of `parseAuditActorFilter`. */
export function auditActorFilterValue(filter: AuditActorFilter): string {
  return filter.kind === "USER"
    ? `${ACTOR_FILTER_USER}${ACTOR_FILTER_SEPARATOR}${filter.clerkUserId}`
    : `${ACTOR_FILTER_ROLE}${ACTOR_FILTER_SEPARATOR}${filter.role}`;
}

/**
 * The address's actor parameter, read back — or `null` when it is not one this
 * application wrote.
 *
 * Splits on the **first** separator only, because a role key contains its own:
 * `role:org:municipal_admin` is the `org:municipal_admin` role and not a
 * malformed anything.
 *
 * Total, and `null` rather than a throw, for the reason the schema below is
 * total: an unreadable parameter is *no filter*, not an error boundary. The
 * repository calls this as well as the parse — it is the one field whose
 * validity is a shape rather than a membership — so the two cannot disagree
 * about what a given string means.
 */
export function parseAuditActorFilter(value: string): AuditActorFilter | null {
  const separator = value.indexOf(ACTOR_FILTER_SEPARATOR);

  if (separator <= 0 || separator === value.length - 1) return null;

  const kind = value.slice(0, separator);
  const rest = value.slice(separator + 1);

  if (kind === ACTOR_FILTER_USER) return { kind: "USER", clerkUserId: rest };
  if (kind === ACTOR_FILTER_ROLE) return { kind: "ROLE", role: rest };

  return null;
}

/* -------------------------------------------------------------------------
 * The filters
 * ---------------------------------------------------------------------- */

/**
 * **§46's filters** (#107) — what an investigation narrows a chronological
 * wall down to before it is an answer.
 *
 * Every one of them is `optional().catch(undefined)` rather than defaulted,
 * because absence is the meaningful value: no filter is the whole trail this
 * reader can reach, which is not the same thing as any particular value of
 * one. And every one falls back to *absent* rather than to a 422, for the
 * reason the rest of this file gives — a hand-edited or stale address yields a
 * page rather than an error screen, and an investigation nobody can be locked
 * out of by a colleague's paste is the point.
 *
 * **The value sets are the trail's own, imported rather than restated.**
 * `action` and `entityType` are `./contract.ts`'s closed tuples — the same
 * ones the entries on screen are labelled from — so a filter cannot offer a
 * value no writer produces, and an action added to §37 is offered by being
 * declared once.
 *
 * **The fallback is where a filter's forgiveness reads as a widening**, and it
 * is worth naming: an unreadable `barangayId` becomes *no barangay filter*, so
 * a mangled link answers with more of the trail than its address names. That
 * is not a scope question — the tenant predicate and the actor's barangay are
 * the repository's and hold whatever this parse does (§14, §22.1) — and it is
 * the same trade #77 and #79 made for the registry.
 */
const AUDIT_TRAIL_FILTERS = {
  /**
   * Who acted: `user:<clerk id>` or `role:<role key>`. See `AuditActorFilter`
   * for why those are the two, and why they are one parameter.
   *
   * Checked for *shape* here and resolved in the repository, which is the
   * ordinary division: this file is pure and has no tenant, and whether a
   * Clerk id names anybody in this municipality is a question only a
   * tenant-scoped query may ask (§61, CODING_STANDARDS 1.2). A well-formed
   * value naming nobody is therefore a legitimate address that matches no row
   * — an empty page with the filter still on it, which is what #107 asks an
   * unmatched combination to look like.
   */
  actor: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ACTOR_FILTER_LENGTH)
    .refine((value) => parseAuditActorFilter(value) !== null)
    .optional()
    .catch(undefined),
  action: z.enum(AUDIT_ACTIONS).optional().catch(undefined),
  entityType: z.enum(AUDIT_ENTITY_TYPES).optional().catch(undefined),
  /**
   * §46's barangay — a *filter*, and for this table never a scope.
   *
   * A `uuid()` and not a name, because it identifies a row of `barangays` and
   * a name is not unique across municipalities; an id belonging to another
   * municipality passes this parse and then matches nothing, because the
   * tenant predicate came first (§15, §79, CODING_STANDARDS 7.2).
   */
  barangayId: z.uuid().optional().catch(undefined),
  /**
   * The recorded time, as a range of calendar days — both ends inclusive, each
   * end independently optional, so "since the first of the month" and "up to
   * the audit visit" are both one control.
   *
   * Days and not instants, because that is what a reader picking a date means
   * and what `type="date"` yields. `z.iso.date()` checks the day as well as
   * the shape, so `2026-02-30` is *no bound* rather than a date rolled forward
   * the way `new Date()` would roll it. `auditRecordedRange` in the repository
   * is where the day becomes an instant, against the same Philippine calendar
   * the entries' timestamps are printed in.
   *
   * A range written backwards is a legitimate address meaning "no entries" and
   * is answered with none rather than refused or quietly swapped: swapping
   * would answer a question nobody asked, and the empty page with both dates
   * still in the controls is the reader's own evidence of what they typed.
   */
  recordedFrom: z.iso.date().optional().catch(undefined),
  recordedTo: z.iso.date().optional().catch(undefined),
};

const auditTrailFields = z.object({
  ...AUDIT_TRAIL_WINDOW,
  ...AUDIT_TRAIL_FILTERS,
});

/**
 * The same fields, and **total**: there is no input at all that makes this
 * throw.
 *
 * Individually forgiving and total, exactly as §50's registry and §44's queue
 * are: each field carries its own `.catch` and the object carries one, so a
 * hand-edited or stale address yields the first page rather than an error
 * boundary (CODING_STANDARDS 2.1). An investigation nobody can be locked out
 * of by a colleague's paste is the point — the address is the state, and a
 * shared link that no longer parses should still open the trail.
 *
 * The fallback re-parses the empty object rather than restating the defaults,
 * so there is one declaration of what the first page is.
 */
export const auditTrailQuery = auditTrailFields.catch(() => auditTrailFields.parse({}));

export type AuditTrailQuery = z.infer<typeof auditTrailQuery>;

/**
 * §46's filter fields, by name — the list the address builder, the *Clear
 * filters* control and the repository's own "was anything narrowed?" all walk
 * (#107).
 *
 * A tuple rather than something derived from `AUDIT_TRAIL_FILTERS`'s keys at
 * runtime, because the callers need it as a *type* as well as a value:
 * `satisfies` ties it to the query's own field names, so a filter added to the
 * group above and forgotten here is a compile error in the one place that
 * would otherwise show up as a filter that silently stops travelling between
 * pages — a page two quietly holding entries page one did not.
 *
 * The window is deliberately absent: it is not a filter, and clearing the
 * filters must not be a second way of spelling "go to the first page" (though
 * it does that too, because narrowing differently is a different trail).
 */
export const AUDIT_FILTER_FIELDS = [
  "actor",
  "action",
  "entityType",
  "barangayId",
  "recordedFrom",
  "recordedTo",
] as const satisfies readonly (keyof AuditTrailQuery)[];

export type AuditFilterField = (typeof AUDIT_FILTER_FIELDS)[number];

/**
 * Whether any of §46's filters is narrowing this query at all.
 *
 * What tells an empty trail apart from a filter combination that matched
 * nothing — the difference between "nothing has happened here" and "widen what
 * you asked for", which is the one an investigator following a colleague's
 * link has no other way to diagnose (#107).
 */
export function auditFiltersApplied(query: AuditTrailQuery): boolean {
  return AUDIT_FILTER_FIELDS.some((field) => query[field] !== undefined);
}

/** The same query with every filter dropped — the address the *Clear filters*
 * control links to. The window goes back to the first page with them, because
 * page three of one narrowing is not page three of another. */
export function withoutAuditFilters(query: AuditTrailQuery): AuditTrailQuery {
  const cleared = { ...query, offset: 0 };

  for (const field of AUDIT_FILTER_FIELDS) {
    cleared[field] = undefined;
  }

  return cleared;
}
