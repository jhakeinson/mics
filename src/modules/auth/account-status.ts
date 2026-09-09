import { clerkClient } from "@clerk/nextjs/server";

/**
 * Whether the actor's MICS account is still allowed to act (PRD §16.5,
 * CODING_STANDARDS 1.8).
 *
 * This exists as its own seam because its *source* is temporary and its
 * *call site* is not. §56.2 makes `users.status` the authority, checked
 * server-side on every request so a deactivation beats session-token refresh —
 * but the `users` mirror is Phase 5. Until then the status lives in Clerk user
 * metadata, and Phase 5 replaces the body of this function with a
 * `users.status` read keyed by the same `clerkUserId`, without
 * `resolveRequestContext` moving the call.
 */

/** Phase 5's `users.status` values, as far as access is concerned. */
export type AccountStatus = "ACTIVE" | "INACTIVE";

/**
 * The Clerk public-metadata key the status is written under.
 *
 * Public rather than private metadata: it is not a secret, the UI may want to
 * show it, and either way only the Backend API can write it — a client cannot
 * mark itself active (CODING_STANDARDS 2.2). Exported so provisioning code and
 * tests name it once.
 */
export const ACCOUNT_STATUS_METADATA_KEY = "micsStatus";

/**
 * Reads the actor's status through the Clerk SDK.
 *
 * Two readings are deliberate. Absent metadata is `ACTIVE`: in this phase
 * nothing writes the key, and treating silence as inactive would refuse every
 * user in the platform. Any *present* value that is not exactly `ACTIVE` is
 * `INACTIVE`: a status we do not recognise is untrusted input, and the safe
 * reading of it is no access (CODING_STANDARDS 1.4, 2.1).
 */
export async function readAccountStatus(clerkUserId: string): Promise<AccountStatus> {
  const client = await clerkClient();
  const user = await client.users.getUser(clerkUserId);
  const status = user.publicMetadata[ACCOUNT_STATUS_METADATA_KEY];

  if (status === undefined || status === null) {
    return "ACTIVE";
  }

  return status === "ACTIVE" ? "ACTIVE" : "INACTIVE";
}
