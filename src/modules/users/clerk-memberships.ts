import { createClerkClient } from "@clerk/nextjs/server";

import { serverEnv } from "@/lib/env";

import type { ClerkMembership } from "./reconciliation-plan";

/**
 * The Clerk half of the mirror reconciliation (#62, PRD §16.3): the memberships
 * an organization currently has, read in full.
 *
 * One seam, for the same reason `src/modules/municipalities/organizations.ts`
 * is one — it is why `tests/unit/clerk-sdk-boundary.test.ts` pins the files
 * allowed to import the SDK at all.
 *
 * `createClerkClient` with an explicit secret key rather than `clerkClient()`,
 * which is the Next SDK's request-scoped accessor. The only caller is a command
 * (`scripts/db-reconcile-mirror.mts`) running outside a request, so there is no
 * request for it to resolve keys from; the key comes through `serverEnv()`
 * (CODING_STANDARDS 3.1).
 */

/**
 * Clerk's page size for this endpoint. Well under its maximum, because the
 * point of paging here is that the loop is correct rather than that it is
 * short — a small page is what makes the multi-page path the ordinary one and
 * not a branch that first runs in production.
 */
const PAGE_SIZE = 100;

/**
 * The stop that is not `totalCount`.
 *
 * `totalCount` is read once per page and can move under a membership being
 * accepted mid-read, so it decides nothing on its own: the loop ends on a short
 * page, and this only bounds it. An organization of a municipality's staff
 * (§82) is nowhere near it, so reaching it means the endpoint stopped shortening
 * its pages and the read is not converging — a refusal, because planning off a
 * partial list would close out every member the loop never reached.
 */
const MAX_PAGES = 200;

export type ClerkOrganizationMemberships = {
  readonly memberships: readonly ClerkMembership[];
  /**
   * When the read began, and the stamp a close-out carries — see
   * `MirrorReconciliationInput.observedAt`. Taken before the first request, not
   * after the last, so it can only be *older* than any membership the read
   * missed.
   */
  readonly observedAt: Date;
  /**
   * Memberships Clerk returned with no `public_user_data`, and therefore no
   * user id to key a mirror row on.
   *
   * Skipped and counted rather than guessed at. The webhook reads the same
   * field and would refuse the payload outright; here the rest of the
   * organization is still reconcilable, so the count goes in the report as
   * something for an operator to chase in Clerk.
   */
  readonly withoutUserData: number;
};

/**
 * Reads a whole organization's memberships.
 *
 * Injected into `reconcileMunicipalityMirror` as a `ClerkMembershipReader`
 * (ADR-0002's shape), so the reconciliation is drivable in an integration test
 * against the real database and a stand-in Clerk — the alternative being that
 * the only proof of idempotence needs a live instance.
 */
export type ClerkMembershipReader = (
  clerkOrgId: string,
) => Promise<ClerkOrganizationMemberships>;

export const readOrganizationMemberships: ClerkMembershipReader = async (clerkOrgId) => {
  const client = createClerkClient({ secretKey: serverEnv().CLERK_SECRET_KEY });
  const observedAt = new Date();
  const memberships: ClerkMembership[] = [];
  let withoutUserData = 0;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { data } = await client.organizations.getOrganizationMembershipList({
      organizationId: clerkOrgId,
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    });

    for (const membership of data) {
      const clerkUserId = membership.publicUserData?.userId;

      if (clerkUserId === undefined) {
        withoutUserData += 1;
        continue;
      }

      memberships.push({
        clerkUserId,
        role: membership.role,
        // Clerk sends milliseconds since the epoch, as it does on the webhook.
        updatedAt: new Date(membership.updatedAt),
      });
    }

    if (data.length < PAGE_SIZE) {
      return { memberships, observedAt, withoutUserData };
    }
  }

  throw new Error(
    `Clerk did not stop paginating ${clerkOrgId} within ${MAX_PAGES} pages of ${PAGE_SIZE}`,
  );
};
