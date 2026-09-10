/**
 * The users mirror's public surface (PRD §16.2).
 *
 * The repository's write functions are not exported. `applyMembershipEvent` is
 * the only way a mirror row is written, and it is the transaction that holds
 * the ledger claim beside the write (ADR-0005, §84) — a caller able to reach
 * `upsertMirroredMembership` directly could mirror a membership with nothing
 * recording that the delivery had been applied, which is the whole mechanism.
 *
 * The read half is `actorMemberships`, and it is the only one: session
 * resolution asks for the current actor's own memberships, once per request, and
 * gets the status §16.5 refuses on, the `actor_id` and `actor_role` §46 records,
 * and the barangay §22.1 narrows scope by. A query answering "who are this
 * tenant's users" is §56's surface and needs a request context to carry the
 * tenant predicate, so it is not here.
 *
 * §56.1's invitation is exported beside them, and it writes no mirror row: it
 * asks Clerk to invite an address and records who did (§46). The row appears
 * when the invitee accepts and the webhook lands, which is why they arrive
 * scoped to nothing — see `./invitation`.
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
export { actorMemberships } from "./actor";
export type { ActorMembership, UserStatus } from "./repository";
export {
  inviteUser,
  USER_INVITATION_ENTITY_TYPE,
  USER_INVITED,
} from "./invitation";
export {
  issueOrganizationInvitation,
  type InvitationOutcome,
  type InvitationRequest,
  type IssuedInvitation,
  type OrganizationInvitationIssuer,
} from "./clerk-invitations";
