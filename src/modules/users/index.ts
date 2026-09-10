/**
 * The users mirror's public surface (PRD §16.2).
 *
 * No write function of the repository is exported, and each of the three writers
 * is exported as the transaction that makes it safe instead.
 *
 * `applyMembershipEvent` is the webhook's, and it is the transaction that holds
 * the ledger claim beside the write (ADR-0005, §84) — a caller able to reach
 * `upsertMirroredMembership` directly could mirror a membership with nothing
 * recording that the delivery had been applied, which is the whole mechanism.
 *
 * `actorMemberships` is session resolution's own read: the current actor's
 * memberships, once per request, carrying the status §16.5 refuses on, the
 * `actor_id` and `actor_role` §46 records, and the barangay §22.1 narrows scope
 * by.
 *
 * §56's management surface (#61) is the rest. Its two mutations are exported
 * and the repository's writes behind them are not, for the reason
 * `@/modules/barangays` gives: each commits its audit row in the same
 * transaction as its change (§84), and a caller able to reach
 * `markMirroredUserStatus` directly could close an account with nothing in the
 * trail to say who did — and, here, without the Clerk half of §56.2 happening
 * at all.
 *
 *
 * §56.1's invitation is exported beside them, and it writes no mirror row: it
 * asks Clerk to invite an address, records the barangay the administrator chose
 * for them (#66, ADR-0017) and records who did (§46). The mirror row appears
 * when the invitee accepts and the webhook lands, which is where the chosen
 * barangay is applied and where an unchosen one stays unchosen — see
 * `./invitation` and `./invited-scope`.
 *
 * `./pending-invitations` is not exported. It is the pending row's storage, and
 * every one of its writes belongs to a transaction that commits something else
 * beside it: the invitation's audit row (§84), or the mirror write the scope is
 * part of. A caller able to reach it directly could record a scope with nothing
 * in the trail saying who chose it, or apply one without the ordering guard the
 * webhook's write carries (ADR-0005).
 *
 * §21.4's platform-initiated invitation is exported beside it (#68). It is a
 * second operation rather than an option on the first: the municipality is an
 * input there and the hostname's tenant here, and that difference is the whole
 * of the boundary §21.4 keeps. It writes no mirror row either, and records its
 * scope on the same `pending_invitations` row the webhook already reads.
 *
 * `contract.ts` is deliberately not re-exported. It is the file the management
 * screen's `"use client"` code imports, and a barrel that also re-exports the
 * repository would pull the database client and the `pg` driver into the
 * browser bundle (CODING_STANDARDS 6.6).

 */
export { verifyClerkWebhook, SVIX_MESSAGE_ID_HEADER } from "./clerk-signature";
export {
  readWebhookEvent,
  INVITATION_EVENT_TYPE,
  MEMBERSHIP_EVENT_TYPES,
  type MembershipEvent,
  type MembershipEventType,
  type WebhookEvent,
} from "./membership-event";
export {
  applyMembershipEvent,
  recordUnmirroredEvent,
  retirePendingInvitation,
  type MembershipDelivery,
  type MembershipMirrorOutcome,
  type WebhookDeliveryOutcome,
} from "./mirror";
export { actorMemberships } from "./actor";
export {
  assignUserScope,
  setUserActivation,
  USER_ASSIGNED,
  USER_DEACTIVATED,
  USER_ENTITY_TYPE,
  USER_REACTIVATED,
  type ActivationOutcome,
} from "./administration";
export {
  findMunicipalityUser,
  listMunicipalityUsers,
  type ActorMembership,
  type MunicipalityUser,
  type MunicipalityUserPage,
  type UserStatus,
} from "./repository";
export { inviteUser, USER_INVITED, type InvitedScope } from "./invitation";
export {
  invitePlatformUser,
  requireInvitableMunicipality,
  type InvitationTarget,
} from "./platform-invitation";
export {
  USER_INVITATION_ENTITY_TYPE,
  USER_INVITATION_SCOPE_DROPPED,
} from "./invited-scope";
export {
  issueOrganizationInvitation,
  type InvitationOutcome,
  type InvitationRequest,
  type IssuedInvitation,
  type OrganizationInvitationIssuer,
} from "./clerk-invitations";

