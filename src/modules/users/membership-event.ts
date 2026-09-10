import { z } from "zod";

/**
 * Clerk's `organizationMembership.*` payloads, narrowed to the four facts the
 * mirror records (PRD §16.2, §16.3).
 *
 * Pure: no database, no request, no SDK — so the parsing and the ordering
 * comparison are unit-testable on their own (CODING_STANDARDS 8.1). The
 * payload has already had its Svix signature verified by the time it arrives
 * here, so this is not a trust boundary; it is the place the wire shape is
 * turned into ours once, rather than being indexed into all over the applier
 * (CODING_STANDARDS 2.4).
 */

/** The three events that carry a membership change the mirror mirrors (§16.3). */
export const MEMBERSHIP_EVENT_TYPES = [
  "organizationMembership.created",
  "organizationMembership.updated",
  "organizationMembership.deleted",
] as const;

export type MembershipEventType = (typeof MEMBERSHIP_EVENT_TYPES)[number];

/**
 * A membership change, in MICS's own terms.
 *
 * `eventAt` is Clerk's `updated_at` for the membership and not the time we
 * received it: delivery is unordered, so the arrival time says nothing about
 * which of two events is newer. It is the value the ordering guard compares
 * (ADR-0005).
 */
export type MembershipEvent = {
  readonly type: MembershipEventType;
  readonly clerkOrgId: string;
  readonly clerkUserId: string;
  readonly role: string;
  readonly eventAt: Date;
};

const TYPES: ReadonlySet<string> = new Set(MEMBERSHIP_EVENT_TYPES);

/**
 * The envelope every Clerk event shares. Read first and on its own, so an event
 * this phase does not mirror — `user.updated`, `organization.deleted` — is
 * recognised as such without its payload having to satisfy a membership shape
 * it was never going to (§16.3).
 */
const envelope = z.object({ type: z.string().min(1) });

/**
 * The membership payload proper: the organization the membership is in, the
 * user it belongs to, the role, and Clerk's own last-modified stamp.
 *
 * `snake_case` because that is the wire, and the only place in the codebase it
 * appears (CODING_STANDARDS 4.1 governs our columns, not Clerk's JSON).
 */
const membershipPayload = z.object({
  data: z.object({
    organization: z.object({ id: z.string().min(1) }),
    public_user_data: z.object({ user_id: z.string().min(1) }),
    role: z.string().min(1),
    /** Milliseconds since the epoch, as Clerk sends it. */
    updated_at: z.number().int().nonnegative(),
  }),
});

/**
 * What one delivery turned out to be: always the event type Clerk declared, and
 * the membership change when it is one of the three the mirror records.
 *
 * The type is reported even when there is no membership, because the ledger
 * records it: an event this phase ignores is still a delivery that must be
 * marked processed, and a row saying only "something arrived" would be no use to
 * the operator reading that table.
 */
export type WebhookEvent = {
  readonly eventType: string;
  readonly membership: MembershipEvent | null;
};

/**
 * Reads a verified payload.
 *
 * A `null` membership is the expected condition rather than an error: a Clerk
 * endpoint subscribed to more than the three events above is a configuration a
 * webhook should tolerate, so the caller records the delivery as processed and
 * answers 200, and Svix stops retrying (CODING_STANDARDS 2.1).
 *
 * A payload that *claims* to be one of the three and does not fit throws
 * instead, and the loudness is the point: the signature proved Clerk sent it,
 * so a shape we cannot read is a contract change between Clerk and us, not
 * untrusted input to be shrugged off. It is refused, nothing is written, and
 * the redeliveries are the alarm.
 */
export function readWebhookEvent(payload: unknown): WebhookEvent {
  const { type } = envelope.parse(payload);

  if (!TYPES.has(type)) {
    return { eventType: type, membership: null };
  }

  const { data } = membershipPayload.parse(payload);

  return {
    eventType: type,
    membership: {
      type: type as MembershipEventType,
      clerkOrgId: data.organization.id,
      clerkUserId: data.public_user_data.user_id,
      role: data.role,
      eventAt: new Date(data.updated_at),
    },
  };
}

/**
 * The two states a mirrored membership can be in — `user_status`'s values
 * (§56.2), restated rather than imported so this file and the reconciliation
 * plan beside it stay free of the schema and of Drizzle. They cannot drift:
 * `src/modules/users/repository.ts` builds its rows from both types, so a third
 * enum member would fail to compile there.
 */
export type MirroredStatus = "ACTIVE" | "INACTIVE";

/**
 * The status a membership event leaves the mirrored user in (§56.2).
 *
 * A removal closes the membership out rather than deleting the row: §46 needs
 * the actor's role at the time of an action long after they have gone, and
 * Phase 6's residents are attributed to these rows
 * (CODING_STANDARDS 4.5's reasoning, applied to a user).
 */
export function statusAfter(type: MembershipEventType): MirroredStatus {
  return type === "organizationMembership.deleted" ? "INACTIVE" : "ACTIVE";
}
