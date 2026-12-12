/**
 * The auth module's public surface.
 *
 * `resolveRequestContext` is the only way a `RequestContext` comes into
 * existence from a request (ADR-0002). `readAccountStatus` is exported so the
 * one §56.2 check has a name tests can reach, not so a caller can re-check the
 * status a resolved context has already been checked against
 * (CODING_STANDARDS 1.8).
 *
 * `readIsSuperAdmin` is the §21.1 grant, exported for `platformRoute` and for
 * nothing else: it is a Clerk read on every call by design, so a caller that
 * wanted to hold on to its answer would be defeating the point.
 *
 * How a refusal is reported is `@/lib/auth/refusal` — kept out of this module
 * because it is pure, and because `src/lib/api/route.ts` needs it without
 * needing Clerk or the database.
 */
export {
  hasAuthenticatedSession,
  resolveRequestContext,
  type SessionResolution,
} from "./session";
export { type SessionRefusalReason } from "@/lib/auth/refusal";
export {
  readIsSuperAdmin,
  PLATFORM_ROLE_METADATA_KEY,
  SUPER_ADMIN_ROLE,
} from "./super-admin";
export { readAccountStatus, type AccountStatus } from "./account-status";
