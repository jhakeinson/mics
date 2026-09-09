import { actorMemberships } from "@/modules/users";

/**
 * Whether the actor's MICS account is still allowed to act (PRD §16.5, §56.2,
 * CODING_STANDARDS 1.8).
 *
 * The one status check in the codebase, and the reason it is its own seam: the
 * *source* of the answer changed once already — it read Clerk user metadata
 * until the `users` mirror existed — and its call site in
 * `src/modules/auth/session.ts` did not move when it did. A second check
 * somewhere else is the divergence 1.8 exists to prevent, so there is none.
 */

/** The two states `users.status` has, as far as access is concerned (§56.2). */
export type AccountStatus = "ACTIVE" | "INACTIVE";

/**
 * Reads the actor's status from the mirror, keyed by the Clerk user id the
 * verified session named.
 *
 * The read is the request's one mirror read, memoized with the rest of the
 * resolution (`actorMemberships`, ADR-0002), so this costs no query of its own.
 *
 * Two readings are deliberate, and both follow from `users.status` being a
 * column on a *membership* rather than on a person (§16.2, §56.2).
 *
 * An actor holding memberships is `INACTIVE` only when **none** of them is
 * active. Refusing on any one inactive row would lock §20.1's multi-municipality
 * user out everywhere the moment one of their memberships was closed out — and
 * it would never be right, because §56.2 revokes the Clerk organization
 * membership alongside the status flip, so the municipality whose row went
 * inactive already refuses them as `NOT_A_MEMBER`.
 *
 * An actor with **no** mirror row at all is not deactivated, and is not refused
 * here. The platform's own hostname legitimately serves a user who holds no
 * organization membership — §21.1's super administrator is granted in Clerk
 * user metadata, not by a membership (§20.2). A *tenant* request from an
 * unmirrored actor is refused after reconciliation, by `NOT_MIRRORED`, which is
 * a statement about the actor existing rather than about their status.
 */
export async function readAccountStatus(clerkUserId: string): Promise<AccountStatus> {
  const memberships = await actorMemberships(clerkUserId);

  if (memberships.length === 0) {
    return "ACTIVE";
  }

  return memberships.some((membership) => membership.status === "ACTIVE")
    ? "ACTIVE"
    : "INACTIVE";
}
