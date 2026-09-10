import type { SchemaDatabase } from "@/db/client";
import { AppError } from "@/lib/errors/app-error";

import { claimInvitedScope, settleInvitedScope } from "./invited-scope";
import type { MembershipEvent } from "./membership-event";
import { discardPendingInvitation } from "./pending-invitations";
import {
  claimWebhookEvent,
  findMunicipalityIdByClerkOrgId,
  upsertMirroredMembership,
} from "./repository";

/**
 * The mirror's only writer (PRD §16.2, §16.3, ADR-0005).
 *
 * Delivery is at-least-once and unordered, so both hazards are designed for
 * rather than hoped against, and each has its own answer:
 *
 * - **Replay** — the same message twice — is answered by the
 *   `processed_webhook_events` ledger, which claims the Svix message id *inside
 *   this transaction* (§84, CODING_STANDARDS 4.2). Either the id and the mirror
 *   write both land or neither does, so a redelivery cannot find the id
 *   recorded and the row missing.
 * - **Reordering** — a stale event after a newer one — is answered by the
 *   ordering guard in `upsertMirroredMembership`, which compares the event's own
 *   `updated_at` against the row's `last_event_at`.
 *
 * Written as one transaction and no retries: a failure leaves nothing behind,
 * and Svix's own redelivery is the retry.
 *
 * It is also where a barangay chosen at invite time is applied (#66,
 * ADR-0017), and that is here rather than in a writer of its own precisely so
 * that it stays one writer under one ordering rule: the pending invitation is
 * read, and the barangay it names is written *by the same upsert* that writes
 * the role. A follow-up job would be the second writer §16.3 does not have, and
 * would race this one.
 */

/** What one delivery did, and what the route answers with. */
export type MembershipMirrorOutcome =
  /** The mirror now holds this event. */
  | "APPLIED"
  /** The Svix message id was already in the ledger, so this delivery did nothing. */
  | "REPLAYED"
  /** The row already held a newer event for this member, so this one was not applied. */
  | "STALE";

/**
 * Every answer a delivery can get, mirror or not — the type the route reports.
 *
 * Named here beside the three rather than widened at the route, so the four
 * outcomes are one closed union a later reader can switch on.
 */
export type WebhookDeliveryOutcome =
  | MembershipMirrorOutcome
  /** An `organizationInvitation.revoked`: its pending scope is gone (#66). */
  | "RETIRED"
  /** Not one of the events this handler records: claimed, and nothing else. */
  | "IGNORED";

export type MembershipDelivery = {
  /** The `svix-id` of this delivery — the ledger's key, not the event's identity. */
  readonly messageId: string;
  readonly event: MembershipEvent;
  /**
   * The id §86 ties this delivery's log lines together by, passed in rather
   * than read here.
   *
   * It reaches an audit row: a scope the arriving membership could not be given
   * is recorded (§46, `settleInvitedScope`), and an audit row with no
   * correlation id is a row an operator cannot read the surrounding failure
   * beside. Passed as data for ADR-0002's reason — this module takes its
   * database as an argument and reaches for no request-scoped accessor of its
   * own.
   */
  readonly correlationId: string;
};

/**
 * Applies one delivered membership event to the mirror.
 *
 * Takes its database as an argument (ADR-0002) and needs a transactional one:
 * the ledger claim and the mirror write commit together, which the `neon-http`
 * driver cannot do at all (CODING_STANDARDS 4.3), so the route hands in
 * `transactionalDb()`.
 *
 * An organization no municipality claims is refused, and refused *after* the
 * ledger claim so the whole transaction rolls back — the id is not recorded, and
 * Svix's redeliveries become the retry. That is the wanted behaviour rather than
 * a leak: a municipality is provisioned in two systems (ADR-0005), so a first
 * membership can genuinely arrive before the row carries its `clerk_org_id`, and
 * an event dropped as processed then would leave the mirror missing a member
 * forever. What the *caller* is told is `NOT_FOUND`'s generic refusal, which
 * names no organization and confirms none (§15, CODING_STANDARDS 7.2).
 */
export async function applyMembershipEvent(
  db: SchemaDatabase,
  delivery: MembershipDelivery,
): Promise<MembershipMirrorOutcome> {
  const { messageId, event } = delivery;

  return db.transaction(async (tx) => {
    if (!(await claimWebhookEvent(tx, messageId, event.type))) {
      return "REPLAYED";
    }

    const municipalityId = await findMunicipalityIdByClerkOrgId(tx, event.clerkOrgId);

    if (municipalityId === null) {
      throw new AppError("NOT_FOUND", {
        detail: "A membership event named an organization no municipality claims",
        logFields: {
          refusalReason: "UNCLAIMED_ORGANIZATION",
          eventType: event.type,
          // The organization id, which is Clerk's and is in the operator's
          // dashboard already; the log is where it belongs rather than the
          // response (CODING_STANDARDS 7.1).
          clerkOrgId: event.clerkOrgId,
        },
      });
    }

    // Before the write, because the barangay has to be part of it. The claim
    // takes the pending row's write lock and decides what may be applied; a
    // barangay that is no longer assignable is dropped here rather than
    // written, which is what stops an invitation being a back door around
    // §47 (`claimInvitedScope`).
    const claim = await claimInvitedScope(tx, municipalityId, event, new Date());

    if (!(await upsertMirroredMembership(tx, municipalityId, event, claim?.barangayId ?? null))) {
      // Stale, so the invitation is left outstanding rather than spent: the
      // event that is genuinely about this arrival has still to be applied, and
      // it is the one that should carry the scope (ADR-0005).
      return "STALE";
    }

    if (claim !== null) {
      await settleInvitedScope(
        tx,
        claim,
        {
          municipalityId,
          clerkUserId: event.clerkUserId,
          correlationId: delivery.correlationId,
        },
        new Date(),
      );
    }

    return "APPLIED";
  });
}

/**
 * Retires the pending scope of an invitation Clerk says was revoked (#66,
 * ADR-0017).
 *
 * The same shape as the mirror's own write and for the same reasons: the ledger
 * claim and the delete commit together, so a redelivery cannot find the message
 * recorded and the row still there (§84).
 *
 * No municipality is resolved, and none is needed. The row is keyed by Clerk's
 * own invitation id inside a Svix-verified payload, so it names one row or
 * none — and a revocation for an invitation issued before this table existed,
 * or for one already accepted, is the `none` case and is not an error.
 */
export async function retirePendingInvitation(
  db: SchemaDatabase,
  messageId: string,
  eventType: string,
  clerkInvitationId: string,
): Promise<Extract<WebhookDeliveryOutcome, "RETIRED" | "REPLAYED">> {
  return db.transaction(async (tx) => {
    if (!(await claimWebhookEvent(tx, messageId, eventType))) {
      return "REPLAYED";
    }

    await discardPendingInvitation(tx, clerkInvitationId);

    return "RETIRED";
  });
}

/**
 * Records a delivery the mirror has nothing to do with, so Svix stops retrying
 * it (§16.3).
 *
 * An endpoint subscribed to more than the three membership events is a
 * configuration this handler tolerates: the id is claimed, nothing else
 * happens, and the answer is a 200. Separate from `applyMembershipEvent`
 * because there is no event to apply — and still a ledger write, because a
 * 200 with nothing recorded would make the *next* delivery of the same message
 * indistinguishable from a first one.
 */
export async function recordUnmirroredEvent(
  db: SchemaDatabase,
  messageId: string,
  eventType: string,
): Promise<void> {
  await claimWebhookEvent(db, messageId, eventType);
}
