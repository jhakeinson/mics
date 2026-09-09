import { eq, isNotNull, lte, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
  municipalities,
  processedWebhookEvents,
  users,
  type UserStatus,
} from "@/db/schema";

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
 * So there is no untenanted read of a tenant-owned table here. A query
 * answering "who are *this tenant's* users" at request time is a different
 * question again, needs the predicate and a request context both, and belongs
 * to §56's surface and the ticket that builds it.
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
 * `municipality_id` and `barangay_id` are absent by construction rather than by
 * being omitted from a `set` clause: no writer is given a way to name them. The
 * tenant is the argument the lookup produced, and the barangay is MICS's own
 * (§22.1) and belongs to §56.1's assignment.
 */
type MirrorRow = {
  readonly clerkOrgId: string;
  readonly clerkUserId: string;
  readonly role: string;
  readonly status: UserStatus;
  readonly lastEventAt: Date;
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
 * Two columns are deliberately absent from `set`. `barangay_id` is MICS's own
 * (§22.1) and Clerk knows nothing about it, so a membership update must never
 * clear an assignment an administrator made (§56.1). `municipality_id` is not
 * re-asserted either: the row's tenant is where its barangay assignment and
 * Phase 6's residents live, and an organization remapped to another
 * municipality is a migration, not a webhook.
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
