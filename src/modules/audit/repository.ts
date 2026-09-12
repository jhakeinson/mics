import { count, desc, eq, type SQL } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { auditLogs, users, type UserStatus } from "@/db/schema";
import { actorScoped, tenantOwned } from "@/db/tenant-scope";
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
 * The projection both reads share: the entry's own columns, and the mirror's
 * answer about its actor.
 *
 * `actorId` is among them and is deliberately not among `AuditEntry`'s. A
 * primary key is what #103 is replacing — a reader identifies a person, and a
 * uuid that may name nobody reachable is not one — but *whether the row named
 * anybody* is the difference between `ROLE_ONLY` and `SYSTEM`, so the column
 * is read here and consumed by `actorOf` alone. `toEntry` builds the entry
 * field by field, which is what keeps it off the wire.
 */
const ENTRY_COLUMNS = {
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
  // Selected to answer "did the join match?", and for nothing else — see the
  // `USER` case's comment.
  actorUserId: users.id,
  actorClerkUserId: users.clerkUserId,
  actorStatus: users.status,
};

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
 * The two reads' common half, so the four `users` columns in the projection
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
 * columns: the entry is what a route serializes, so the four columns the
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
