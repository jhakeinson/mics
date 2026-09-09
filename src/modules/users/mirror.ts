import type { SchemaDatabase } from "@/db/client";
import { AppError } from "@/lib/errors/app-error";

import type { MembershipEvent } from "./membership-event";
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
  /** Not one of the three events the mirror records: claimed, and nothing else. */
  | "IGNORED";

export type MembershipDelivery = {
  /** The `svix-id` of this delivery — the ledger's key, not the event's identity. */
  readonly messageId: string;
  readonly event: MembershipEvent;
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

    return (await upsertMirroredMembership(tx, municipalityId, event))
      ? "APPLIED"
      : "STALE";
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
