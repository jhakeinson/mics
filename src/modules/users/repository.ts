import { eq, lte, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
  municipalities,
  processedWebhookEvents,
  users,
  type UserStatus,
} from "@/db/schema";

import { statusAfter, type MembershipEvent } from "./membership-event";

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
 * The one read of `users` below is the same shape of exception, and the only
 * one: `findActorMemberships` is keyed by the `clerk_user_id` the *verified
 * session* named, and it exists because §16.5's status check runs before the
 * hostname has been resolved, so there is no tenant in hand to filter by — the
 * whole point of checking status first is that the answer is the same on every
 * hostname and cannot be used to probe which municipalities exist (§15).
 * `users_clerk_user_id_idx` is declared for exactly this lookup. It is not a
 * hole: the key is the actor's own identity rather than anything a caller sent,
 * and every row it can return is one of that actor's own memberships. A query
 * answering "who are *this tenant's* users" is a different question, needs the
 * predicate and therefore needs a request context, and belongs to §56's surface
 * and the ticket that builds it.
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
 * Writes one membership into the mirror, and reports whether the event was
 * applied or was older than what the row already held.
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
 */
export async function upsertMirroredMembership(
  db: SchemaDatabase,
  municipalityId: string,
  event: MembershipEvent,
): Promise<boolean> {
  const applied = await db
    .insert(users)
    .values({
      municipalityId,
      clerkOrgId: event.clerkOrgId,
      clerkUserId: event.clerkUserId,
      role: event.role,
      status: statusAfter(event.type),
      lastEventAt: event.eventAt,
    })
    .onConflictDoUpdate({
      target: [users.clerkOrgId, users.clerkUserId],
      set: {
        role: sql`excluded.role`,
        status: sql`excluded.status`,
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
export type MirroredMembership = {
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
): Promise<MirroredMembership[]> {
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
