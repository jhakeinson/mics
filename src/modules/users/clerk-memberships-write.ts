import { clerkClient } from "@clerk/nextjs/server";

/**
 * The Clerk half of §56's user management (#61): the role on an organization
 * membership, and whether the membership exists at all.
 *
 * One seam, for `./clerk-memberships.ts`'s reason and
 * `src/modules/municipalities/organizations.ts`'s: the second system a user
 * lives in is *written* from exactly one file, which is why
 * `tests/unit/clerk-sdk-boundary.test.ts` pins the list of files allowed to
 * import the SDK at all. Kept apart from the read seam beside it because the
 * two have different callers and different lifetimes — that one is an
 * operator's command with no request behind it and resolves its key through
 * `serverEnv()`, and these are request-time writes and use the Next SDK's
 * request-scoped `clerkClient()`.
 *
 * Every function takes the organization and the user as Clerk knows them, and
 * both come off the mirror row the tenant predicate returned — never off the
 * request (§14, CODING_STANDARDS 1.1). There is no way to spell a membership in
 * another municipality's organization from here.
 *
 * None of these is a transaction and none of them can be rolled back, which is
 * the constraint `./administration.ts` is built around rather than one it
 * hides: MICS writes first and Clerk last, so a Clerk failure takes the MICS
 * half down with it and leaves nothing half-applied (§56.1).
 */

/** Whether a Clerk failure is "there is already such a membership". */
function isAlreadyAMember(thrown: unknown): boolean {
  if (typeof thrown !== "object" || thrown === null) {
    return false;
  }

  const status = (thrown as { status?: unknown }).status;

  // 422 is what Clerk answers a `createOrganizationMembership` for a user who
  // is already in the organization. Narrow on purpose: a rate limit or an
  // expired secret must not be read as "already there", or a reactivation would
  // report success having done nothing (CODING_STANDARDS 2.1).
  return status === 422 || status === 409;
}

/**
 * Sets the role on an existing membership (§56.1's Clerk half, §21.2).
 *
 * The role set is Clerk's and instance-wide (§16.4), so a role this build has
 * never heard of would be Clerk's to refuse — but it cannot arrive: the
 * contract parses the role against §21.2's closed list before this is reached.
 */
export async function setMembershipRole(
  clerkOrgId: string,
  clerkUserId: string,
  role: string,
): Promise<void> {
  const client = await clerkClient();

  await client.organizations.updateOrganizationMembership({
    organizationId: clerkOrgId,
    userId: clerkUserId,
    role,
  });
}

/**
 * Revokes the membership (§56.2's Clerk half).
 *
 * The slower half of a deactivation and not the one that closes the account:
 * `users.status` is what every request is checked against, and it is already
 * written when this runs (§16.5, CODING_STANDARDS 1.8). This is what stops the
 * account being a member of the organization at all, so the next token
 * refresh — or a token minted for another surface — carries nothing.
 *
 * It emits `organizationMembership.deleted`, which the webhook mirrors to the
 * status this deactivation has already written (§16.3, `statusAfter`). The two
 * agreeing is the point: the mirror converges on the same value from both
 * directions.
 */
export async function revokeMembership(
  clerkOrgId: string,
  clerkUserId: string,
): Promise<void> {
  const client = await clerkClient();

  await client.organizations.deleteOrganizationMembership({
    organizationId: clerkOrgId,
    userId: clerkUserId,
  });
}

/**
 * Puts the membership back, at the role the mirror still holds (§56.2).
 *
 * `createOrganizationMembership` and not an invitation, which is what
 * "reactivation brings someone back from leave without a new invitation"
 * requires: the Clerk user already exists and already has credentials, so
 * adding them straight back to the organization is the whole of it. §56.1's
 * invitation flow is for somebody who has never been a member.
 *
 * Idempotent, and it has to be. A deactivation whose revoke failed leaves MICS
 * closed and Clerk still holding the membership (see `./administration.ts`),
 * and the reactivation of that account must succeed rather than fail on a
 * membership that is already there — so "already a member" falls through to
 * setting the role, which is the state this function promises either way.
 */
export async function restoreMembership(
  clerkOrgId: string,
  clerkUserId: string,
  role: string,
): Promise<void> {
  const client = await clerkClient();

  try {
    await client.organizations.createOrganizationMembership({
      organizationId: clerkOrgId,
      userId: clerkUserId,
      role,
    });
  } catch (thrown) {
    if (!isAlreadyAMember(thrown)) {
      throw thrown;
    }

    await setMembershipRole(clerkOrgId, clerkUserId, role);
  }
}
