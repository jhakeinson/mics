import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { auditLogs, users, type UserStatus } from "@/db/schema";
import { actorScoped, tenantOwned } from "@/db/tenant-scope";
/*
  The registry's calendar, imported rather than spelled again (#79, #107).

  §46's date filter is a range of *days* over a column of instants, which is
  the problem `@/modules/residents/calendar` was written for and the one place
  this application spends a timezone. A second `Asia/Manila` here would be a
  second answer to "which day is this entry on", and the two would disagree for
  the eight hours a day that separate Manila from UTC — a filter for "the 12th"
  quietly answering with part of the 11th, on a surface whose whole value is
  being able to say when something happened.

  The file imports nothing and is pure arithmetic over `YYYY-MM-DD`, so this is
  a narrow cross-module import of the kind `./contract.ts` already makes of
  `@/modules/residents/contract` — not a dependency on the registry.
*/
import { calendarDayStart, nextCalendarDayStart } from "@/modules/residents/calendar";
// A type, so nothing of `platform-route`'s Clerk read survives compilation —
// `./platform-context.ts` reaches for the same shape for the same reason. What
// it buys is the whole of §21.4 at this seam: the platform read below cannot be
// called with a tenant's context, and the tenant reads above cannot be called
// with a platform one.
import type { PlatformContext } from "@/lib/api/platform-route";
// The narrow file rather than the barrel, which is this one: `./contract.ts`
// is pure and holds the closed tuple of entity types, which is what makes a
// subject below nameable rather than spellable.
import type { AuditEntityType } from "./contract";
import type {
  ScopedRequestContext,
  TenantRequestContext,
} from "@/lib/auth/tenant-request-context";

import {
  MAX_PAGE_SIZE,
  parseAuditActorFilter,
  type AuditActorFilter,
  type AuditTrailQuery,
} from "./list-contract";

/**
 * Reading the tenant's audit trail (PRD §46).
 *
 * The first tenant-scoped repository, and the shape the rest follow. Two rules
 * are structural here rather than remembered:
 *
 * 1. Every function takes a `ScopedRequestContext` first, so one called without
 *    a tenant, or with an actor who has no scope, fails to compile (ADR-0002)
 *    — and the tenant it filters by is the hostname-resolved one, never an id
 *    the caller passed (§14, CODING_STANDARDS 1.1).
 * 2. The predicate is applied *here*, from `@/db/tenant-scope` and never
 *    written by hand, so a caller cannot forget it (§61,
 *    CODING_STANDARDS 1.2, 1.3). No exported query omits the tenant and no
 *    parameter widens one. Its *actor's* half is `actorScoped` on both reads
 *    of the trail at large; `listEntityAuditLogs` is the single exception and
 *    argues for itself at its own docstring, because its caller has already
 *    proved the reader may open the record whose history it asks for.
 *
 * A row belonging to another municipality is therefore not refused — it is
 * simply not in the result, exactly as an id that names no row is not. The two
 * are indistinguishable to the caller because they are the same answer
 * (§15, §79, CODING_STANDARDS 7.2).
 *
 * Still no update and no delete: the trail is append-only through application
 * code (CODING_STANDARDS 4.6), and adding a reader does not change that.
 */

/**
 * Who acted, as far as this tenant can honestly say (§46, #103).
 *
 * Three cases and no fourth, because `audit_logs.actor_id` answers three
 * different questions with a nullable uuid and a reader has to tell them
 * apart. A discriminated union rather than a nullable identifier: a renderer
 * that forgets a case is a compile error, and there is no shape in which an
 * unresolved actor can be printed as an empty name.
 *
 * `USER` carries `clerkUserId` and not a name, which is the whole of what the
 * mirror knows. §16.2 mirrors Clerk's assertions about a *membership*; the
 * person's name and email are Clerk's own user record and this table has never
 * held them, which is why §56's staff list shows the same identifier and says
 * so at `src/app/settings/users/user-table.tsx`. Resolving a name here would
 * mean a Clerk API call per page of history, and the entry would still be
 * unattributable for anyone Clerk has since deleted.
 *
 * `status` comes from the mirror row as it stands *now* — unlike
 * `AuditEntry.actorRole`, which is the row's own snapshot. That is the correct
 * reading of each: the role is what §46 asks to be preserved, while "this
 * account has since been deactivated" is a fact about the account today and is
 * exactly what a reader of an old entry wants to be told (§56.2).
 *
 * The actor's *barangay* is deliberately not here. It had no reader, and the
 * entry already carries `barangayId` — the barangay the event belongs to,
 * which is the one a reader of this trail is asking about. Publishing where
 * the actor is posted as well would be a second fact nobody requested, on a
 * surface §73 asks to be minimal. A later ticket that needs it should add it
 * back with the reader that wants it.
 */
export type AuditActor =
  /**
   * The row named a user, and this tenant's mirror has them.
   *
   * The mirror row's own uuid is deliberately *not* here. It is what the join
   * matched on, and putting it back on the wire under a new name would be the
   * primary key #103 is replacing, reintroduced.
   */
  | {
      readonly kind: "USER";
      readonly clerkUserId: string;
      readonly status: UserStatus;
    }
  /**
   * Somebody acted, and this tenant cannot say who — only, at most, the role
   * the row recorded.
   *
   * Two populations arrive here and the reader is told the same thing about
   * both, because it *is* the same thing. Every writer before Phase 5 left
   * `actor_id` null — Phase 3's `branding.updated` rows are a real population
   * of that shape — and they cannot be backfilled, because the Clerk id was
   * never recorded on the row. And an `actor_id` that resolves to nothing in
   * *this* tenant lands here too: the column carries no foreign key, so a bad
   * backfill or a bug elsewhere could name another municipality's user, and
   * the resolution below is inside the tenant predicate precisely so that such
   * an id yields no one rather than a stranger (§15, §79,
   * CODING_STANDARDS 7.2).
   *
   * The role itself is on the entry, not here: it is recorded whether or not
   * an actor resolved, so duplicating it into one branch of this union would
   * be the copy that drifts. Which also means this case can carry no role at
   * all — an unresolvable `actor_id` on a row that recorded no role — and it
   * is still this case rather than `SYSTEM`: a person acted, and saying the
   * system did would be a false statement in an audit trail rather than a
   * missing one.
   */
  | { readonly kind: "ROLE_ONLY" }
  /**
   * Nobody acted — a webhook, a job, the system itself (§37). The row recorded
   * neither an actor nor a capacity, so there is nothing to attribute and the
   * reader says so rather than reporting an unknown user.
   *
   * No writer produces one today, and that is worth knowing rather than
   * hiding: a webhook that acts *on somebody's behalf* records them, which is
   * why `user_invitation.scope_dropped` names the platform administrator who
   * invited and the role they held (#68) and reads as `ROLE_ONLY` rather than
   * as the system. This case is what an unattended job would write — both
   * columns are nullable, and `AuditRequestContext` allows it — and it exists
   * so the reader has an honest answer the day one does, rather than calling
   * it an unknown user.
   */
  | { readonly kind: "SYSTEM" };

/**
 * One audit event, as this phase reports it.
 *
 * The three diff columns are projected here and are **raw** — the keys and
 * values the writing module put in them, in the database's vocabulary. That is
 * deliberate and is where the labelling is *not*: turning `dateOfBirth` into
 * "Date of birth" and deciding which fields a given reader may be served needs
 * the reader, and a repository has none (#104). `renderAuditChanges` in
 * `./contract.ts` does both, at serialisation, and
 * `src/app/api/audit-logs/payload.ts` is the only caller — so no route can put
 * these three on the wire by forgetting to render them.
 *
 * They are a diff and never a snapshot: `buildAuditDiff` writes only the keys
 * that moved (`./diff.ts`), so an entry carries its changed fields and not a
 * copy of the record (§46).
 *
 * `actorRole` is the row's own column and is never looked up. §46 wants the
 * role the actor held *at the time*, which is why `audit_logs.actor_role` is
 * text rather than a reference to a mutable role — see that column's comment.
 * Reading it off `users.role` through the join below would silently rewrite
 * every old entry each time somebody is promoted, which is the bug the column
 * exists to prevent (#103).
 */
export type AuditEntry = {
  id: string;
  entityType: string;
  entityId: string | null;
  action: string;
  actor: AuditActor;
  actorRole: string | null;
  barangayId: string | null;
  correlationId: string | null;
  createdAt: Date;
  /**
   * The two jsonb columns as they were stored, and `unknown` rather than a
   * record type: nothing checks what a jsonb column holds, so claiming a shape
   * here would be a cast dressed as a projection. The renderer narrows it
   * once, where the values are read.
   */
  previousValues: unknown;
  newValues: unknown;
  /**
   * The row's own statement of what moved, and the key list the renderer
   * iterates. Null for an event that changed no field — `writeAuditLog`
   * accepts a null diff, because §46 records that an actor invoked a mutation
   * even when the mutation moved nothing.
   */
  changedFields: string[] | null;
};

/**
 * The entry's own columns — the half of the projection every read shares,
 * whether or not it has a tenant to resolve an actor in (#108).
 *
 * `actorId` is among them and is deliberately not among `AuditEntry`'s. A
 * primary key is what #103 is replacing — a reader identifies a person, and a
 * uuid that may name nobody reachable is not one — but *whether the row named
 * anybody* is the difference between `ROLE_ONLY` and `SYSTEM`, so the column
 * is read here and consumed by `actorOf` alone. `toEntry` builds the entry
 * field by field, which is what keeps it off the wire.
 */
const ROW_COLUMNS = {
  id: auditLogs.id,
  entityType: auditLogs.entityType,
  entityId: auditLogs.entityId,
  action: auditLogs.action,
  actorId: auditLogs.actorId,
  actorRole: auditLogs.actorRole,
  barangayId: auditLogs.barangayId,
  correlationId: auditLogs.correlationId,
  createdAt: auditLogs.createdAt,
  previousValues: auditLogs.previousValues,
  newValues: auditLogs.newValues,
  changedFields: auditLogs.changedFields,
};

/**
 * The mirror's answer about the actor — the half that only exists where
 * `actorJoin` put `users` in the statement.
 *
 * Its own constant rather than three more keys above, because the platform read
 * has no such join: drizzle refuses a projection naming a table the query does
 * not include, so these three and the join that fills them can only be used
 * together. That is the property this file wanted anyway, now enforced by the
 * query builder rather than by remembering.
 */
const ACTOR_COLUMNS = {
  // Selected to answer "did the join match?", and for nothing else — see the
  // `USER` case's comment.
  actorUserId: users.id,
  actorClerkUserId: users.clerkUserId,
  actorStatus: users.status,
};

/** Both halves: what a read with the actor join selects. */
const ENTRY_COLUMNS = { ...ROW_COLUMNS, ...ACTOR_COLUMNS };

type EntryRow = Omit<AuditEntry, "actor"> & {
  actorId: string | null;
  actorUserId: string | null;
  actorClerkUserId: string | null;
  actorStatus: UserStatus | null;
};

/**
 * The join that resolves an entry's actor — the whole of #103's "within the
 * same tenant predicate that produced the entries".
 *
 * `tenantOwned` and never a bare `eq(users.id, …)`, because `audit_logs` has no
 * foreign key to `users` and so an `actor_id` naming another municipality's
 * member is a row the database would happily store. Carrying the predicate in
 * the `on` clause is what makes such an id resolve to nothing instead of to a
 * stranger, and it is the predicate from `@/db/tenant-scope` rather than one
 * written here (§61, CODING_STANDARDS 1.2).
 *
 * `tenantOwned` and not `actorScoped`, which is the deliberate half. The
 * *entries* are narrowed by the reader's scope — that is the `where` below.
 * The actor is a different question: a municipal administrator has no
 * barangay, so resolving through the reader's barangay predicate would leave
 * every entry they wrote anonymous to the barangay staff reading their own
 * records. `listMunicipalityUsers` joins the actor's barangay the same way,
 * for the same reason.
 *
 * A `left` join, so an entry with no actor is reported rather than dropped —
 * §46's null `actor_id` is the ordinary case, not corruption. `users.id` is
 * the primary key, so the join matches at most once and cannot multiply a
 * page's rows.
 */
function actorJoin(context: TenantRequestContext): SQL {
  return tenantOwned(context, users, eq(users.id, auditLogs.actorId));
}

/**
 * The two reads' common half, so the three `users` columns in the projection
 * and the join that fills them cannot be separated. A third reader chains its
 * own `where` off this rather than assembling a select that compiles happily
 * with the join left out and reports every actor as absent.
 */
function selectEntries(context: TenantRequestContext, db: SchemaDatabase) {
  return db.select(ENTRY_COLUMNS).from(auditLogs).leftJoin(users, actorJoin(context));
}

/**
 * The only place the three cases are decided, so the list route and the
 * single-entry route cannot answer the same row differently.
 *
 * `SYSTEM` is the narrowest of them on purpose: it needs the row to have named
 * neither an actor nor a role. Falling back to it whenever the join missed
 * would report an `actor_id` this tenant cannot resolve as an event nobody
 * performed, which is a claim the row does not support.
 *
 * The three-way null check is TypeScript narrowing over a left join, not
 * defensiveness: `clerk_user_id` and `status` are `notNull` in
 * `src/db/schema/users.ts`, so they are null together with `users.id` or not
 * at all.
 */
function actorOf(row: EntryRow): AuditActor {
  if (row.actorUserId !== null && row.actorClerkUserId !== null && row.actorStatus !== null) {
    return {
      kind: "USER",
      clerkUserId: row.actorClerkUserId,
      status: row.actorStatus,
    };
  }

  return row.actorId === null && row.actorRole === null
    ? { kind: "SYSTEM" }
    : { kind: "ROLE_ONLY" };
}

/**
 * Field by field rather than by spreading the row and dropping the join's
 * columns: the entry is what a route serializes, so the three columns the
 * resolution selected must not be able to reach the wire by being forgotten in
 * a rest pattern.
 */
function toEntry(row: EntryRow): AuditEntry {
  return {
    id: row.id,
    entityType: row.entityType,
    entityId: row.entityId,
    action: row.action,
    actor: actorOf(row),
    actorRole: row.actorRole,
    barangayId: row.barangayId,
    correlationId: row.correlationId,
    createdAt: row.createdAt,
    previousValues: row.previousValues,
    newValues: row.newValues,
    changedFields: row.changedFields,
  };
}

/* -------------------------------------------------------------------------
 * §46's filters (#107)
 * ---------------------------------------------------------------------- */

/**
 * Every filter on a trail query, as conditions (§46; #107).
 *
 * **Conditions and not a `where`**, which is the whole shape of this file's
 * answer to "can a filter widen the row set?". What comes back here is a list
 * to hand to `actorScoped` as its variadic tail: the tenant predicate and the
 * actor's barangay are applied by that function, before and around these, and
 * there is no value any of them can take that removes either (§61,
 * CODING_STANDARDS 1.2). A filter can only ever cut into what the scope
 * already allows.
 *
 * **Exported for #108's platform trail**, which pages and filters as this one
 * does over a set of entries that belongs to no municipality. Everything here
 * is a condition on `audit_logs`' own columns and nothing reads a tenant, so
 * the platform reader composes these with *its* predicate rather than with a
 * copy of these six rules. The one exception is the actor filter's user
 * branch, which has to resolve a Clerk id against the users mirror and so
 * takes a subquery from its caller — see `auditActorFilter`.
 *
 * The `undefined`s are deliberate and are not holes: `and()` drops them, so an
 * absent filter contributes nothing rather than a clause that is always true.
 */
export function auditTrailConditions(
  query: AuditTrailQuery,
  /**
   * The `actor_id`s a `user:` filter resolved to, inside the caller's own
   * tenant predicate — empty when it named nobody, and unused when the filter
   * is a bare role or absent. `resolveAuditActorFilter` is what produces it
   * for a tenant-scoped caller.
   *
   * **Resolved values and not a subquery**, which is the difference between an
   * index the planner can use and one it cannot. Written as
   * `actor_id in (select id from users where …)`, PostgreSQL plans the `in` as
   * a join and drives it from `audit_logs` — so the actor is a `Join Filter`
   * over the newest-first index rather than an index condition on
   * `audit_logs_municipality_actor_idx`, and one person's page costs a walk
   * back through everybody's. `tests/scale/audit-filter-scale.test.ts` read
   * that plan before this argument was a list. With the uuid in hand the
   * predicate is an equality the index answers directly.
   */
  actorIds: readonly string[],
): (SQL | undefined)[] {
  return [
    auditActorFilter(query.actor, actorIds),
    query.action === undefined ? undefined : eq(auditLogs.action, query.action),
    query.entityType === undefined
      ? undefined
      : eq(auditLogs.entityType, query.entityType),
    auditBarangayFilter(query.barangayId),
    auditRecordedRange(query.recordedFrom, query.recordedTo),
  ];
}

/**
 * The actor filter's two branches (§46; #107).
 *
 * `AuditActorFilter` argues why there are two and why they partition the
 * trail; this is the SQL each becomes, and the branch is the point:
 *
 * - **A user** is `actor_id in (the mirror rows this tenant has for that Clerk
 *   id)`. A subquery rather than a join condition, so `audit_logs` stays alone
 *   on the outside of the plan and `audit_logs_municipality_actor_idx` serves
 *   the equality; the resolution carries its own tenant predicate, which is
 *   what makes a Clerk id belonging to another municipality's member resolve
 *   to nobody rather than to a stranger (§15, §79, CODING_STANDARDS 7.2).
 * - **A role** is `actor_id is null and actor_role = …` — the entries nobody
 *   can be named for, matched by the capacity they recorded rather than
 *   dropped. `is null` is an ordinary indexable btree condition on the same
 *   leg of the same index, so this branch is served by it too.
 *
 * A value that is well-formed but names nobody is answered with no rows and
 * never with the unfiltered trail. That is what the `USER` branch's `null`
 * subquery means, and it is the honest answer: the reader asked for one
 * person's entries, and there are none.
 *
 * An *unparseable* value is a different thing and is already gone by here —
 * `auditTrailQuery` refuses the shape and the field falls back to absent, so
 * `undefined` below is "no actor filter" and never "an actor filter nobody
 * could read".
 */
function auditActorFilter(
  actor: string | undefined,
  actorIds: readonly string[],
): SQL | undefined {
  if (actor === undefined) return undefined;

  // Re-parsed rather than carried as a structure on the query, because the
  // query is what the address is written back from and a structure would have
  // to be re-serialized there. `parseAuditActorFilter` is the one reading of
  // the string and every caller uses it, so they cannot disagree.
  const parsed: AuditActorFilter | null = parseAuditActorFilter(actor);

  if (parsed === null) return undefined;

  if (parsed.kind === "ROLE") {
    return and(isNull(auditLogs.actorId), eq(auditLogs.actorRole, parsed.role));
  }

  // A condition that matches nothing, and never no condition: a Clerk id this
  // tenant cannot resolve has to answer with no entries, and an absent
  // predicate would answer with every entry the scope allows — a filter
  // widening its own result, which is the one failure mode this whole file is
  // shaped to make unreachable.
  return actorIds.length === 0 ? NO_ENTRIES : inArray(auditLogs.actorId, [...actorIds]);
}

/**
 * A condition that matches nothing, written as a predicate the planner can
 * prove false rather than as a comparison against a sentinel id.
 *
 * `entity_type` is `notNull`, so `is null` is false for every row of the table
 * — which is a statement about the schema and not about the data, and is
 * therefore still true of a trail somebody has loaded with anything.
 */
const NO_ENTRIES: SQL = isNull(auditLogs.entityType);

/**
 * §46's barangay filter — and **the one place this table's reading differs
 * from the registry's** (#79, #107).
 *
 * `residentBarangayFilter` drops §52's barangay filter outright for an actor
 * whose scope already names one, so a barangay employee following a
 * colleague's link sees their own barangay's residents rather than a blank
 * page they would read as a fault. This one does not: it is `and`-ed on for
 * every reader, so a barangay-scoped actor who names another barangay is
 * answered with **no entries**.
 *
 * The difference is the surface rather than an inconsistency. A registry is a
 * roster somebody is working from and an empty one reads as a broken page; a
 * trail is evidence, and an investigator who asked for another unit's entries
 * has to be told they got none rather than quietly handed their own — an
 * emptied page whose address still says `barangayId=<the other one>` is the
 * reader's own proof of what they asked and what the answer was, which is
 * exactly what #107 means by "an empty page that still shows what was asked".
 *
 * **Nothing about tenancy rests on this either way**, and saying so is the
 * point: `actorScoped` has already added `barangay_id = <the actor's>`, so
 * intersecting it with another barangay's id could only ever produce no rows.
 * This decides what an out-of-scope filter *reads* as, not what it can reach —
 * and the screen matches it by offering the selector only to a
 * municipality-wide reader, while the route refuses independently of the
 * screen either way (CODING_STANDARDS 1.6).
 */
function auditBarangayFilter(barangayId: string | undefined): SQL | undefined {
  return barangayId === undefined ? undefined : eq(auditLogs.barangayId, barangayId);
}

/**
 * §46's date range: an inclusive range of calendar days over a column of
 * instants (#107).
 *
 * **"Inclusive of its bounds, in a way a reader can predict"** is the
 * criterion, and it is three decisions rather than one.
 *
 * *Which calendar.* The day is read in `Asia/Manila`, which is the zone the
 * entries' own timestamps are printed in on screen — so a reader who picks the
 * 12th gets the entries whose displayed time says the 12th, which is the only
 * definition of predictable that survives contact with a reader who is
 * checking. The zone is `@/modules/residents/calendar`'s and is spent there
 * once for the whole application; see the import's note.
 *
 * *Which comparison.* The lower bound is `>= the opening day's midnight` and
 * the upper is `< the day after the closing day's midnight`. The asymmetry is
 * what makes both ends inclusive over an instant: an entry recorded at 14:30
 * on the closing day is inside the range the reader asked for, and
 * `created_at <= '2026-09-12'` would exclude it along with everything else
 * recorded after that midnight — the bug this shape exists to avoid.
 *
 * *Where the arithmetic happens.* Both bounds are `Date` parameters the driver
 * binds, so `created_at` stays bare on the left of the comparison and the
 * `created_at` leg of every index on this table can serve it. A range written
 * as `date(created_at) = '2026-09-12'` would be a function applied to the
 * column, which is the one shape of predicate that cannot be index-backed at
 * §82's scale.
 *
 * Either end alone is a range, and a range written backwards matches nothing
 * and is left to say so.
 */
function auditRecordedRange(from: string | undefined, to: string | undefined): SQL | undefined {
  return and(
    from === undefined ? undefined : gte(auditLogs.createdAt, calendarDayStart(from)),
    to === undefined ? undefined : lt(auditLogs.createdAt, nextCalendarDayStart(to)),
  );
}

/**
 * The `actor_id`s a `user:` filter means **inside this tenant** — the
 * resolution `auditTrailConditions` takes as an argument (#107).
 *
 * Private, and the asymmetry with `auditTrailConditions` beside it is
 * deliberate: the conditions are over `audit_logs`' own columns and belong to
 * any caller, while this resolution is a *tenant's* — it takes a
 * `TenantRequestContext` — so ticket 108's platform trail, which has none, has
 * to answer the same question its own way rather than reach for this.
 *
 * A statement of its own rather than a subquery inside the trail query, for
 * the reason `auditTrailConditions` gives: the planner cannot turn a subquery
 * into an index condition, so the whole point of
 * `audit_logs_municipality_actor_idx` is lost by composing the two. It is one
 * extra round trip, and only when the filter is a named person — a lookup on
 * `users_clerk_user_id_idx` returning at most one row.
 *
 * `tenantOwned`, for `actorJoin`'s reason: `audit_logs.actor_id` has no
 * foreign key, so an unscoped resolution could name another municipality's
 * member and hand this reader their entries. The predicate is
 * `@/db/tenant-scope`'s and not one written here (§61, CODING_STANDARDS 1.2).
 *
 * `tenantOwned` and not `actorScoped`, which is the same deliberate half
 * `actorJoin` takes: the *entries* are narrowed by the reader's scope, and the
 * actor is a different question — a municipal administrator has no barangay,
 * so resolving through a barangay reader's own predicate would make every
 * entry that administrator wrote unfilterable for the staff reading their own
 * records.
 *
 * An array rather than a single id because the mirror's uniqueness is
 * `(clerk_org_id, clerk_user_id)` rather than `clerk_user_id` alone: within one
 * tenant it yields at most one row, and a list is what says so without
 * asserting it.
 */
async function resolveAuditActorFilter(
  context: TenantRequestContext,
  db: SchemaDatabase,
  actor: string | undefined,
): Promise<string[]> {
  const parsed = actor === undefined ? null : parseAuditActorFilter(actor);

  // Nothing to resolve: no filter, an unreadable one, or the role branch,
  // which names nobody by design.
  if (parsed === null || parsed.kind !== "USER") return [];

  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(tenantOwned(context, users, eq(users.clerkUserId, parsed.clerkUserId)));

  return rows.map((row) => row.id);
}

/**
 * One option of §46's actor filter: somebody the trail names, or a capacity it
 * records with no name behind it (#107).
 *
 * `AuditActorFilter`'s two kinds, as the roster answers them. A `USER` carries
 * the role the trail most recently recorded them in — `null` when it recorded
 * none — so the screen can say *who* and *as what* without a second lookup;
 * that is a label rather than part of the filter, which matches on the person
 * alone and therefore finds the entries they wrote in every capacity they have
 * held.
 */
export type AuditActorOption =
  | { readonly kind: "USER"; readonly clerkUserId: string; readonly role: string | null }
  | { readonly kind: "ROLE"; readonly role: string };

/**
 * Who appears in this reader's trail — the value set §46's actor filter is
 * chosen from (#107).
 *
 * **Built from the trail and not from the staff roster**, which is an
 * authorization decision rather than a convenience. §21.3 gives
 * `org:municipal_employee` `org:audit:read` and *not* `org:user:read`, so
 * answering this from the users mirror would hand an actor who may not read
 * §56's staff list the municipality's whole roster through a filter control
 * (CODING_STANDARDS 1.6, 7.2). Every option below is an actor this reader is
 * already shown on an entry of their own scoped trail, so the list discloses
 * nothing the page does not.
 *
 * **It is scoped exactly as the entries are.** `actorScoped`, so a barangay
 * administrator is offered the people who acted in their barangay and a
 * municipality-wide reader the municipality's — which also means the filter
 * cannot be used to learn that somebody exists elsewhere.
 *
 * **It agrees with the filter by construction.** A row whose `actor_id`
 * resolved becomes a `USER` option and is matched by `actor_id in (…)`; a row
 * whose `actor_id` is null becomes a `ROLE` option and is matched by
 * `actor_id is null and actor_role = …`. The one shape that is neither — an
 * `actor_id` this tenant cannot resolve — is deliberately offered as no option
 * at all, because the filter has no branch for it (`AuditActorFilter`); it is a
 * row no writer produces, and the entries themselves still report it honestly
 * as `ROLE_ONLY`.
 *
 * **What it costs, said plainly.** The distinct is over the reader's whole
 * scoped trail rather than over a page, so this is the one read on §46's
 * viewer whose cost grows with the trail rather than with the page.
 * PostgreSQL has no loose index scan, so a handful of distinct actors still
 * costs a pass over the tenant's entries — but a pass over an *index* and not
 * the table, which is what the two statements below are for; the resolution
 * after them is a single `in` over the mirror's own index and is bounded by
 * the number of people. `tests/scale/audit-filter-scale.test.ts` reads the
 * plans and the clock rather than trusting this paragraph. The whole thing
 * runs concurrently with the page it decorates, so it costs no round trip of
 * its own.
 */
export async function listAuditActors(
  context: ScopedRequestContext,
  db: SchemaDatabase,
): Promise<AuditActorOption[]> {
  const where = actorScoped(context, auditLogs);
  /*
    Two statements and not one distinct over `(actor_id, actor_role)`, and the
    split is what keeps both inside an index.

    `actor_role` is in no index — deliberately, see
    `audit_logs_municipality_actor_idx` — so a distinct over the pair has to
    read the heap, and PostgreSQL answers it with a parallel sequential scan of
    the *whole table*, this tenant's rows and every other tenant's alike. Asked
    separately, each half is the tenant's own slice of an index: the first
    selects only indexed columns and is index-only, and the second is bounded
    to the `actor_id is null` range, which is the small one.

    Issued concurrently, so the split costs no round trip.
  */
  const [attributed, capacities] = await Promise.all([
    db
      .selectDistinct({ actorId: auditLogs.actorId })
      .from(auditLogs)
      .where(and(where, isNotNull(auditLogs.actorId))),
    db
      .selectDistinct({ actorRole: auditLogs.actorRole })
      .from(auditLogs)
      .where(and(where, isNull(auditLogs.actorId), isNotNull(auditLogs.actorRole))),
  ]);

  const actorIds = attributed
    .map((row) => row.actorId)
    .filter((actorId): actorId is string => actorId !== null);

  // One statement for every actor on the trail rather than one per actor, and
  // skipped entirely when the trail names none. The predicate is the tenant's
  // own, for `resolveAuditActorFilter`'s reason — which is also what silently
  // drops an `actor_id` this tenant cannot resolve, the one shape the filter
  // has no branch for (`AuditActorFilter`).
  const mirrored =
    actorIds.length === 0
      ? []
      : await db
          .select({ id: users.id, clerkUserId: users.clerkUserId, role: users.role })
          .from(users)
          .where(tenantOwned(context, users, inArray(users.id, actorIds)));

  const options: AuditActorOption[] = [
    ...mirrored.map(
      (row): AuditActorOption => ({
        kind: "USER",
        clerkUserId: row.clerkUserId,
        /*
          The mirror's *current* role rather than one of the trail's snapshots,
          and the difference is deliberate. An entry's `actor_role` is what
          §46 preserves about that event and is on the entry; this is a label
          on a control, and the useful label for "narrow to this person" is the
          capacity they hold now. Reading it off the trail would also have to
          choose between the several roles somebody promoted mid-phase appears
          under, which is a choice with no right answer and no reader.
        */
        role: row.role,
      }),
    ),
    ...capacities.flatMap((row): AuditActorOption[] =>
      // An entry recording neither an actor nor a role is `SYSTEM` (`actorOf`)
      // and is not something to narrow by: there is no person to ask about,
      // and the option would be the absence of information dressed as a
      // choice. The `is not null` above is what removes it.
      row.actorRole === null ? [] : [{ kind: "ROLE", role: row.actorRole }],
    ),
  ];

  /*
    Sorted here rather than in the query, because the order a reader wants is
    over the *options* and not over the rows they were derived from: the named
    people first and alphabetically by the identifier they are shown under,
    then the unattributed capacities. Sorting in SQL would order by `actor_id`
    — a uuid nobody sees — and the resolution that turns it into a Clerk id
    happens after.
  */
  return options.sort(compareActorOptions);
}

function compareActorOptions(left: AuditActorOption, right: AuditActorOption): number {
  if (left.kind !== right.kind) return left.kind === "USER" ? -1 : 1;

  const leftKey = left.kind === "USER" ? left.clerkUserId : left.role;
  const rightKey = right.kind === "USER" ? right.clerkUserId : right.role;

  return leftKey.localeCompare(rightKey);
}

/**
 * One page of the trail, and how much trail there is behind it (§46, §82).
 *
 * The window is reported back rather than left implicit, for the reason
 * `UserListPayload` gives: §82's ceiling is re-applied here, so the values the
 * caller sent may not be the values the query used, and the pager has to
 * describe the page that was *served*.
 *
 * `total` is counted in the database beside the window rather than derived
 * from the page, because a page cannot know whether there is another one —
 * and an investigation that cannot tell a trail of thirty events from one of
 * thirty thousand is not much of an investigation.
 */
export type AuditLogPage = {
  entries: AuditEntry[];
  total: number;
  limit: number;
  offset: number;
};

/**
 * **The one predicate every tenant-scoped read of the trail is built from**
 * (§46, §61, CODING_STANDARDS 1.2; #107, #133).
 *
 * The filters are the variadic tail and never the predicate itself:
 * `actorScoped` puts the tenant and the actor's barangay in front of them, so
 * there is no value of `query` that reaches a row outside this reader's
 * scope — a barangay-scoped reader naming another barangay gets the
 * intersection of two barangays, which is nothing (§22.1, §61).
 *
 * A function rather than three spellings of one `and(…)`, and #133 is what
 * made that worth extracting. §54's export of the trail must hold **the
 * viewer's rows for the same filters** and its entry must record **the count
 * of those rows**, which is three reads — the page, the file and the count —
 * of one set. Sharing the predicate is what makes that a property of the code
 * rather than three call sites that agree today; it is the same argument
 * `residentSelection` makes for the registry, and the same reason
 * `countResidentExport` builds its `where` from the function the stream does.
 */
async function auditTrailWhere(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: AuditTrailQuery,
): Promise<SQL | undefined> {
  return actorScoped(
    context,
    auditLogs,
    ...auditTrailConditions(query, await resolveAuditActorFilter(context, db, query.actor)),
  );
}

/**
 * The tenant's own audit events, newest first — the order
 * `audit_logs_municipality_id_created_at_idx` exists for (§83).
 *
 * The tiebreak is the id, which is UUID v7 and so orders by mint time
 * (ADR-0003): two rows written in the same transaction share a timestamp, and
 * a page boundary that fell between them would otherwise repeat or drop one.
 *
 * **The count is the same `where` as the page**, built once and used twice, so
 * the two cannot describe different row sets — a total computed over a wider
 * predicate than the rows would tell a barangay administrator how much of the
 * municipality's trail they are not being shown (§22.1, CODING_STANDARDS 7.2).
 *
 * **What the count costs, measured rather than assumed** (#80, #81's finding,
 * and `docs/runbooks/scale-proof.md`'s method). A total over a table that only
 * grows is exactly the shape that turned out to be a sequential scan for §50's
 * registry, so this one was read off `EXPLAIN` against 200,000 rows before it
 * was written. A municipality-wide reader's count *can* be served by
 * `audit_logs_municipality_id_created_at_idx` as an index-only scan with no
 * heap fetches — the index leads with `municipality_id`, so the predicate is
 * the whole of its condition — and the planner takes it once the table is
 * large enough for that to be the cheaper plan. Below that it prefers a
 * parallel sequential scan, which is the planner being right about a table
 * that fits in shared buffers rather than an index that is missing. Either way
 * the cost is the tenant's own entries and never the platform's, which is the
 * property that matters and the one #81 had to add an index to obtain.
 *
 * A barangay-scoped reader's count adds `barangay_id`, which **#107 indexed**:
 * `audit_logs_municipality_barangay_idx` leads with the tenant and follows
 * with the unit, so their page and the total beside it are one index condition
 * rather than a filter over the municipality's whole trail. That index exists
 * for the barangay *filter* and serves the barangay *scope* with it, which is
 * the argument for spending a write on an append-only table — see the schema.
 *
 * The query carries the window and, from #107, the filters. It is one
 * argument rather than several so that a filter added to `AuditTrailQuery`
 * reaches here by being declared — and the conditions it becomes are further
 * arguments to `actorScoped`, never a replacement for it: the tenant and the
 * actor's barangay are applied first and no filter can remove them (§61,
 * CODING_STANDARDS 1.2).
 *
 * **A filter added here has to be added to `listPlatformAuditLogs` too**, which
 * takes the same query and must page and narrow alike (#108's sixth criterion).
 * The two are deliberately not folded into one function: the predicate is the
 * whole difference between them and sharing a body is how a predicate ends up
 * as a parameter.
 */
export async function listAuditLogs(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: AuditTrailQuery,
): Promise<AuditLogPage> {
  const where = await auditTrailWhere(context, db, query);
  // Re-applied rather than trusted from the boundary, which is the one place
  // this deviates from CODING_STANDARDS 2.4: the ceiling is §82's property of
  // the query, not of the request, and a caller with no request behind it —
  // a report job, a later module — has no zod schema between it and here.
  const limit = Math.min(query.limit, MAX_PAGE_SIZE);

  const [rows, [counted]] = await Promise.all([
    // Once for the page, not once per entry (#103): the actor's resolution is
    // part of the statement that produced the rows, so a page of a hundred
    // entries costs the same one round trip a page of one does.
    selectEntries(context, db)
      .where(where)
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(limit)
      .offset(query.offset),
    // No join, deliberately: the actor's resolution is a `left` join on a
    // primary key and cannot change how many rows there are, so counting
    // through it would buy nothing and pay for it once per row.
    db.select({ total: count() }).from(auditLogs).where(where),
  ]);

  return {
    entries: rows.map(toEntry),
    total: Number(counted?.total ?? 0),
    limit,
    offset: query.offset,
  };
}

/* -------------------------------------------------------------------------
 * §54's export of the trail (#133)
 * ---------------------------------------------------------------------- */

/**
 * Entries per statement while the trail is streamed to a file.
 *
 * A thousand, for `RESIDENT_EXPORT_PAGE_SIZE`'s three reasons and one of its
 * own: an audit entry carries two `jsonb` columns, so a page of them is
 * heavier than a page of registry rows and a larger one would be a bigger
 * thing to hold for no gain. It is also the unit the *subject* resolution is
 * batched over — `resolveAuditSubjects` issues one statement per entity type
 * present on a page — so a page is the same shape of work the viewer already
 * does, once per page rather than once per entry (#103's rule, kept).
 *
 * Exported so a later scale proof can measure the page size the route actually
 * uses rather than one chosen to make a plan look good — which is what
 * `RESIDENT_EXPORT_PAGE_SIZE` is exported for and what
 * `docs/runbooks/scale-proof.md` records the method of.
 */
export const AUDIT_EXPORT_PAGE_SIZE = 1_000;

/**
 * **How many entries the export the next call opens will hold** (§46, §54;
 * #133's count, over the predicate the file is walked with).
 *
 * `auditTrailWhere`'s, built from the same `ScopedRequestContext` and the same
 * `AuditTrailQuery` that `streamAuditTrailPages` builds its own from — the
 * *same function*, not a second spelling that agrees today. So §46's filters,
 * the tenant predicate and the actor's barangay narrow the count exactly as
 * they narrow the file.
 *
 * **The window takes no part**, exactly as it takes none in the file: §54's
 * export is the whole filtered set, so `limit` and `offset` are not read here
 * and `listAuditLogs`'s `total` — which *is* this number — is the figure a
 * reader sees under the viewer's pager for the same filters.
 *
 * The count and the pages are separate statements and therefore separate
 * snapshots, which is the bounded inconsistency `streamAuditTrailPages`
 * already accepts for the keyset walk itself. It is narrower here than for the
 * registry, because the trail is append-only (CODING_STANDARDS 4.6): an entry
 * cannot change or disappear between the two, so the only divergence possible
 * is an entry appended between them.
 *
 * **Which direction that divergence runs is the route's choice, not this
 * function's**, and it is worth reading `src/app/api/audit-logs/export/route.ts`
 * for. That handler opens the walk *first* and counts second — the opposite of
 * ticket 132's order, so that the entry accounting for the release stays out of
 * the file it accounts for. The consequence is that an entry appended by
 * another request in that window is **counted and not in the file**, so the
 * recorded figure over-reports. Over-reporting is the safe direction for a
 * trail of releases, and it is the same direction ticket 132 chose for a
 * cancelled download.
 *
 * Once the walk has opened, anything appended is *newer* than its newest row
 * and is therefore ahead of a descending cursor — never reached, whatever the
 * count said.
 *
 * Reads open no transaction (CODING_STANDARDS 4.3; `neon-http` cannot open one
 * at all).
 */
export async function countAuditTrail(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: AuditTrailQuery,
): Promise<number> {
  const where = await auditTrailWhere(context, db, query);
  // No join: the actor's resolution is a left join on a primary key and cannot
  // change how many rows there are — `listAuditLogs`'s count says the same.
  const [counted] = await db.select({ total: count() }).from(auditLogs).where(where);

  return Number(counted?.total ?? 0);
}

/**
 * Where the keyset walk has got to: the last entry of the last page, by the
 * two columns the trail is ordered on.
 *
 * Both of them, because `created_at` alone is not unique — two rows written in
 * one transaction share a timestamp, and a cursor on the timestamp alone would
 * either repeat them or drop one at every page boundary. The id is UUID v7 and
 * so orders by mint time (ADR-0003), which is what makes it a *tiebreak* and
 * not an arbitrary second key.
 */
type AuditCursor = {
  /**
   * `created_at` **as PostgreSQL printed it**, and never as a `Date`.
   *
   * The column is `timestamp with time zone` at the default microsecond
   * precision and `defaultNow()` fills it from `now()`, so a stored value
   * essentially never lands on a whole millisecond. A JavaScript `Date` holds
   * milliseconds, so the driver's mapping truncates: a row stored at
   * `…123456` comes back as `…123000`, and binding that back as the cursor
   * would make the next page's bound `created_at <= …123000`.
   *
   * What that loses is not the cursor row — it is every row in `[…123000,
   * …123456)`, which are rows *older* than the cursor and squarely inside the
   * set. They would be skipped by every subsequent page, silently, in a file
   * whose recorded count had already counted them. It also disables the `id`
   * tiebreak below, because `created_at = …123000` matches nothing.
   *
   * So the value is carried as text and cast back on the way in, which is
   * lossless in both directions and still an ordinary indexable comparison.
   * This is the same class of silent truncation `residentsAfterCursor` guards
   * against when a sort term has no value — an export that ends early, with
   * nothing in the file saying so.
   */
  readonly at: string;
  /**
   * The tiebreak, for two entries sharing a timestamp exactly — which is
   * ordinary: `writeAuditLog` is called inside a transaction, and `now()` is
   * the transaction's own clock, so every entry one mutation writes carries
   * the *same* instant. The id is UUID v7 and so orders by mint time
   * (ADR-0003), which is what makes it a tiebreak and not an arbitrary second
   * key.
   */
  readonly id: string;
};

/**
 * `created_at` in a form a cursor can carry — see `AuditCursor.at`.
 *
 * Selected beside the entry's own columns rather than derived from them,
 * because the truncation happens in the driver and there is nothing left to
 * recover by the time a row is a JavaScript object.
 */
const CURSOR_AT = sql<string>`${auditLogs.createdAt}::text`;

/** The export's projection: an entry, and the value the walk resumes from.
 * `toEntry` builds its answer field by field, so the extra column reaches no
 * caller. */
function selectExportEntries(context: TenantRequestContext, db: SchemaDatabase) {
  return db
    .select({ ...ENTRY_COLUMNS, cursorAt: CURSOR_AT })
    .from(auditLogs)
    .leftJoin(users, actorJoin(context));
}

/**
 * The whole filtered trail, a page of entries at a time, newest first (§54,
 * §82; #133).
 *
 * ## It is the viewer's rows, walked rather than paged
 *
 * The predicate is `auditTrailWhere`'s and the order is `listAuditLogs`'s —
 * `created_at` then `id`, both descending, which is the order
 * `audit_logs_municipality_id_created_at_idx` exists for (§83). So the entries
 * this yields are the entries the viewer shows for the same filters, in the
 * same sequence, and "the file matches the screen" is a property of the two
 * reading one predicate and one order rather than of two functions being kept
 * in step.
 *
 * **The window takes no part**, which is the one field of the contract this
 * does not honour: §54's file is the whole filtered set and not the page in
 * front of the reader. It cannot widen anything — `limit` and `offset` cut
 * into a set the scope has already bounded, and dropping them returns rows
 * this reader could have reached by turning pages.
 *
 * ## Why a keyset and not `OFFSET`
 *
 * `streamResidentExport` argues it at length and the argument is the same one:
 * an offset is a count and not a position, so a row that arrives between two
 * pages shifts every later row down one. The trail is append-only, so what
 * arrives is always *newer* than the newest row the walk has seen — which
 * lands ahead of a descending cursor and is therefore excluded rather than
 * duplicated. An offset-paged walk of a growing table would instead repeat one
 * entry per insert, silently, in a file whose whole value is being trustworthy
 * about what happened.
 *
 * The comparison is the lexicographic one, written as nested `or`/`and` with a
 * redundant non-strict bound on the leading column — `residentsAfterCursor`'s
 * shape, for its reason: a bare `(a < $1 or (a = $1 and b < $2))` is a
 * *filter*, so the index scan starts at the newest entry and skips its way to
 * the cursor and the walk is quadratic. `created_at <= $1` beside it removes
 * no row and is an index *condition*, so the scan starts at the cursor.
 *
 * ## An `AsyncGenerator` of pages, not of entries
 *
 * The caller needs the page, not the row: serialising an entry the way the
 * viewer serialises one needs its *subject* resolved, and `resolveAuditSubjects`
 * answers a page in one statement per entity type rather than one per entry
 * (#103, #106). Yielding rows would force the caller to re-batch them, and a
 * caller that forgot would turn a page of a hundred into a hundred statements.
 */
export async function* streamAuditTrailPages(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: AuditTrailQuery,
  options: {
    /**
     * Entries per statement. Defaults to `AUDIT_EXPORT_PAGE_SIZE`, which is
     * what the route uses.
     *
     * A parameter only so a test can drive the page boundary itself: the
     * property worth asserting is that a file paged at two entries is the same
     * file as one paged at a thousand, and a fixture of a thousand entries
     * would be a different test. Production never passes it
     * (`src/app/api/audit-logs/export/route.ts`).
     */
    readonly pageSize?: number;
  } = {},
): AsyncGenerator<AuditEntry[], void, undefined> {
  const where = await auditTrailWhere(context, db, query);
  /*
    At least one entry per statement whatever a caller asks for: a page size of
    zero would answer nothing, conclude the export was complete, and produce a
    file holding only a header — a truncation nobody can detect from the file.
  */
  const pageSize = Math.max(1, Math.trunc(options.pageSize ?? AUDIT_EXPORT_PAGE_SIZE));

  let cursor: AuditCursor | undefined;

  for (;;) {
    const rows = await selectExportEntries(context, db)
      .where(cursor === undefined ? where : and(where, auditEntriesAfterCursor(cursor)))
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(pageSize);

    if (rows.length > 0) {
      yield rows.map(toEntry);
    }

    /*
      A short page is the end of the set, which saves the walk a final
      statement that answers nothing. A page that is exactly full is
      ambiguous, so the loop asks once more and stops on the empty answer.
    */
    if (rows.length < pageSize) {
      return;
    }

    /*
      The cursor is the last row of the page *as the database answered it* —
      `cursorAt` rather than the mapped `createdAt`, for the reason
      `AuditCursor.at` gives at length. `streamResidentExport` makes the same
      note about reading the cursor before the row is projected.
    */
    const last = rows[rows.length - 1]!;

    cursor = { at: last.cursorAt, id: last.id };
  }
}

/**
 * The entries strictly after the cursor in the trail's own order — see
 * `streamAuditTrailPages` for why the leading bound is repeated, and
 * `AuditCursor.at` for why the timestamp is bound as text and cast back rather
 * than handed over as a `Date`.
 *
 * Written with `sql` rather than drizzle's `lt`/`eq` for the timestamp, and
 * that is forced rather than chosen: those operators encode their value
 * through the *column's* type, which is exactly the `Date` round trip that
 * loses the microseconds. The id's comparison is an ordinary `lt`, because a
 * uuid survives the trip.
 */
function auditEntriesAfterCursor(cursor: AuditCursor): SQL {
  const at = sql`${cursor.at}::timestamptz`;

  return and(
    // Implied by the disjunction and therefore removing no row: it is here
    // because the planner cannot derive it, and without it the index scan
    // starts at the newest entry and skips its way to the cursor — so page `k`
    // walks `k` pages' worth of index and the paging is quadratic after all.
    sql`${auditLogs.createdAt} <= ${at}`,
    or(
      sql`${auditLogs.createdAt} < ${at}`,
      and(sql`${auditLogs.createdAt} = ${at}`, lt(auditLogs.id, cursor.id)),
    ),
  )!;
}

/**
 * **The export with its first page already read** — which is what makes a
 * failure on that page a refusal rather than an empty file (#131's argument,
 * #133's export, §85).
 *
 * `streamAuditTrailPages` is a generator, so calling it sends nothing: the
 * first statement would go out when the response's stream is first pulled,
 * which is after the route handler has returned and after `apiRoute`'s `catch`
 * has gone out of scope. `csvDocumentStream` has by then already enqueued the
 * mark and the header, so a database failure on the very first page would
 * reach the reader as **HTTP 200, `text/csv`, and a file containing only a
 * header row** — byte-identical to the legitimate export of a filter that
 * matched nothing. On a trail that is the worse of the two files to get
 * wrong: "nothing was recorded under these filters" is exactly the conclusion
 * an investigation draws from it.
 *
 * So the first page is read here, inside the handler, and a failure on it
 * throws where §85's JSON is still reachable. The rest are read as the reader
 * takes them, which is §82's requirement.
 *
 * Returns an `AsyncIterable` rather than the generator, because the first page
 * has been taken out of it and has to be put back in front. `yield*`
 * propagates a consumer's cancellation into the underlying generator, and the
 * `finally` is for the reader who cancels before taking even that page.
 */
export async function openAuditTrailExport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: AuditTrailQuery,
  options: { readonly pageSize?: number } = {},
): Promise<AsyncIterable<AuditEntry[]>> {
  const pages = streamAuditTrailPages(context, db, query, options);
  // The first statement, sent here and awaited here. A rejection leaves this
  // function rather than the stream.
  const first = await pages.next();

  return {
    async *[Symbol.asyncIterator]() {
      try {
        if (first.done === true) {
          return;
        }

        yield first.value;
        yield* pages;
      } finally {
        await pages.return(undefined);
      }
    },
  };
}

/**
 * The entity one history is about (§46, §83; #105).
 *
 * Two values and not a resident id, because the trail is one table over
 * twelve entity types and the pair is what identifies a row's subject. The
 * caller names both — `listEntityAuditLogs` has no default for `entityType`,
 * so a call that forgot it could not silently ask for every entity that
 * happens to share a uuid.
 *
 * `AuditEntityType` and not `string`, which is the difference between a
 * mistake the compiler catches and one nobody ever sees: a caller that asked
 * for `"residents"` would match no row, and an empty history is what this
 * table honestly answers for a record with no events. The column itself is
 * text and `AuditEntry.entityType` is `string` — that is a *projection* of
 * what twelve modules have written — but a lookup is a caller's claim about
 * which of them it means, and the tuple is the list of them (`./contract.ts`).
 *
 * `entityId` is not null here, unlike the column: an event with no entity
 * (§37's platform-level ones) belongs to no record's history, and a lookup
 * for one would be `entity_id is null` — every such event in the tenant,
 * which is not a history of anything.
 */
export type AuditSubject = {
  readonly entityType: AuditEntityType;
  readonly entityId: string;
};

/**
 * One record's history, and how much of it there is.
 *
 * `total` is what the predicate matched rather than what this page holds,
 * counted in the database beside the window (CODING_STANDARDS 4.7) — the same
 * shape `ResidentPage` takes, and for its reason: a page cannot know whether
 * there is another one.
 */
/**
 * The window a caller asks for, as against `AuditLogPage` and
 * `AuditEntityHistory`, which are what it is answered with.
 *
 * Its own type because #106 gave `AuditLogPage` the page's *contents* — the
 * viewer needs a total — and the request half still has to be nameable. The
 * trail's list read takes `AuditTrailQuery`, which is this plus #107's
 * filters; a per-entity history has one record to narrow to and no filters, so
 * it takes the window alone rather than a query whose other fields it would
 * ignore.
 */
export type AuditPageWindow = {
  limit: number;
  offset: number;
};

export type AuditEntityHistory = {
  readonly entries: readonly AuditEntry[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
};

/**
 * Everything this tenant recorded about one record, newest first (§46, §83;
 * #105).
 *
 * **`tenantOwned` plus the entity, where every other read of this table is
 * `actorScoped`. That is CODING_STANDARDS 1.2's one named exception and not a
 * lapse in it** — the standard names it, and ADR-0024 is the decision.
 *
 * 1.2 asks a barangay-scoped *query* to carry `barangay_id` because the query
 * is ordinarily what decides which rows the actor may reach. Here it is not:
 * the caller has already proved reachability against the subject itself.
 * `/api/residents/[id]/history` resolves the resident through
 * `findResidentOrSurvivor` — scoped, at every hop of a merge chain — and
 * answers `missingResident` when that comes back null, indistinguishably from
 * an id naming no resident anywhere (§15, §79, CODING_STANDARDS 7.2). **That
 * resolution runs before this read, not beside it**, and it is the scope
 * boundary. The barangay predicate here would gate nothing the resolution has
 * not gated already; it would only subtract entries from the history of a
 * record this reader has been admitted to.
 *
 * **So reachability gates a per-entity history, and the row's own barangay
 * does not.** The case that decides it is §53's merge. A consolidation
 * reaching across two barangays is filed under the municipality and under
 * neither unit (`src/modules/duplicates/merge.ts`), and `actorScoped` reads a
 * null `barangay_id` as municipality-level and hides it from a barangay actor
 * — so it would keep the most consequential mutation a record can undergo, the
 * one that absorbed another person's record into this one, from the
 * administrator accountable for that record. That is precisely the question
 * §46 exists to answer, asked by the reader §46 was written for. The analysis
 * is right about what `actorScoped` does; it is the wrong predicate for this
 * query rather than a rule to bend.
 *
 * **Nothing else widens, and no predicate is written outside
 * `@/db/tenant-scope`** (§61). The tenant half is still that file's and still
 * not a parameter. `listAuditLogs` — #106's municipality-wide viewer — and
 * `findAuditLog` keep `actorScoped` untouched, because their callers prove no
 * subject and their query really is what decides which rows the reader
 * reaches. A caller of *this* function that has not resolved its subject under
 * the actor's scope first is a bug in that caller and not a reason to put the
 * predicate back; the route above is the only one.
 *
 * The context stays a `ScopedRequestContext` even though the scope no longer
 * narrows the statement. A caller holding no scope is a caller that cannot
 * have proved reachability either, and ADR-0002's "fails to compile" is the
 * cheapest place to say so.
 *
 * **No second filter over what is returned**, deliberately: #104 renders the
 * diff through the reader's permissions at serialisation
 * (`renderAuditChanges`), and a rule about the same row written in a second
 * place is a rule that will disagree with itself.
 *
 * **What that does disclose, stated rather than glossed.** The merge entry's
 * diff names the withdrawn record by id and by resident code, so a barangay
 * administrator now learns that a record with that code — in a barangay they
 * cannot open — was absorbed into theirs. That is what the entry *is*; one
 * without it would name no subject and answer nothing. It reaches no field
 * value of the absorbed record, no history of it and not the record itself,
 * which `/api/residents/[id]` still answers `missingResident` for.
 * ADR-0024 weighs it.
 *
 * An `entityId` naming another municipality's record is still not refused
 * here — the tenant predicate is part of the lookup, so it simply matches
 * nothing, which is what an id naming no record anywhere matches. The two are
 * the same answer (§15, §79, CODING_STANDARDS 7.2), and the route above turns
 * the caller's entitlement to the *subject* into the 404 that hides even that
 * much.
 *
 * **One row, two routes, two answers, and that is the decision working.** The
 * cross-barangay merge a barangay administrator reads here is the same row
 * `findAuditLog` answers "no such entry" for, because that route has no
 * subject to have proved anything about and can only fall back to the row's
 * own barangay. So the *route* is the authority for what a reader sees, and
 * neither answer is a general statement about the row.
 *
 * The order is `created_at` then the id, and the tiebreak is load-bearing
 * rather than tidy: UUID v7 orders by mint time (ADR-0003) and a mutation
 * writes its audit row in the same transaction as the row it describes (§84),
 * so entries can share a timestamp to the microsecond. **Two rows that sort
 * equally have no defined order**, so a page boundary falling between them
 * would repeat one and drop the other on every read — which the id removes by
 * making the order total. `audit_logs_municipality_entity_idx` states both
 * legs, so this is a backward index scan and not a sort of the record's whole
 * trail.
 *
 * That is a claim about one set of rows and not about time, and the difference
 * is worth stating: a window is an offset, so an entry *written between* two
 * page views shifts every later page by one and a reader walking backwards can
 * see one twice. Keyset paging would not shift — and is deliberately not what
 * this does, for two reasons. It is not how anything else in the application
 * pages (§82's window is a limit and an offset everywhere, from `listResidents`
 * to `listAuditLogs` beside this), and the drift needs a mutation of *this
 * record* during *this reader's* walk of a history that is usually a handful of
 * entries. A surface that needs stability under concurrent writes should say
 * so, and take it to every list at once.
 *
 * The count is its own statement over the **same** predicate, issued
 * concurrently with the window, as `listResidents`' is: sharing the `where` is
 * what makes the total the total of *this* history rather than of something
 * near it.
 */
export async function listEntityAuditLogs(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  subject: AuditSubject,
  page: AuditPageWindow,
): Promise<AuditEntityHistory> {
  const where = tenantOwned(
    context,
    auditLogs,
    // The entity is the whole of the narrowing beyond the tenant, because the
    // reader's entitlement to this record was settled before the call.
    eq(auditLogs.entityType, subject.entityType),
    eq(auditLogs.entityId, subject.entityId),
  );
  // Re-applied rather than trusted from the boundary, for the reason
  // `listAuditLogs` gives: §82's ceiling is a property of the query and not of
  // the request.
  const limit = Math.min(page.limit, MAX_PAGE_SIZE);

  const [rows, [counted]] = await Promise.all([
    selectEntries(context, db)
      .where(where)
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(limit)
      .offset(page.offset),
    // Without the actor join: it exists to name who acted, which is a property
    // of a row rather than of the set, and joining `users` to count would put
    // a second table in the plan for a figure that cannot depend on it.
    db.select({ total: count() }).from(auditLogs).where(where),
  ]);

  return {
    entries: rows.map(toEntry),
    total: Number(counted?.total ?? 0),
    limit,
    offset: page.offset,
  };
}

/**
 * One of the tenant's audit events, or nothing.
 *
 * `null` covers both "no such row" and "a row, but another municipality's",
 * and the caller is given no way to tell them apart: the predicate is part of
 * the lookup, so the second case never returns a row to be refused afterwards
 * (§79).
 */
export async function findAuditLog(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<AuditEntry | null> {
  const [row] = await selectEntries(context, db)
    .where(actorScoped(context, auditLogs, eq(auditLogs.id, id)))
    .limit(1);

  return row ? toEntry(row) : null;
}

/**
 * The predicate the platform trail is read through: **no municipality at all**
 * (PRD §37, §46, §21.4; #108).
 *
 * The exact inverse of `tenantOwned`, and written here rather than in
 * `@/db/tenant-scope` because it is not a tenant predicate — there is no tenant
 * in it to get wrong. `@/db/tenant-scope` owns the predicates that narrow a
 * tenant-owned table *to a tenant* (§61, CODING_STANDARDS 1.2); this one selects
 * the rows that belong to none, which is a different question and belongs
 * beside the read that asks it.
 *
 * **Deliberately not `tenantOwnedOrGlobal`.** That is the *widened tenant*
 * predicate — a tenant's own rows plus the platform-wide defaults it inherits
 * (§29's flags, §58's settings) — and it takes a tenant context because a tenant
 * is half of its answer. Reaching for it here would return every municipality's
 * entries alongside the platform's, which is the one thing this surface must
 * not do.
 *
 * The two predicates therefore partition `audit_logs` between them, and that
 * partition is what makes #108's third and fourth criteria structural rather
 * than checked. `actorScoped` compares `municipality_id` to a non-null id, so a
 * null-municipality row is not in any tenant's trail; and this compares it to
 * null, so a row carrying a municipality — §52's delegated flag change, filed
 * against the municipality it is about (`platformAuditContext`'s second
 * argument) — is not in this one.
 *
 * **What is deliberately absent from it, and why.** `municipality_domain.assigned`
 * is a platform administrator's write and is *not* here, because the writer
 * records the municipality the hostname was given to
 * (`domainAuditContext` in `@/modules/domains/assignment`, #29): the assignment
 * happened *to* an existing tenant, a domain is tenant-owned, and the
 * municipality that received its address is exactly the party entitled to a
 * record of who gave it. That entry is read in that municipality's own viewer,
 * where #106 resolves the hostname as its subject. It is not an omission to be
 * repaired here — widening this predicate to reach it would take the record
 * away from the tenant it belongs to.
 *
 * So what this predicate reaches is the five writes that genuinely name no
 * municipality: `municipality.created` and `municipality.activated`
 * (`@/modules/municipalities/provisioning`), `municipality.updated` and
 * `municipality.archived` (`@/modules/municipalities/administration`), and the
 * `feature_flag.*` write whose target is the platform-wide default
 * (`@/modules/feature-flags/administration`).
 */
function platformScoped(...conditions: (SQL | undefined)[]): SQL {
  const predicate = and(isNull(auditLogs.municipalityId), ...conditions);

  // As in `tenantOwned`: `and()` is undefined only when every argument is, and
  // the first never is.
  return predicate!;
}

/**
 * Who appears in the platform trail — the value set §46's actor filter is
 * chosen from, on the one viewer where nobody is named (#107, #108).
 *
 * **Roles and never users, and that is the trail's shape rather than a
 * simplification.** `platformAuditContext` writes `actor_id` null, because a
 * platform request resolves to no mirror row (§20.2) — and a row that did name
 * one could only be resolved through some municipality's mirror, which is the
 * cross-tenant lookup §21.4 exists to prevent. So every entry here is
 * `ROLE_ONLY`, the attributed half of `listAuditActors` would be empty by
 * construction, and asking for it would be a statement whose answer is known.
 *
 * One statement, and bounded to the `actor_id is null` range that
 * `audit_logs_unattributed_actor_idx` covers — which is the whole of this
 * trail rather than a corner of it.
 *
 * It agrees with the filter by construction, as the tenant roster does: the
 * options come from the same predicate the entries did.
 */
export async function listPlatformAuditActors(
  _context: PlatformContext,
  db: SchemaDatabase,
): Promise<AuditActorOption[]> {
  const capacities = await db
    .selectDistinct({ actorRole: auditLogs.actorRole })
    .from(auditLogs)
    .where(platformScoped(isNull(auditLogs.actorId), isNotNull(auditLogs.actorRole)));

  // An entry recording neither an actor nor a role is `SYSTEM` (`actorOf`) and
  // is not something to narrow by, exactly as in the tenant roster.
  return capacities.flatMap((row): AuditActorOption[] =>
    row.actorRole === null ? [] : [{ kind: "ROLE", role: row.actorRole }],
  );
}

/**
 * One page of the entries that belong to no municipality (§46, §21.4, §82;
 * #108).
 *
 * **A `PlatformContext` first, and it is the authorization that is structural
 * here** — the counterpart of the `ScopedRequestContext` the three reads above
 * take (ADR-0002). Only `platformRoute` builds one, and only after re-reading
 * the actor's `super_admin` grant from Clerk on that call (§21.1); that type
 * carries no `permissions` and no `scope` field at all, so §21.4's "a permission
 * carried in an organization token can never authorize a platform-scoped
 * operation" is true at compile time rather than checked here. A tenant's
 * context cannot be passed to this function and this context cannot be passed
 * to `listAuditLogs`, so neither viewer can be made to answer with the other's
 * rows by a mistake at a call site.
 *
 * The context is otherwise unread, exactly as `listMunicipalities`' is: there is
 * no tenant on it to filter by, because the row set is defined by there being
 * none.
 *
 * **No actor join, and that is an answer rather than a gap.** §46's actor is
 * resolved through `users`, whose rows are memberships of one municipality
 * (§16.2) — a predicate this read has no tenant to write and a lookup that would
 * be wrong if it did: a platform administrator holds §21.1's grant through Clerk
 * *user* metadata precisely because it exists outside any municipality, so they
 * have no membership row to find. In practice they have no `actor_id` either —
 * a request on the platform's own hostname resolves to no mirror row (§20.2), so
 * `platformAuditContext` writes `actor_id` null and `actor_role` `super_admin`.
 * `actorOf` reads that pair as `ROLE_ONLY`, and the viewer says "Platform
 * Administrator (not identified)": somebody acted, in a capacity the row
 * recorded, and this surface cannot name them. That is the honest rendering, and
 * it is the same one #103 chose for every other entry whose actor a trail cannot
 * resolve — not an unknown user, and not `SYSTEM`, which would claim nobody
 * acted.
 *
 * **A row here that *did* name an actor reads the same way, and on purpose.**
 * The three `users` values are passed as null because there is no join to fill
 * them, so such a row is `ROLE_ONLY` rather than named — which is the answer,
 * not a shortcut: the only way to put a name to that id is through some
 * municipality's mirror, and reaching into one from a platform read is the
 * cross-tenant lookup §21.4 exists to prevent. A writer that wants its actor
 * named on this surface needs a place to resolve them from that is not a tenant,
 * and there is none yet.
 *
 * Everything else is `listAuditLogs`': the same order and the same tiebreak
 * (§83, ADR-0003), the same window re-clamped against §82's ceiling, and the
 * count issued over the **same** `where` as the page so the total describes the
 * rows and not something near them (CODING_STANDARDS 4.7).
 *
 * **The window is `AuditTrailQuery`, which is `listAuditLogs`' argument too, and
 * that is the whole of #108's sixth criterion today** — the two viewers page
 * alike because they parse and re-clamp one contract. #107 adds the first filter
 * to that contract and owns where its conditions are built; when it lands, they
 * belong on *both* `where`s. A filter that reached only one of these lists would
 * be this criterion silently broken, and nothing here can catch that on #107's
 * behalf.
 */
export async function listPlatformAuditLogs(
  context: PlatformContext,
  db: SchemaDatabase,
  query: AuditTrailQuery,
): Promise<AuditLogPage> {
  /*
    The same filters as the tenant viewer, applied to the same columns (#107,
    #108's sixth criterion). They are the variadic tail here exactly as they are
    in `listAuditLogs`, so `is null municipality_id` is in front of them and no
    value of `query` reaches a row that belongs to a tenant.

    **The `user:` branch resolves to nobody here, and that is correct rather
    than a gap.** `resolveAuditActorFilter` reads the users mirror through a
    *tenant* predicate, and a platform request has no tenant to read it through
    — §21.4 is the whole reason `PlatformContext` carries no municipality. It
    would find nothing in any case: `platformAuditContext` writes `actor_id`
    null, because a platform actor resolves to no mirror row (§20.2), so every
    entry here is `ROLE_ONLY`. Passing no resolved ids makes a `user:` filter
    answer with no entries — `auditActorFilter`'s `NO_ENTRIES`, never an absent
    predicate — which is the honest answer to "which of these did that person
    write" on a trail where nobody is named. The `role:` branch is the one that
    matches, and it needs no resolution.
  */
  const where = platformScoped(...auditTrailConditions(query, []));
  // Re-applied rather than trusted from the boundary, for the reason
  // `listAuditLogs` gives: §82's ceiling is a property of the query and not of
  // the request.
  const limit = Math.min(query.limit, MAX_PAGE_SIZE);

  const [rows, [counted]] = await Promise.all([
    db
      // The row's own columns and no more: there is no `users` join here, so a
      // projection naming that table would not compile a statement at all.
      .select(ROW_COLUMNS)
      .from(auditLogs)
      .where(where)
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(limit)
      .offset(query.offset),
    db.select({ total: count() }).from(auditLogs).where(where),
  ]);

  return {
    // `toEntry` and `actorOf` unchanged, so a platform entry is built by the
    // same code as a tenant one and the two cannot describe a row differently.
    // `ACTOR_COLUMNS`' three are null on every row here — there is no join to
    // fill them — which is what `actorOf` reads as an unresolved actor.
    entries: rows.map((row) =>
      toEntry({ ...row, actorUserId: null, actorClerkUserId: null, actorStatus: null }),
    ),
    total: Number(counted?.total ?? 0),
    limit,
    offset: query.offset,
  };
}
