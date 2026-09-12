import { and, count, desc, eq, isNull, type SQL } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { auditLogs, users, type UserStatus } from "@/db/schema";
import { actorScoped, tenantOwned } from "@/db/tenant-scope";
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

import { MAX_PAGE_SIZE, type AuditTrailQuery } from "./list-contract";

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
 * 2. The predicate is applied *here*, through `actorScoped`, so a caller
 *    cannot forget it (§61, CODING_STANDARDS 1.2, 1.3). There is no exported
 *    query that omits it and no parameter that widens it.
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
 * A barangay-scoped reader's count adds `barangay_id`, which no index covers —
 * it is a filter on the same scan. #105 and #107 are the tickets that index
 * what they narrow by; nothing here should be read as that work already done.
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
  const where = actorScoped(context, auditLogs);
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

/**
 * The entity one history is about (§46, §83; #105).
 *
 * Two values and not a resident id, because the trail is one table over
 * eleven entity types and the pair is what identifies a row's subject. The
 * caller names both — `listEntityAuditLogs` has no default for `entityType`,
 * so a call that forgot it could not silently ask for every entity that
 * happens to share a uuid.
 *
 * `AuditEntityType` and not `string`, which is the difference between a
 * mistake the compiler catches and one nobody ever sees: a caller that asked
 * for `"residents"` would match no row, and an empty history is what this
 * table honestly answers for a record with no events. The column itself is
 * text and `AuditEntry.entityType` is `string` — that is a *projection* of
 * what eleven modules have written — but a lookup is a caller's claim about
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
 * **`actorScoped`, exactly as the trail's other two reads are.** The entity is
 * two more conditions on the predicate and never a replacement for it, so a
 * barangay-scoped reader is given their own barangay's entries about the
 * record and a municipality-wide one the tenant's (§22.1, §61,
 * CODING_STANDARDS 1.2). An `entityId` naming a record of another
 * municipality is therefore not refused here — it simply matches nothing,
 * which is what an id naming no record anywhere matches. The two are the same
 * answer (§15, §79, CODING_STANDARDS 7.2), and the route above turns the
 * caller's entitlement to the *subject* into the 404 that hides even that
 * much.
 *
 * **One consequence worth stating, because it is a rendering of the rule and
 * not a hole in it.** §53's merge files its entry under the barangay the
 * consolidation happened in, and under *no* barangay when the two records were
 * in different ones — a consolidation reaching across two units belongs to the
 * municipality and to neither of them (`src/modules/duplicates/merge.ts`). A
 * barangay-scoped reader does not see municipality-level entries, here or
 * anywhere else: that is `actorScoped`'s own reading of a null `barangay_id`,
 * shared with `scopeAllowsBarangay`. So a cross-barangay merge appears in the
 * survivor's history for the municipal staff who performed it and not for the
 * barangay that received the record. Widening the predicate for this one case
 * would be a tenant predicate written outside `@/db/tenant-scope`, which is
 * what §61 exists to prevent; the entry is reachable to the barangay through
 * the municipality-wide viewer's reader, which is who it was filed for.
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
  const where = actorScoped(
    context,
    auditLogs,
    // Two more conditions and nothing else, so the tenant and the actor's
    // barangay were applied before them and cannot be removed by them.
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
  const where = platformScoped();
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
