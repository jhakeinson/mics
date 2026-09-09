/**
 * The users mirror's public surface (PRD §16.2).
 *
 * The repository's write functions are not exported. `applyMembershipEvent` is
 * the only way a mirror row is written, and it is the transaction that holds
 * the ledger claim beside the write (ADR-0005, §84) — a caller able to reach
 * `upsertMirroredMembership` directly could mirror a membership with nothing
 * recording that the delivery had been applied, which is the whole mechanism.
 *
 * Nothing reads the mirror in production yet: this ticket ends with rows that
 * are correct under replay and reordering, and the next one points session
 * resolution at them (§16.5, §22.1).
 */
export { verifyClerkWebhook, SVIX_MESSAGE_ID_HEADER } from "./clerk-signature";
export {
  readWebhookEvent,
  MEMBERSHIP_EVENT_TYPES,
  type MembershipEvent,
  type MembershipEventType,
  type WebhookEvent,
} from "./membership-event";
export {
  applyMembershipEvent,
  recordUnmirroredEvent,
  type MembershipDelivery,
  type MembershipMirrorOutcome,
  type WebhookDeliveryOutcome,
} from "./mirror";
export type { UserStatus } from "./repository";
