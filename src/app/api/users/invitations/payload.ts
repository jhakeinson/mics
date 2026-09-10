import type { IssuedInvitation } from "@/modules/users";

/**
 * What §56.1's invitation surface puts on the wire (#60).
 *
 * No municipality and no organization id. The invitation belongs to the
 * hostname's tenant, there was no parameter that could have named another, and
 * echoing either back would suggest there had been (§14,
 * CODING_STANDARDS 1.1).
 *
 * No accept URL either, and that absence is a decision. Clerk returns the
 * ticket link it emails, and returning it here would let the address be joined
 * by whoever *sent* the invitation rather than by whoever received it — which
 * is the one property §56.1 asks for, that the invitee sets their own
 * credentials and no secret travels between two people. The invitation is
 * identified by its Clerk id, which is what §56's screen revokes and re-sends
 * by.
 *
 * `expiresAt` travels because it is the question an administrator asks next —
 * a colleague who has not accepted has a link with a life on it — and it is
 * serialized here rather than left to `Response.json` to turn a `Date` into a
 * string behind the type's back.
 */
export type InvitationPayload = Omit<IssuedInvitation, "expiresAt"> & {
  expiresAt: string;
};

export function invitationPayload(invitation: IssuedInvitation): InvitationPayload {
  return {
    id: invitation.id,
    emailAddress: invitation.emailAddress,
    role: invitation.role,
    expiresAt: invitation.expiresAt.toISOString(),
  };
}
