import { asc, count, desc, eq, isNotNull, isNull, lte, sql, type SQL } from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";

import type { SchemaDatabase } from "@/db/client";
import {
  barangays,
  municipalities,
  pendingInvitations,
  processedWebhookEvents,
  users,
  type UserStatus,
} from "@/db/schema";
import { actorScoped, tenantOwned } from "@/db/tenant-scope";
import { MUNICIPAL_ADMIN_ROLE } from "@/lib/auth/scope";
import type {
  ScopedRequestContext,
  TenantRequestContext,
} from "@/lib/auth/tenant-request-context";

import {
  MAX_USER_PAGE_SIZE,
  UNASSIGNED_BARANGAY,
  type UserAssignmentInput,
  type UserListQuery,
} from "./contract";

import { statusAfter, type MembershipEvent } from "./membership-event";
// The planner declares the shape it compares, and `listMirroredMemberships`
// below satisfies it. That way round on purpose: the plan is pure and must not
// import Drizzle or the schema, so the type it needs cannot be declared here
// and imported there without dragging both across.
import type { MirroredMembership } from "./reconciliation-plan";

/**
 * The mirror's storage (PRD §16.2) and the ledger that makes writing it safe to
 * replay (ADR-0005).
 *
 * Every other repository in the codebase takes a `TenantRequestContext` first
 * and applies the tenant predicate itself (§61, CODING_STANDARDS 1.2). These do
 * not, and the reason is that there is no request context to take: the webhook
 * answers without a session, so there is no hostname to resolve a tenant from
 * (§16.3). What replaces it is stricter rather than looser — the municipality
 * is looked up here from the organization id Clerk *signed*, through
 * `municipalities.clerk_org_id`, and the caller cannot supply one. The inserts
 * below then write the municipality that lookup produced, which is the same
 * shape `src/modules/audit/writer.ts` has: an insert writes a tenant, it does
 * not filter by one.
 *
 * Two reads of `users` live here, and each is the same shape of exception.
 *
 * `findActorMemberships` is keyed by the `clerk_user_id` the *verified session*
 * named, and it exists because §16.5's status check runs before the hostname
 * has been resolved, so there is no tenant in hand to filter by — the whole
 * point of checking status first is that the answer is the same on every
 * hostname and cannot be used to probe which municipalities exist (§15).
 * `users_clerk_user_id_idx` is declared for exactly this lookup. It is not a
 * hole: the key is the actor's own identity rather than anything a caller sent,
 * and every row it can return is one of that actor's own memberships.
 *
 * `listMirroredMemberships` (#62) does carry the predicate, and what stands in
 * for the request context is an operator naming a municipality on a command
 * line rather than a request naming one.
 *
 * §56's surface (#61) is the fourth group and the ordinary one: every function
 * from `listMunicipalityUsers` down takes a request context and applies the
 * predicate through `tenantOwned` or `actorScoped`, exactly as every other
 * repository in the codebase does. It is grouped at the bottom of the file
 * rather than interleaved, so the three exceptions above stay legible as
 * exceptions.
 */

export type { UserStatus };

/**
 * The municipality that claims a Clerk organization, or `null`.
 *
 * The one way a webhook acquires a tenant, and the reason a `municipality_id`
 * arriving in the payload would be ignored even if Clerk sent one
 * (§14, CODING_STANDARDS 1.1).
 *
 * Any status, unlike `findTenantByHostname`, which serves only an `ACTIVE`
 * municipality: that function decides whether to serve a *request* as a tenant,
 * and this one decides where a membership belongs. A `PROVISIONING`
 * municipality has an organization the moment ADR-0005's second step succeeds
 * and can accept its first member before the row is flipped to `ACTIVE`, and an
 * `ARCHIVED` municipality's records are all retained (§47) — dropping its
 * membership events would leave the mirror permanently wrong about a tenant
 * whose rows §21.4's platform surface still reads.
 */
export async function findMunicipalityIdByClerkOrgId(
  db: SchemaDatabase,
  clerkOrgId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ id: municipalities.id })
    .from(municipalities)
    .where(eq(municipalities.clerkOrgId, clerkOrgId))
    .limit(1);

  return row?.id ?? null;
}

/**
 * Claims a Svix message id, and reports whether this delivery is the first.
 *
 * `false` means the id was already there — a redelivery, which the caller
 * treats as a no-op. `on conflict do nothing` rather than a read followed by an
 * insert, because two concurrent deliveries of the same message would both pass
 * the read; the unique index is the only thing that can decide between them,
 * and it decides inside the caller's transaction (§84).
 */
export async function claimWebhookEvent(
  db: SchemaDatabase,
  messageId: string,
  eventType: string,
): Promise<boolean> {
  const claimed = await db
    .insert(processedWebhookEvents)
    .values({ id: messageId, eventType })
    .onConflictDoNothing({ target: processedWebhookEvents.id })
    .returning({ id: processedWebhookEvents.id });

  return claimed.length > 0;
}

/**
 * What a mirror row asserts about one membership — the shape every writer below
 * builds, so there is one place that knows how a row is made.
 *
 * `municipality_id` is absent by construction rather than by being omitted from
 * a `set` clause: no writer is given a way to name it. The tenant is the
 * argument the lookup produced.
 *
 * `barangayId` is MICS's own (§22.1) and is *only* ever the barangay an
 * administrator chose at invite time, applied when the member arrives (#66,
 * ADR-0017). It is null on every other write, and `upsertMirrorRow` never
 * overwrites an assignment with it — see the `set` clause.
 */
type MirrorRow = {
  readonly clerkOrgId: string;
  readonly clerkUserId: string;
  readonly role: string;
  readonly status: UserStatus;
  readonly lastEventAt: Date;
  readonly barangayId?: string | null;
};

/**
 * The mirror's one write, and reports whether it was applied or was older than
 * what the row already held.
 *
 * One statement, and both of ADR-0005's hazards are in it.
 *
 * The upsert covers reordering *across* event types, not just replay: an
 * `organizationMembership.deleted` that overtakes its own `created` inserts the
 * closed-out row, and the `created` that follows is then the older event and is
 * ignored — so the final state is right either way round. That is why there is
 * no separate insert path for `created`.
 *
 * `setWhere` is the ordering guard: the update only fires when the row's
 * `last_event_at` is at or before the incoming one, so a stale `updated` cannot
 * overwrite a newer role. Postgres reports a suppressed `do update` by
 * returning no row, which is how `false` is arrived at — the alternative, a
 * read-then-compare, would have a window between the two.
 *
 * `municipality_id` is deliberately absent from `set`: the row's tenant is
 * where its barangay assignment and Phase 6's residents live, and an
 * organization remapped to another municipality is a migration, not a webhook.
 *
 * `barangay_id` is absent too, *except* when a pending invitation named one and
 * this is the arrival applying it (#66) — and even then it is written through
 * `coalesce`, which is the whole of the safety. Clerk knows nothing about the
 * column (§22.1), so a membership event must never clear an assignment an
 * administrator made (§56.1): the insert writes the invited barangay, and the
 * conflicting update leaves an existing one exactly as it is. So a re-delivered
 * or reordered arrival cannot move somebody who has since been reassigned.
 *
 * `status` is a third when `keepMirrorStatus` is set, and only the
 * reconciliation (#62) sets it — see `convergeMirroredMembership`.
 */
async function upsertMirrorRow(
  db: SchemaDatabase,
  municipalityId: string,
  row: MirrorRow,
  { keepMirrorStatus }: { readonly keepMirrorStatus: boolean },
): Promise<boolean> {
  const applied = await db
    .insert(users)
    .values({ municipalityId, ...row })
    .onConflictDoUpdate({
      target: [users.clerkOrgId, users.clerkUserId],
      set: {
        role: sql`excluded.role`,
        ...(keepMirrorStatus ? {} : { status: sql`excluded.status` }),
        ...(row.barangayId === undefined || row.barangayId === null
          ? {}
          : {
              barangayId: sql`coalesce(${users.barangayId}, excluded.barangay_id)`,
            }),
        lastEventAt: sql`excluded.last_event_at`,
        updatedAt: sql`now()`,
      },
      setWhere: lte(users.lastEventAt, sql`excluded.last_event_at`),
    })
    .returning({ id: users.id });

  return applied.length > 0;
}

/**
 * One of the actor's mirrored memberships (§16.2).
 *
 * A read model and never an authorization: the role is here for §56's listing
 * and for the `actor_role` §46 records, and the permission decision is still the
 * session claims read through the SDK (§16.1). `barangayId` is the one field
 * that is MICS's own and that Clerk cannot answer (§22.1), which is what session
 * resolution narrows an actor's scope by.
 */
export type ActorMembership = {
  readonly id: string;
  readonly municipalityId: string;
  readonly clerkOrgId: string;
  readonly role: string;
  readonly barangayId: string | null;
  readonly status: UserStatus;
};

/**
 * Every membership the mirror holds for one Clerk user.
 *
 * All of them rather than the one organization's, because the two questions
 * session resolution asks arrive at different moments and must not cost two
 * queries: §16.5's status check runs before the hostname is resolved, and the
 * actor row that names `actor_id`, `actor_role` and the barangay scope is only
 * choosable once reconciliation has settled which organization is serving the
 * request (§20.1). One read answers both, memoized for the request by
 * `./actor` (ADR-0002).
 *
 * Closed-out memberships are included. A row whose status is `INACTIVE` is
 * retained deliberately (§46, `statusAfter`), and hiding it here would make the
 * status check unable to see the state it exists to refuse.
 */
export async function findActorMemberships(
  db: SchemaDatabase,
  clerkUserId: string,
): Promise<ActorMembership[]> {
  return db
    .select({
      id: users.id,
      municipalityId: users.municipalityId,
      clerkOrgId: users.clerkOrgId,
      role: users.role,
      barangayId: users.barangayId,
      status: users.status,
    })
    .from(users)
    .where(eq(users.clerkUserId, clerkUserId));
}

/**
 * Writes one delivered membership event into the mirror (§16.3).
 *
 * The webhook's writer, and the one that takes Clerk's `status` assertion: a
 * `deleted` closes the row out and a later `created` for a re-invited member
 * opens it again, both under the ordering guard.
 */
export async function upsertMirroredMembership(
  db: SchemaDatabase,
  municipalityId: string,
  event: MembershipEvent,
  /**
   * The barangay a pending invitation named for this member, or null (#66).
   *
   * An argument rather than something read here, and the caller
   * (`applyMembershipEvent`) has already refused a barangay that is not this
   * municipality's or is no longer active — so what arrives is a barangay MICS
   * would accept on the assignment route too, which is what stops an invitation
   * being a back door around §47.
   */
  invitedBarangayId: string | null = null,
): Promise<boolean> {
  return upsertMirrorRow(
    db,
    municipalityId,
    {
      clerkOrgId: event.clerkOrgId,
      clerkUserId: event.clerkUserId,
      role: event.role,
      status: statusAfter(event.type),
      lastEventAt: event.eventAt,
      barangayId: invitedBarangayId,
    },
    { keepMirrorStatus: false },
  );
}

/**
 * What the reconciliation asserts about one membership (#62).
 *
 * `MirrorRow` without its `status`, which is the difference between the two
 * writers below and the reason this is its own type rather than the same one:
 * the status is theirs to decide, not their caller's, so there is no way to
 * pass one in.
 */
export type ReconciledMembership = {
  readonly clerkOrgId: string;
  readonly clerkUserId: string;
  readonly role: string;
  readonly eventAt: Date;
};

/**
 * Converges one row on a membership Clerk currently has (#62).
 *
 * `ACTIVE` in the insert and `status` left alone in the update, which is the
 * whole of the ticket's second invariant expressed in the one statement: a row
 * that does not exist yet is opened active, and a row that does keeps whatever
 * MICS says about it. A reconciliation must not return a §56.2 deactivation to
 * active — Clerk holding a membership MICS revoked is precisely the state that
 * arises when the revoke or its webhook failed, and converging on Clerk there
 * would reinstate a closed account. It is reported as a notice instead.
 */
export async function convergeMirroredMembership(
  db: SchemaDatabase,
  municipalityId: string,
  membership: ReconciledMembership,
): Promise<boolean> {
  return upsertMirrorRow(
    db,
    municipalityId,
    { ...rowOf(membership), status: "ACTIVE" },
    { keepMirrorStatus: true },
  );
}

/**
 * Closes out one row for a membership Clerk no longer has (#62).
 *
 * By status and not by `delete` (§47, CODING_STANDARDS 4.5) — the same reason
 * `organizationMembership.deleted` does not delete. The role is the row's own,
 * carried in so this is the same upsert as the others rather than a second
 * statement shape; it is a no-op on the update path, where only `status` and
 * the stamp move.
 */
export async function closeOutMirroredMembership(
  db: SchemaDatabase,
  municipalityId: string,
  membership: ReconciledMembership,
): Promise<boolean> {
  return upsertMirrorRow(
    db,
    municipalityId,
    { ...rowOf(membership), status: "INACTIVE" },
    { keepMirrorStatus: false },
  );
}

/** The one place `eventAt` becomes `last_event_at`. */
function rowOf({ eventAt, ...membership }: ReconciledMembership): Omit<MirrorRow, "status"> {
  return { ...membership, lastEventAt: eventAt };
}

/**
 * Every mirror row of one municipality, for the reconciliation to compare
 * against Clerk (#62).
 *
 * The one read of `users` in this file, and the exception the header above
 * anticipated rather than a hole in it. It carries the `municipality_id`
 * predicate CODING_STANDARDS 1.2 requires; what it does not have is a request
 * to derive that id *from*, because there is no request — the caller is an
 * operator's command with the database credentials in hand
 * (`scripts/db-reconcile-mirror.mts`), and 1.1 governs a municipality id
 * arriving from a client, not one an operator names on a command line. The
 * pin in `tests/unit/mirror-reconciliation-boundary.test.ts` is what keeps that
 * distinction true: nothing a session can reach imports this.
 *
 * Rows under any organization id, not only the one being reconciled. The
 * planner needs to see the others to report them (§ADR-0005's remapping is a
 * migration) rather than mistake their absence from Clerk's list for a
 * departure.
 */
export async function listMirroredMemberships(
  db: SchemaDatabase,
  municipalityId: string,
): Promise<readonly MirroredMembership[]> {
  return db
    .select({
      clerkOrgId: users.clerkOrgId,
      clerkUserId: users.clerkUserId,
      role: users.role,
      status: users.status,
      lastEventAt: users.lastEventAt,
    })
    .from(users)
    .where(eq(users.municipalityId, municipalityId));
}

/**
 * The municipality an operator named, and its organization if it has one (#62).
 *
 * Any status, for `findMunicipalityIdByClerkOrgId`'s reasons: a `PROVISIONING`
 * municipality's first memberships are as much a part of the mirror as an
 * `ACTIVE` one's, and an `ARCHIVED` municipality's rows are all retained (§47).
 * `clerkOrgId` is returned as it is, `null` and all, so the refusal is the
 * caller's decision to state rather than an empty result to guess at.
 */
export async function findMunicipalityForReconciliation(
  db: SchemaDatabase,
  municipalityId: string,
): Promise<{
  readonly id: string;
  readonly name: string;
  readonly clerkOrgId: string | null;
} | null> {
  const [row] = await db
    .select({
      id: municipalities.id,
      name: municipalities.name,
      clerkOrgId: municipalities.clerkOrgId,
    })
    .from(municipalities)
    .where(eq(municipalities.id, municipalityId))
    .limit(1);

  return row ?? null;
}

/**
 * Every municipality the reconciliation can run against, in name order (#62).
 *
 * `clerk_org_id is not null` is the selection and not a filter applied after
 * the fact: a municipality without one is mid-provisioning (ADR-0005), which is
 * not drift and has no organization to read. A municipality named *explicitly*
 * is refused instead of skipped — see `findMunicipalityForReconciliation`.
 */
export async function listReconcilableMunicipalities(db: SchemaDatabase): Promise<
  readonly { readonly id: string; readonly name: string; readonly clerkOrgId: string }[]
> {
  const rows = await db
    .select({
      id: municipalities.id,
      name: municipalities.name,
      clerkOrgId: municipalities.clerkOrgId,
    })
    .from(municipalities)
    .where(isNotNull(municipalities.clerkOrgId))
    .orderBy(municipalities.name);

  // Narrowed rather than asserted: the predicate above is what makes it true,
  // and Drizzle cannot express that in the column's type.
  return rows.flatMap((row) =>
    row.clerkOrgId === null ? [] : [{ ...row, clerkOrgId: row.clerkOrgId }],
  );

}

/**
 * §56's management surface, from here down (#61).
 *
 * These are the mirror's *request-time* reads and writes, and unlike the three
 * groups above they are unexceptional: each takes a request context first and
 * applies the tenant predicate itself, so a call without a tenant fails to
 * compile (ADR-0002) and a user of another municipality cannot appear however
 * the request is shaped (§61, CODING_STANDARDS 1.2).
 *
 * The predicate is on the writes as well as the reads, for
 * `@/modules/barangays/repository`'s reason: an `UPDATE … WHERE id = $1` is
 * correct only for as long as ids are unguessable, and an id is not an
 * authorization. An id naming another municipality's user therefore matches no
 * row and is refused exactly as an id naming nothing is (§15,
 * CODING_STANDARDS 7.2).
 *
 * Nothing here writes `clerk_user_id`, `clerk_org_id` or `municipality_id`, and
 * no function has a parameter that could: a membership is Clerk's to create
 * (§56.1) and its tenant is the organization's. What MICS owns is
 * `barangay_id` (§22.1) and `status` (§56.2), plus the mirrored copy of the
 * role it has just asked Clerk to change.
 */

/** One of the municipality's users, as §56's screen lists them. */
export type MunicipalityUser = {
  readonly id: string;
  readonly clerkUserId: string;
  readonly role: string;
  readonly barangayId: string | null;
  /**
   * The barangay's name, joined rather than looked up per row: §56's table
   * shows a name and a screen that resolved twenty ids one at a time would be
   * twenty round trips for one page.
   *
   * `null` both for a municipality-wide role, which belongs to no barangay, and
   * for a barangay-scoped one still waiting for its assignment (§56.1). The
   * two are told apart by the role, which is the only thing that can tell them
   * apart.
   */
  readonly barangayName: string | null;
  /**
   * The barangay this member was invited into and did not get, or `null`
   * (#66, ADR-0017).
   *
   * Non-null means one thing only: an administrator chose a barangay at invite
   * time, it was deactivated before the invitation was accepted, and the webhook
   * refused to apply it — so the member arrived scoped to nothing and is refused
   * everywhere until somebody assigns one (§47, §56.1). It names the barangay so
   * §56's screen can say *which*, because "you have no access" without it is a
   * puzzle rather than an explanation.
   *
   * Read from the spent `pending_invitations` row, which is not a source of
   * truth about the user: the scope itself is `barangayId` above.
   */
  readonly droppedBarangayName: string | null;
  readonly status: UserStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/**
 * The mirror row alone, without the join — what a mutation reads and writes.
 *
 * The Clerk identifiers are on it because §56.1's other half needs them: the
 * role change and the membership revoke are addressed to a Clerk organization
 * and a Clerk user, and taking them from the row the tenant predicate returned
 * is what stops a caller naming a membership in another organization.
 */
export type MirroredUser = {
  readonly id: string;
  readonly clerkUserId: string;
  readonly clerkOrgId: string;
  readonly role: string;
  readonly barangayId: string | null;
  readonly status: UserStatus;
};

const MIRRORED_COLUMNS = {
  id: users.id,
  clerkUserId: users.clerkUserId,
  clerkOrgId: users.clerkOrgId,
  role: users.role,
  barangayId: users.barangayId,
  status: users.status,
};

/**
 * The barangay a listed row names, joined once.
 *
 * `left`, because a row legitimately has no barangay — a municipality-wide role
 * belongs to none, and §56.1's newly accepted member has not been given one
 * yet — and an inner join would silently drop exactly the rows this screen
 * exists to surface.
 *
 * Narrowed by the tenant. It cannot matter — `barangay_id` references a row
 * whose municipality is this one — but writing the predicate is cheaper than
 * reasoning about the day that stops being true, and it is the same
 * `tenantOwned` the rest of the query is built from (§61,
 * CODING_STANDARDS 1.2).
 */
function barangayOfUser(context: TenantRequestContext): SQL {
  return tenantOwned(context, barangays, eq(barangays.id, users.barangayId));
}

/**
 * The barangay a *dropped* invitation named, joined under its own alias.
 *
 * An alias and not a second use of `barangays`, because a row can name two of
 * them: the barangay the member is in, and the one they were invited into and
 * did not get. One table in a query is one alias.
 */
const droppedBarangays = alias(barangays, "dropped_barangay");

/**
 * The spent invitation that explains an unassigned member, joined once (#66).
 *
 * `left`, because all but a handful of rows have none. Narrowed to the rows
 * carrying a reason, so the join is over exactly the rows §56's warning is
 * about — and `pending_invitations_dropped_member_key` makes at most one of
 * them exist per member, which is what lets this be a plain join rather than a
 * subquery deduplicating rows.
 *
 * Narrowed by the tenant as well, through the same `tenantOwned` the rest of the
 * query is built from (§61, CODING_STANDARDS 1.2): the join key is a Clerk user
 * id, which is not tenant-unique — §20.1 lets one person hold memberships in
 * several municipalities — so without the predicate a member of two
 * municipalities could carry the other one's explanation.
 */
function droppedScopeOfUser(context: TenantRequestContext): SQL {
  return tenantOwned(
    context,
    pendingInvitations,
    eq(pendingInvitations.clerkUserId, users.clerkUserId),
    isNotNull(pendingInvitations.droppedReason),
  );
}

const LISTED_COLUMNS = {
  id: users.id,
  clerkUserId: users.clerkUserId,
  role: users.role,
  barangayId: users.barangayId,
  barangayName: barangays.name,
  droppedBarangayName: droppedBarangays.name,
  status: users.status,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
};

/**
 * The filters §56 offers, as predicates the tenant predicate is narrowed by.
 *
 * `UNASSIGNED_BARANGAY` becomes `is null` rather than an equality against a
 * nullable value, which is the silent match-everything CODING_STANDARDS 1.4
 * warns about — and it is a filter *for* the rows with no barangay, which is
 * §56.1's "who still needs access", not the absence of a filter.
 */
function listFilters(query: UserListQuery): (SQL | undefined)[] {
  return [
    query.role === undefined ? undefined : eq(users.role, query.role),
    query.barangayId === undefined
      ? undefined
      : query.barangayId === UNASSIGNED_BARANGAY
        ? isNull(users.barangayId)
        : eq(users.barangayId, query.barangayId),
    query.status === undefined ? undefined : eq(users.status, query.status),
  ];
}

/**
 * What each of §56's sort keys is an order over. Total, so a key added to the
 * contract's closed set is a compile error here rather than a silent fallback
 * to whatever the database felt like returning.
 */
const SORT_COLUMNS: Readonly<Record<UserListQuery["sort"], PgColumn>> = {
  role: users.role,
  barangay: barangays.name,
  status: users.status,
  joined: users.createdAt,
};

export type MunicipalityUserPage = {
  readonly users: readonly MunicipalityUser[];
  /**
   * How many rows the filters match, not how many this page holds.
   *
   * Counted in the database beside the window rather than derived from the
   * page, because a page cannot know whether there is another one — and §56
   * exists so that "a large staff is manageable", which means saying how large
   * it is.
   */
  readonly total: number;
};

/**
 * The municipality's users, filtered, sorted and paged (§56).
 *
 * `actorScoped` and not bare `tenantOwned`, which is the whole of the read's
 * authorization story. §21.3 grants `org:user:read` to `barangay_admin` as
 * well as to `municipal_admin`, and a barangay administrator is not entitled to
 * the municipality's staff list — they are entitled to their own barangay's.
 * The scope decides which, in the query, through the predicate that is
 * `tenantOwned` narrowed by `barangay_id`; a row with no barangay belongs to
 * the municipality and not to any barangay, so a barangay-scoped actor does not
 * see it (CODING_STANDARDS 1.2, 1.4, §61). The municipality-wide surface — the
 * writes — is refused to them at the route.
 *
 * Every part of the request that shapes the result is applied here: the
 * filters, the order and the window. None of it happens in the page
 * (CODING_STANDARDS 4.7) — rows discarded in memory are rows the caller was
 * handed and may not have been entitled to hold.
 *
 * The join is `barangayOfUser`, which carries the tenant predicate too.
 */
export async function listMunicipalityUsers(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: UserListQuery,
): Promise<MunicipalityUserPage> {
  const where = actorScoped(context, users, ...listFilters(query));
  const order = query.direction === "desc" ? desc : asc;

  const [rows, [counted]] = await Promise.all([
    db
      .select(LISTED_COLUMNS)
      .from(users)
      .leftJoin(barangays, barangayOfUser(context))
      .leftJoin(pendingInvitations, droppedScopeOfUser(context))
      .leftJoin(droppedBarangays, eq(droppedBarangays.id, pendingInvitations.barangayId))
      .where(where)
      // The tiebreak is the id, which is UUID v7 and so orders by mint time
      // (ADR-0003). Every sort key above has ties — two users share a role,
      // a barangay, a status — and a page boundary falling inside one would
      // repeat or drop a row.
      .orderBy(order(SORT_COLUMNS[query.sort]), asc(users.id))
      // Re-applied rather than trusted from the boundary, as `listAuditLogs`
      // re-applies it: the ceiling is §82's property of the query, not of the
      // request.
      .limit(Math.min(query.limit, MAX_USER_PAGE_SIZE))
      .offset(query.offset),
    db.select({ total: count() }).from(users).where(where),
  ]);

  return { users: rows, total: Number(counted?.total ?? 0) };
}

/**
 * One of the municipality's users, joined to their barangay's name.
 *
 * `null` covers both "no such row" and "a row, but another municipality's",
 * indistinguishably, because the predicate is part of the lookup — the caller
 * reports both as §85's `NOT_FOUND`, which is what §15 and
 * CODING_STANDARDS 7.2 ask of a cross-tenant request.
 */
export async function findMunicipalityUser(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<MunicipalityUser | null> {
  const [row] = await db
    .select(LISTED_COLUMNS)
    .from(users)
    .leftJoin(barangays, barangayOfUser(context))
    .leftJoin(pendingInvitations, droppedScopeOfUser(context))
    .leftJoin(droppedBarangays, eq(droppedBarangays.id, pendingInvitations.barangayId))
    .where(tenantOwned(context, users, eq(users.id, id)))
    .limit(1);

  return row ?? null;
}

/**
 * The same row under its write lock (`SELECT … FOR UPDATE`), without the join.
 *
 * A mutation that audits a before-and-after has to read the before value and
 * write the after one without a second transaction slipping between them:
 * under READ COMMITTED two concurrent assignments would otherwise both see the
 * same `previous`, and the second audit row would name values that were never
 * current (§46). Only inside a transaction is that true, which is why every
 * caller is one.
 *
 * Without the join deliberately. `FOR UPDATE` over a left join would take a
 * lock on the barangay row too, and a barangay is read by every screen in the
 * municipality — locking one to change a user's role is a way to make two
 * unrelated operations wait on each other.
 */
export async function lockMirroredUser(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<MirroredUser | null> {
  const [row] = await db
    .select(MIRRORED_COLUMNS)
    .from(users)
    .where(tenantOwned(context, users, eq(users.id, id)))
    .limit(1)
    .for("update");

  return row ?? null;
}

/**
 * §56.1's MICS half: the barangay, and the mirrored copy of the role Clerk is
 * about to be told about.
 *
 * `last_event_at` is bumped to `observedAt`, and that is the part worth saying
 * out loud. It is the mirror's ordering guard (ADR-0005): a membership event
 * older than the column is ignored rather than applied. This write is the
 * newest assertion about the role there is, so stamping it keeps a webhook that
 * was already in flight when the administrator clicked — carrying the *old*
 * role — from landing afterwards and undoing it. The webhook for this very
 * change is stamped by Clerk after this, so it still applies, and it carries
 * the same role.
 *
 * `barangay_id` is not something a webhook can move at all (§22.1), so it needs
 * no such reasoning; the stamp is about the role travelling beside it.
 *
 * Returns `null` for an id this tenant has no row for, rather than throwing:
 * the caller decides what a missing user means, and for the route it is §85's
 * `NOT_FOUND`.
 */
export async function applyUserAssignment(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  input: UserAssignmentInput,
  observedAt: Date,
): Promise<MirroredUser | null> {
  const [row] = await db
    .update(users)
    .set({ role: input.role, barangayId: input.barangayId, lastEventAt: observedAt })
    .where(tenantOwned(context, users, eq(users.id, id)))
    .returning(MIRRORED_COLUMNS);

  return row ?? null;
}

/**
 * §56.2's MICS half, and the one CODING_STANDARDS 1.8 makes the immediate
 * authority on access: session resolution reads this column on every request,
 * so a deactivation closes the account now rather than when a token happens to
 * refresh (§16.5).
 *
 * `last_event_at` is bumped for `applyUserAssignment`'s reason and a sharper
 * one. Revoking the Clerk membership emits `organizationMembership.deleted`,
 * and a *stale* `created` still in flight from the invitation would otherwise
 * be newer than the row's old stamp and reopen the account this statement just
 * closed. The guard is what stops it, and the guard only helps if the row it
 * compares against has been stamped.
 *
 * `barangay_id` is untouched, which is what makes reactivation restore someone
 * to the scope they left rather than to none (§22.1).
 */
export async function markMirroredUserStatus(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  status: UserStatus,
  observedAt: Date,
): Promise<MirroredUser | null> {
  const [row] = await db
    .update(users)
    .set({ status, lastEventAt: observedAt })
    .where(tenantOwned(context, users, eq(users.id, id)))
    .returning(MIRRORED_COLUMNS);

  return row ?? null;
}

/**
 * The municipality's active administrators, locked (§56.2, §21.2).
 *
 * The ids and not a `count()`, because the rows have to be *locked*: two
 * administrators deactivating each other at the same moment would both count
 * two seats and both proceed, and the municipality would be left with none and
 * nobody able to invite one back. `FOR UPDATE` over the matching rows makes the
 * second attempt wait for the first and then see one seat, which is the answer
 * that refuses it. An aggregate takes no row locks, which is why this is not
 * one.
 *
 * The actor's own row is among them when they are an administrator, so this
 * covers deactivating oneself and deactivating the last colleague alike — the
 * hole is the empty seat, not who emptied it.
 */
export async function lockActiveMunicipalAdmins(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<readonly string[]> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(
      tenantOwned(
        context,
        users,
        eq(users.role, MUNICIPAL_ADMIN_ROLE),
        eq(users.status, "ACTIVE"),
      ),
    )
    .for("update");

  return rows.map((row) => row.id);
}
