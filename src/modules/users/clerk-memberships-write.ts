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
 *
 * Every call is bounded — see `WRITE_TIMEOUT_MS`. Two of the three are made
 * with a transaction open and its row locks held, so "Clerk is slow" must not
 * become "nobody in this municipality can be administered".
 */

/**
 * How long a membership write may take before it is treated as failed.
 *
 * It exists because of *where* these are called from. `assignUserScope` and the
 * reactivation half of `setUserActivation` call Clerk as the last statement
 * inside their transaction, which by then holds `FOR UPDATE` locks on the
 * target row and on every active `municipal_admin` seat (§56.2's guard). With
 * no ceiling, one hanging request would hold those locks for as long as the
 * socket stayed open and every other user-management write in the municipality
 * would queue behind it.
 *
 * Generous rather than tight: this is an administrator waiting on a deliberate
 * action, not a page load, and a timeout that fired on an ordinary slow minute
 * would roll back changes that would have succeeded. What it rules out is the
 * unbounded case.
 *
 * A timeout is reported as a failure, which is the safe reading: the caller
 * rolls the MICS half back and says nothing was applied. Clerk may still have
 * applied the write it did not answer for in time — which is the same state a
 * commit failure leaves, and the same thing repairs it: the membership webhook
 * converges the mirror (#58), and `pnpm db:mirror:reconcile` (#62) is the
 * fallback when it does not arrive.
 */
const WRITE_TIMEOUT_MS = 10_000;

/**
 * The call, or a failure once the ceiling passes.
 *
 * `Promise.race` and not an abort signal: Clerk's backend client takes no
 * signal for these endpoints, so the request is not cancelled — what is bounded
 * is how long *we* wait, which is what the lock-holding above is about. The
 * timer is cleared either way, so a resolved call leaves nothing pending to
 * keep the process alive.
 */
async function bounded<T>(operation: string, call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  // The losing side of a race is still a live promise. If the timer wins and
  // the request fails afterwards, that rejection has nobody waiting on it and
  // Node reports an unhandled rejection — a log line about a call we already
  // answered for, and on some configurations a crashed process.
  call.catch(() => {});

  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Clerk did not answer ${operation} within ${WRITE_TIMEOUT_MS}ms`)),
          WRITE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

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

  await bounded(
    "a role change",
    client.organizations.updateOrganizationMembership({
      organizationId: clerkOrgId,
      userId: clerkUserId,
      role,
    }),
  );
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

  await bounded(
    "a membership revoke",
    client.organizations.deleteOrganizationMembership({
      organizationId: clerkOrgId,
      userId: clerkUserId,
    }),
  );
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
    await bounded(
      "a membership restore",
      client.organizations.createOrganizationMembership({
        organizationId: clerkOrgId,
        userId: clerkUserId,
        role,
      }),
    );
  } catch (thrown) {
    if (!isAlreadyAMember(thrown)) {
      throw thrown;
    }

    await setMembershipRole(clerkOrgId, clerkUserId, role);
  }
}
