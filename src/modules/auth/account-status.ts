import { actorMemberships, type MirroredMembership } from "@/modules/users";

/**
 * Whether the actor's MICS account is still allowed to act (PRD §16.5, §56.2,
 * CODING_STANDARDS 1.8).
 *
 * The one place `users.status` is *interpreted*, and the reason it is its own
 * seam: the source of the answer changed once already — it read Clerk user
 * metadata until the mirror existed — and the call site in
 * `src/modules/auth/session.ts` did not move when it did.
 *
 * One rule, `isActiveMembership`, and one module that owns it. What 1.8 forbids
 * is a *parallel* check reading a different source, which is how the two answers
 * drift apart; there is none. What it requires is that the column beat the
 * session token everywhere access is decided, and access is decided at two
 * moments a single call cannot span — see `readAccountStatus` below.
 */

/**
 * Whether one mirrored membership is live.
 *
 * The whole rule, in one predicate both callers share, so "active" cannot come
 * to mean two things. `INACTIVE` is §56.2's deactivation and the closed-out row
 * an `organizationMembership.deleted` leaves behind (`statusAfter`); nothing
 * else exists, and the enum has two members so that stays true.
 */
export function isActiveMembership(membership: Pick<MirroredMembership, "status">): boolean {
  return membership.status === "ACTIVE";
}

/** The two states `users.status` has, as far as access is concerned (§56.2). */
export type AccountStatus = "ACTIVE" | "INACTIVE";

/**
 * Whether the actor may act *at all*, before the hostname has been resolved.
 *
 * This is the wider of the rule's two applications, and it is wider because it
 * has to be: `users.status` is a column on a *membership* (§16.2, §56.2), and
 * at this point in the resolution there is no tenant to say which membership is
 * being served. Answering here anyway is deliberate — the answer is then the
 * same on every hostname and cannot be used to probe which municipalities exist
 * (§15). The narrower application, against the row that actually serves the
 * request, is `isActiveMembership` in `resolveSession` once §20's reconciliation
 * has settled; it is the same predicate over the same read, not a second source.
 *
 * So an actor holding memberships is `INACTIVE` only when **none** of them is
 * active. Refusing on any one inactive row would lock §20.1's
 * multi-municipality user out everywhere the moment a single membership was
 * closed out, and a closed-out row is kept forever (§46).
 *
 * An actor with **no** mirror row at all is not deactivated and is not refused
 * here. The platform's own hostname legitimately serves a user who holds no
 * organization membership — §21.1's super administrator is granted in Clerk
 * user metadata, not by a membership (§20.2). A *tenant* request from an
 * unmirrored actor is refused after reconciliation, by `NOT_MIRRORED`, which is
 * a statement about the actor existing rather than about their status.
 *
 * The read is the request's one mirror read, memoized with the rest of the
 * resolution (`actorMemberships`, ADR-0002), so this costs no query of its own.
 */
export async function readAccountStatus(clerkUserId: string): Promise<AccountStatus> {
  const memberships = await actorMemberships(clerkUserId);

  if (memberships.length === 0) {
    return "ACTIVE";
  }

  return memberships.some(isActiveMembership) ? "ACTIVE" : "INACTIVE";
}
