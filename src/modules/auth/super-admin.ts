import { clerkClient } from "@clerk/nextjs/server";

/**
 * Whether the actor holds the platform role, read from Clerk on the call that
 * asks (PRD §21.1).
 *
 * §21.1 grants `super_admin` through Clerk *user* metadata rather than
 * organization membership, precisely because it exists outside any one tenant,
 * and requires it to be "verified server-side on every platform-scoped
 * operation". So this function is deliberately *not* wrapped in React's
 * `cache` — unlike `resolveRequestContext`, which is memoized per request.
 * Nothing copies its answer onto the `RequestContext` either: a value on the
 * context would be a value a later request could be served from, and the one
 * revocation this protects — a super_admin demoted while holding a valid
 * session token — is exactly the case a cached answer would miss (compare
 * CODING_STANDARDS 1.8).
 *
 * Nothing in the application grants the role: §21.1 puts it in Clerk user
 * metadata, so it is granted with the Clerk CLI or dashboard, once per
 * administrator —
 * `clerk api PATCH /users/<user_id>/metadata --instance dev -d
 * '{"public_metadata":{"micsPlatformRole":"super_admin"}}'`.
 * Deliberately not seeded: a seed that promoted a user would put a
 * cross-tenant administrator into every environment that runs `pnpm db:seed`.
 *
 * Its shape mirrors `./account-status` on purpose: one Clerk-reading seam per
 * fact, so the fact's source can move without its call site moving.
 */

/**
 * The Clerk public-metadata key the platform role is written under, and the
 * one value that grants it.
 *
 * Named after the domain's own term (CODING_STANDARDS 9.3): the metadata says
 * `super_admin` because §21.1 does. Public rather than private metadata, for
 * `./account-status`'s reasons — it is not a secret, the navigation wants to
 * know whether to offer the platform area, and only the Backend API can write
 * it, so a client cannot promote itself (CODING_STANDARDS 2.2).
 */
export const PLATFORM_ROLE_METADATA_KEY = "micsPlatformRole";
export const SUPER_ADMIN_ROLE = "super_admin";

/**
 * Reads the grant through the Clerk SDK.
 *
 * Only the exact value grants it. Absent metadata, an unrecognised platform
 * role, and a truthy-but-different value all deny: metadata is a value from
 * outside the type system, and the safe reading of one we do not recognise is
 * no access (CODING_STANDARDS 1.4, 2.1). This is the opposite default from
 * `readAccountStatus`, where silence means active — there, absence is the
 * normal state of every user; here, absence is the normal state of everyone
 * who is not an administrator.
 */
export async function readIsSuperAdmin(clerkUserId: string): Promise<boolean> {
  const client = await clerkClient();
  const user = await client.users.getUser(clerkUserId);

  return user.publicMetadata[PLATFORM_ROLE_METADATA_KEY] === SUPER_ADMIN_ROLE;
}
